"""Öneri sıralamasını geçmişe karşı sınar: bugünkü kod ile yeni model yan yana.

Her öneri dinlemesi için YALNIZ o andan önceki veriyle puan hesaplanır, sonra
"tamamlandı mı, atlandı mı" ile karşılaştırılır. Asıl ölçü OTURUM İÇİ başarıdır:
aynı oturumda tamamlanan şarkı, atlanandan yüksek puan almış mı?
Yeni bir öğrenme katmanı ancak buradaki eşli farkın güven aralığı 0'ın üstünde
kalırsa eklenir.

Kullanım: python3 scripts/taste/replay.py [resonance.db yolu]
Veritabanı SALT OKUNUR açılır; hiçbir kişisel veri yazdırılmaz.
Gerekli: numpy.
"""
import bisect, collections as C, json, math, os, re, sqlite3, sys
import numpy as np

np.seterr(all="ignore")
DB = sys.argv[1] if len(sys.argv) > 1 else os.path.expanduser(
    "~/Library/Application Support/com.resonance.app/resonance.db")
DAY = 86_400_000
db = sqlite3.connect(f"file:{DB}?mode=ro", uri=True)


def key(a):
    return re.sub(r"[\s._-]+", "", re.sub(r"(\s*-\s*topic|\s*vevo|\s+official.*)$", "", a.lower().strip()))


def styled(raw):
    try:
        p = json.loads(raw or "{}")
        return p.get("isolate") is not False and bool(p.get("filters") or p.get("styles"))
    except ValueError:
        return False


STYLED = {i for i, s in db.execute("select id, style_json from playlists") if styled(s)}
recs = C.defaultdict(list)
for t, a in db.execute("select track_id, recommended_at from recommendation_history order by 2"):
    recs[t].append(a)
votes = sorted((c, v, key(a), h, d) for v, c, h, d, a in db.execute(
    "select v.value, v.created_at, v.hour, v.dow, t.artist from votes v join tracks t on t.id = v.track_id where v.deleted = 0"))
members = sorted((a, key(b), .2 if p in STYLED else 1) for a, b, p in db.execute(
    "select pt.added_at, t.artist, pt.playlist_id from playlist_tracks pt join tracks t on t.id = pt.track_id where pt.deleted = 0"))
in_list = {r[0] for r in db.execute("select track_id from playlist_tracks where deleted = 0")}
rows = db.execute("""select h.track_id, h.played_at, h.ms_played, h.hour, h.dow, coalesce(h.device_id, ''),
  h.context, h.playlist_id, t.artist, t.duration_ms from play_history h join tracks t on t.id = h.track_id
  where t.duration_ms > 0 and t.artist <> '' order by h.played_at""").fetchall()


def ctx(h, d, H, D):
    x = abs(h - H); x = min(x, 24 - x); we = lambda z: z in (0, 6)
    return .25 + .75 * math.exp(-x / 3) * (1 if d == D else .6 if we(d) == we(D) else .35)


def signal(ms, r):
    return -.35 if ms < 5000 else -.25 if r < .15 else .4 if r > .7 else .15 if r > .4 else 0


def weight(rec, sig, cx, pl, tid):
    """tasteCore.ts playWeight ile AYNI kural (eski satırlar için)."""
    if not rec:
        return 0 if pl or tid in in_list else .2 if cx == "filter" else 1
    if pl:
        return 1 if pl not in STYLED else .5 if sig > 0 else 0
    return .2 if cx == "filter" else 1


half = lambda ms, d: .5 ** (ms / DAY / d)
lo = lambda p: math.log(p / (1 - p))
hist_old, hist_new = C.defaultdict(list), C.defaultdict(list)
vv, mm, acc_old, acc_new = (C.defaultdict(list) for _ in range(4))
sess, X, Y, S, OLD = {}, [], [], [], []
glob = [0, 0]; vi = mi = 0
accept = lambda r: 1 if r >= .7 else .35 if r >= .4 else -.2 if r >= .15 else -.6


def boost(z):
    return max(.4, 1 + sum(z) / len(z) * .7 * min(1, len(z) / 4)) if z else 1


