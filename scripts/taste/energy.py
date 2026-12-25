#!/usr/bin/env python3
"""Enerji modelinin katsayılarını sakin ve hareketli listelerden yeniden hesaplar.

    python3 scripts/taste/energy.py --calm "<liste>" --lively "<liste>" "<liste>"

Veritabanını SALT OKUR açar, yalnız önbellekteki dosyaları çözer; hiçbir şey
yazmaz, şarkı ya da liste adı basmaz. Gerekenler: numpy, ffmpeg.
Çıktı `src/lib/tasteCore.ts` ENERGY_MODEL biçimindedir. Özellik tanımı
`src-tauri/src/features.rs` ile AYNI olmalı.
"""
import argparse
import concurrent.futures as cf
import pathlib
import sqlite3
import subprocess

import numpy as np

HOME = pathlib.Path.home()
SR, HOP = 11025, 256
NAMES = ["rms", "bright", "lowFlux", "pulse"]


def decode(path, start):
    raw = subprocess.run(
        ["ffmpeg", "-v", "quiet", "-ss", str(start), "-t", "60", "-i", str(path),
         "-ac", "1", "-ar", str(SR), "-f", "s16le", "-"],
        capture_output=True, timeout=60).stdout
    return np.frombuffer(raw, np.int16).astype(np.float64) / 32768


def low_pass(x, hz=150):
    a, y, out = 1 - np.exp(-2 * np.pi * hz / SR), 0.0, np.empty(len(x))
    for i, v in enumerate(x.tolist()):
        y += a * (v - y)
        out[i] = y
    return out


def frames(x):
    n = len(x) // HOP * HOP
    return (x[:n].reshape(-1, HOP) ** 2).mean(1)


def features(path):
    x = decode(path, 30)
    if len(x) < SR * 15:
        x = decode(path, 0)
    if len(x) < SR * 15:
        return None
    power = frames(x).mean() + 1e-12
    low = 10 * np.log10(frames(low_pass(low_pass(x))) + 1e-7)
    flux = np.maximum(0, np.diff(low))
    o = flux - flux.mean()
    ac = np.correlate(o, o, "full")[len(o) - 1:]
    fps = SR / HOP
    return [10 * np.log10(power), np.sqrt((np.diff(x) ** 2).mean() / power), flux.mean(),
            ac[int(fps * 60 / 200):int(fps)].max() / (ac[0] + 1e-9)]


def fit(x, y, l2=1.0, steps=4000):
    """Sınıf ağırlıklı, L2 cezalı lojistik regresyon."""
    mean, sd = x.mean(0), x.std(0)
    z = np.c_[(x - mean) / sd, np.ones(len(x))]
    weight = np.where(y == 1, len(y) / (2 * y.sum()), len(y) / (2 * (1 - y).sum()))
    w = np.zeros(z.shape[1])
    for _ in range(steps):
        p = 1 / (1 + np.exp(-z @ w))
        w -= 0.05 * ((z.T @ (weight * (p - y)) + l2 * np.r_[w[:-1], 0]) / len(y))
    return mean, sd, w


def score(model, x):
    mean, sd, w = model
    return 1 / (1 + np.exp(-(np.c_[(x - mean) / sd, np.ones(len(x))] @ w)))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--calm", nargs="+", required=True)
    ap.add_argument("--lively", nargs="+", required=True)
    ap.add_argument("--db", default=HOME / "Library/Application Support/com.resonance.app/resonance.db")
    ap.add_argument("--audio", default=HOME / "Library/Caches/com.resonance.app/audio")
    a = ap.parse_args()
    db = sqlite3.connect(f"file:{a.db}?mode=ro", uri=True)
    items = []
    for label, name in [(0, n) for n in a.calm] + [(1, n) for n in a.lively]:
        for (sid,) in db.execute(
                "SELECT t.source_id FROM playlist_tracks m JOIN playlists p ON p.id = m.playlist_id "
                "JOIN tracks t ON t.id = m.track_id "
                "WHERE p.name = ? AND p.deleted = 0 AND m.deleted = 0", (name,)):
            path = pathlib.Path(a.audio) / f"{sid}.aac"
            if path.exists():
                items.append((path, label))
    with cf.ProcessPoolExecutor(4) as ex:
        rows = [(f, label) for f, (_, label) in zip(ex.map(features, [p for p, _ in items]), items) if f]
    x, y = np.array([r[0] for r in rows]), np.array([r[1] for r in rows], float)
    if min(y.sum(), (1 - y).sum()) < 8:
        raise SystemExit("Her listeden önbellekte en az 8 şarkı gerekli.")
    # Dışarıda bırakılan 5 parçayla sınama: kendi verisini ezberlemesin.
    fold = np.random.default_rng(1).permutation(len(y)) % 5
    held = np.empty(len(y))
    for k in range(5):
        held[fold == k] = score(fit(x[fold != k], y[fold != k]), x[fold == k])
    pos, neg = held[y == 1], held[y == 0]
    auc = (pos[:, None] > neg[None, :]).mean()
    mean, sd, w = fit(x, y)
    print(f"sakin {len(neg)}, hareketli {len(pos)}, çapraz doğrulama AUC {auc:.3f}")
    for n, m, s, c in zip(NAMES, mean, sd, w):
        print(f"  {n}: [{m:.4f}, {s:.4f}, {c:.4f}],")
    print(f"ENERGY_BIAS = {w[-1]:.4f}")


if __name__ == "__main__":
    main()