for tid, at, ms, H, D, dev, cx, pl, art, dur in rows:
    a = key(art); r = min(1, ms / dur); sig = signal(ms, r)
    while vi < len(votes) and votes[vi][0] < at: vv[votes[vi][2]].append(votes[vi]); vi += 1
    while mi < len(members) and members[mi][0] < at: mm[members[mi][1]].append(members[mi]); mi += 1
    if dev not in sess or at - sess[dev][0] > 45 * 60_000: sess[dev] = [at, (dev, at)]
    sess[dev][0] = at
    k = bisect.bisect_right(recs[tid], at) if tid in recs else 0
    rec = k > 0 and at - recs[tid][k - 1] < 2 * DAY
    done = r > .7
    if rec and (done or sig < 0):
        base = sum(v * half(at - c, 30) * ctx(h, d, H, D) for c, v, _, h, d in vv[a]) \
             + sum(.6 * w * half(at - c, 120) for c, _, w in mm[a])
        aff = lambda hs: base + sum(w * s * half(at - t, 30) * ctx(h, d, H, D) for t, s, w, h, d, _ in hs)
        ho, hn = hist_old[a], hist_new[a]
        n = len(ho); rn = sum(at - z[0] < 3 * DAY for z in ho)
        comp = 1 if n < 3 else .6 + .8 * (sum(z[5] for z in ho) + 2) / (n + 4)
        A = aff(ho)
        OLD.append(A * comp * (1 if rn <= 6 else max(.4, 1 - (rn - 6) * .06)) * boost(acc_old[a]) if A > 0 else A)
        g = (glob[0] + 1) / (glob[1] + 2)
        nd = sum(w * half(at - t, 45) for t, _, w, *_ in hn); ok = sum(w * z * half(at - t, 45) for t, _, w, _, _, z in hn)
        X.append([lo((ok + 4 * g) / (nd + 4)), math.tanh(aff(hn)), math.log1p(rn), float(not hn), math.log(boost(acc_new[a]))])
        Y.append(int(done)); S.append(sess[dev][1])
    w = weight(rec, sig, cx, pl, tid)
    hist_old[a].append((at, sig, .2 if cx == "filter" else 1, H, D, done))
    if w: hist_new[a].append((at, sig, w, H, D, done))
    if rec:
        acc_old[a].append(accept(0 if cx == "filter" else r))
        if not (pl in STYLED and r < .4): acc_new[a].append(accept(r))
    glob[0] += done; glob[1] += 1

X, Y, OLD = np.array(X, float), np.array(Y), np.array(OLD)
cut = int(len(Y) * .7); tr, te = np.arange(cut), np.arange(cut, len(Y))
by = C.defaultdict(list)
for j, i in enumerate(te): by[S[i]].append(j)
U = list(by)


def fit(X, y, l=2.):
    m, sd = X.mean(0), X.std(0) + 1e-9; Z = np.c_[(X - m) / sd, np.ones(len(X))]; w = np.zeros(Z.shape[1])
    for _ in range(3000):
        p = 1 / (1 + np.exp(-Z @ w)); w -= .1 * (Z.T @ (p - y) + l * np.r_[w[:-1], 0]) / len(y)
    raw = w[:-1] / sd
    return raw, w[-1] - raw @ m


def pairs(s):
    out = []
    for u in U:
        j = np.array(by[u]); a, b = s[j][Y[te][j] == 0], s[j][Y[te][j] == 1]
        M = (b[:, None] > a[None]) + .5 * (b[:, None] == a[None]); out.append((M.sum(), M.size))
    return np.array(out, float)


base = pairs(OLD[te]); rng = np.random.default_rng(0)
print(f"öneri olayı {len(Y)}, test {len(te)}, test atlaması {int((Y[te] == 0).sum())}")
print(f"{'bugünkü kod':32s} oturum içi {base[:, 0].sum() / base[:, 1].sum():.3f}")
for name, c in [("oran", [0]), ("oran+yakınlık+bıkkınlık", [0, 1, 2, 3]), ("  + kabul", [0, 1, 2, 3, 4])]:
    w, b = fit(X[tr][:, c], Y[tr]); p = pairs(X[te][:, c] @ w); d = p[:, 0] - base[:, 0]
    bs = [d[i].sum() / base[i, 1].sum() for i in (rng.integers(0, len(U), len(U)) for _ in range(1000))]
    lo_, hi = np.percentile(bs, [2.5, 97.5])
    print(f"{name:32s} oturum içi {p[:, 0].sum() / p[:, 1].sum():.3f}  fark {d.sum() / base[:, 1].sum():+.3f} [{lo_:+.3f}, {hi:+.3f}]  katsayı {w.round(3).tolist()}")
