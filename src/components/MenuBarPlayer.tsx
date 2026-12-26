import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import {
  AppWindow,
  ThumbsDown,
  ThumbsUp,
  Volume1,
  Volume2,
  VolumeX,
} from "lucide-react";
import Logo from "./Logo";
import { formatMs } from "../lib/format";
import { useT, type Lang } from "../lib/i18n";
import { cooldownRemaining } from "../lib/karma";
import { setPowerSave } from "../lib/motion";
import { snapVolume } from "../lib/volume";
import { useDocumentLang } from "../lib/useDocumentLang";
import { usePlaybackBar } from "../lib/usePlaybackBar";
import { usePanelHover } from "../lib/usePanelHover";
import { useSettingsStore } from "../store/useSettingsStore";
import type { MenuBarPhase, MiniCommand, MiniState } from "../lib/miniPlayer";
import "../styles/menubar.css";

// ═══════════════════════════════════════════════════════════════════════════
// MENÜ ÇUBUĞU OYNATICISI — yalnız macOS, logonun altından açılan panelin içi.
//
// Cam, yer, açılıp kapanma ve imleç takibi Rust'tadır (src-tauri/src/menubar).
// Burası yalnız içeriği çizer. Mini oynatıcı gibi AYRI bir JS bağlamıdır:
// store/DB göremez; durum `mini-state` ile gelir, eylemler `mini-command` ile
// ana pencereye gider (src/lib/miniPlayer.ts).
//
// Kapalıyken hiçbir şey çizilmez: `playback-tick` aboneliği bırakılır (olay
// webview'e hiç gelmez) ve ilerleme animasyonu sökülür.
// ═══════════════════════════════════════════════════════════════════════════

const send = (cmd: MiniCommand) => void emit("mini-command", cmd);
const dismiss = () => void invoke("menubar_dismiss").catch(() => {});

const SEEK_STEP_MS = 5000;
const VOLUME_STEP = 0.05;
/** Oynat/duraklat'a basınca eski tick düğmeyi geri çevirmesin. */
const TOGGLE_HOLD_MS = 600;
const NOTE_MS = 2200;
/** Oy cevabı bu sürede gelmezse iyimser gösterim geri alınır. */
const VOTE_TIMEOUT_MS = 5000;

interface Tick {
  position_ms: number;
  duration_ms: number;
  playing: boolean;
}

export default function MenuBarPlayer() {
  const t = useT();
  useDocumentLang();
  const [phase, setPhase] = useState<MenuBarPhase>({
    open: false,
    visible: false,
    pinned: false,
    solid: false,
  });
  const [st, setSt] = useState<MiniState | null>(null);
  const [playing, setPlaying] = useState(false);
  const [posMs, setPosMs] = useState(0);
  const [durMs, setDurMs] = useState(0);
  const [volLocal, setVolLocal] = useState<number | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const toggledAt = useRef(0);
  const volTimer = useRef<ReturnType<typeof setTimeout>>();
  const bar = usePlaybackBar();
  usePanelHover(phase.visible);
  const note = useNote();
  const vote = useOptimisticVote(st, note.show);

  // Gövde saydam: arkadaki sistem camı görünsün.
  useLayoutEffect(() => {
    document.documentElement.setAttribute("data-surface", "menubar");
  }, []);

  const { onAck } = vote;
  useEffect(() => {
    const subs = [
      listen<MenuBarPhase>("menubar-phase", (e) => setPhase(e.payload)),
      listen<MiniState>("mini-state", ({ payload: s }) => {
        setSt(s);
        onAck(s);
        useSettingsStore.setState({ language: s.lang as Lang });
        const el = document.documentElement;
        el.setAttribute("data-theme", s.theme === "light" ? "light" : "dark");
        if (s.accent) el.style.setProperty("--color-accent", s.accent);
        setPowerSave(s.powerSave);
      }),
    ];
    // Abonelikler kurulduktan sonra iste, yoksa cevap kaçar.
    void Promise.all(subs).then(() => {
      send({ action: "sync" });
      void invoke("menubar_phase").catch(() => {});
    });
    return () => subs.forEach((p) => void p.then((off) => off()));
  }, [onAck]);

  // Konum yalnız panel ekrandayken izlenir.
  const { sync: syncBar, stop: stopBar, dragging } = bar;
  useEffect(() => {
    if (!phase.visible) return;
    send({ action: "sync" });
    const sub = listen<Tick>("playback-tick", ({ payload: p }) => {
      const held = Date.now() - toggledAt.current < TOGGLE_HOLD_MS;
      if (!held) setPlaying(p.playing);
      // Motor boş: konum ve süre `mini-state`ten gelir (aşağıdaki efekt).
      if (p.duration_ms <= 0) return;
      setDurMs(p.duration_ms);
      if (dragging.current) return;
      // Yazı saniyede bir değişir; çubuğu tarayıcının kendi animasyonu yürütür.
      setPosMs(Math.floor(p.position_ms / 1000) * 1000);
      syncBar(p.position_ms, p.duration_ms, p.playing);
    });
    return () => {
      void sub.then((off) => off());
      stopBar();
    };
  }, [phase.visible, syncBar, stopBar, dragging]);

  // Parça değişince, henüz hiç çalınmamışken ya da dururken sarılınca doğru yere geç.
  const { title, durationMs: stateDur = 0, positionMs: statePos = 0 } = st ?? {};
  const restingPos = st?.status === "playing" ? null : statePos;
  useEffect(() => {
    if (!phase.visible || dragging.current) return;
    setDurMs(title ? stateDur : 0);
    setPosMs(Math.floor(statePos / 1000) * 1000);
    syncBar(statePos, title ? stateDur : 0, false);
    // `statePos` bilerek bağımlılık değil: çalarken konumu tick yürütür.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase.visible, title, stateDur, restingPos, syncBar]);

  // Sabitlenince klavye buraya gelir; halka ancak Tab'a basılınca görünür.
  useEffect(() => {
    if (phase.pinned) root.current?.focus({ preventScroll: true });
  }, [phase.pinned]);

  const hasTrack = Boolean(st?.title);
  const loading = st?.status === "loading";
  const canPlay = hasTrack || Boolean(st?.nextTitle);
  const volMax = st?.volumeMax ?? 1;
  const muted = st?.muted ?? false;
  const volume = volLocal ?? (muted ? 0 : st?.volume ?? 1);

  const toggle = useCallback(() => {
    toggledAt.current = Date.now();
    setPlaying((p) => !p);
    send({ action: "toggle" });
  }, []);

  const seekTo = (ms: number) => {
    if (durMs <= 0) return;
    const to = Math.max(0, Math.min(durMs, ms));
    setPosMs(to);
    syncBar(to, durMs, playing);
    send({ action: "seek", ms: Math.round(to) });
  };

  const setVolume = (v: number) => {
    const next = Math.max(0, Math.min(volMax, v));
    setVolLocal(next);
    if (muted && next > 0) send({ action: "mute" });
    send({ action: "volume", value: next });
    // Ana pencerenin cevabı gelene kadar kol geri sıçramasın.
    clearTimeout(volTimer.current);
    volTimer.current = setTimeout(() => setVolLocal(null), 700);
  };

  const openMain = () => {
    void invoke("focus_main_window").catch(() => {});
    dismiss();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const el = e.target as HTMLElement;
    const onButton = el.tagName === "BUTTON";
    const onVolume = el.dataset.role === "volume";
    switch (e.key) {
      case "Escape":
        dismiss();
        break;
      case " ":
        if (onButton) return; // düğme boşluğu kendi işler
        if (!e.repeat && canPlay) toggle();
        break;
      case "ArrowRight":
        if (onVolume) setVolume(volume + VOLUME_STEP);
        else seekTo(posMs + SEEK_STEP_MS);
        break;
      case "ArrowLeft":
        if (onVolume) setVolume(volume - VOLUME_STEP);
        else seekTo(posMs - SEEK_STEP_MS);
        break;
      case "ArrowUp":
        setVolume(volume + VOLUME_STEP);
        break;
      case "ArrowDown":
        setVolume(volume - VOLUME_STEP);
        break;
      default:
        return;
    }
    e.preventDefault();
  };

  const VolumeIcon = volume === 0 ? VolumeX : volume < 0.5 ? Volume1 : Volume2;
  const subtitle = note.text ?? st?.error ?? (loading ? t("mini.loading") : st?.artist ?? "");
  const tone = note.text ? "note" : st?.error ? "error" : undefined;

  return (
    <div
      ref={root}
      tabIndex={-1}
      role="group"
      aria-label={t("menubar.player")}
      className="mb"
      data-open={phase.open}
      onKeyDown={onKeyDown}
      onContextMenu={(e) => e.preventDefault()}
    >
      {st?.thumbnail && !phase.solid && (
        <div
          key={st.thumbnail}
          aria-hidden
          className="mb-tint"
          style={{ backgroundImage: `url("${st.thumbnail}")` }}
        />
      )}

      <header className="mb-head">
        <div className="mb-cover" data-playing={playing}>
          <Logo className="mb-cover-logo" />
          {st?.thumbnail && (
            <img key={st.thumbnail} src={st.thumbnail} alt="" draggable={false} />
          )}
        </div>
        <div className="mb-text">
          <div key={`${st?.title}|${st?.artist}`} className="mb-title" title={st?.title}>
            {st?.title || t("mini.nothing")}
          </div>
          <div key={subtitle} className="mb-sub" data-tone={tone} role="status">
            {subtitle}
          </div>
        </div>
        <button className="mb-btn mb-open" aria-label={t("mini.mainWindow")} onClick={openMain}>
          <AppWindow size={15} />
        </button>
      </header>

      <div className="mb-seek" data-loading={loading} data-disabled={durMs <= 0}>
        <span className="mb-time" aria-hidden>
          {durMs > 0 ? formatMs(posMs) : "–:––"}
        </span>
        <div className="mb-track">
          <div className="mb-rail">
            <div ref={bar.fill} className="mb-fill" />
          </div>
          <div ref={bar.knob} className="mb-knob-lane">
            <i className="mb-knob" />
          </div>
          <input
            type="range"
            min={0}
            max={Math.max(1, durMs)}
            step={1}
            value={Math.min(posMs, Math.max(1, durMs))}
            disabled={durMs <= 0}
            aria-label={t("menubar.position")}
            aria-valuetext={`${formatMs(posMs)} / ${formatMs(durMs)}`}
            onPointerDown={() => {
              dragging.current = true;
            }}
            onChange={(e) => {
              const ms = Number(e.target.value);
              if (!dragging.current) return seekTo(ms); // VoiceOver artır/azalt
              setPosMs(ms);
              syncBar(ms, durMs, false);
            }}
            onPointerUp={(e) => {
              if (!dragging.current) return;
              dragging.current = false;
              seekTo(Number(e.currentTarget.value));
            }}
            onPointerCancel={() => {
              dragging.current = false;
            }}
          />
        </div>
        <span className="mb-time mb-time-end" aria-hidden>
          {durMs > 0 ? `−${formatMs(durMs - posMs)}` : "–:––"}
        </span>
      </div>

      <div className="mb-controls">
        <VoteButton
          dir={-1}
          mine={vote.mine}
          pulse={vote.pulse}
          disabled={!st?.canVote}
          label={t("mini.dislike")}
          onClick={() => vote.cast(-1)}
        />
        <button
          className="mb-btn mb-skip"
          aria-label={t("player.previous")}
          disabled={!hasTrack}
          onClick={() => send({ action: "prev" })}
        >
          <Glyph d={BACK} size={22} />
        </button>
        <button
          className="mb-btn mb-play"
          aria-label={playing ? t("player.pause") : t("player.play")}
          aria-busy={loading}
          data-playing={playing}
          disabled={!canPlay}
          onClick={toggle}
        >
          <Glyph d={PLAY} size={22} className="mb-icon-play" />
          <Glyph d={PAUSE} size={22} className="mb-icon-pause" />
          {loading && <i className="mb-spinner" aria-hidden />}
        </button>
        <button
          className="mb-btn mb-skip"
          aria-label={t("player.next")}
          disabled={!canPlay}
          onClick={() => send({ action: "next" })}
        >
          <Glyph d={FORWARD} size={22} />
        </button>
        <VoteButton
          dir={1}
          mine={vote.mine}
          pulse={vote.pulse}
          disabled={!st?.canVote}
          label={t("mini.like")}
          onClick={() => vote.cast(1)}
        />
      </div>

      <footer className="mb-foot">
        <div className="mb-next" key={st?.nextTitle}>
          {hasTrack && (
            <>
              <span>{st?.nextTitle ? t("mini.upNext") : t("mini.queueEnd")}</span>
              {st?.nextTitle && <b title={st.nextArtist}>{st.nextTitle}</b>}
            </>
          )}
        </div>
        <button
          className="mb-btn mb-mute"
          aria-label={muted ? t("player.unmute") : t("player.mute")}
          aria-pressed={muted}
          onClick={() => {
            setVolLocal(null);
            send({ action: "mute" });
          }}
        >
          <VolumeIcon size={14} />
        </button>
        <div
          className="mb-track mb-volume"
          data-boost={volume > 1}
          style={{ "--pct": `${(volume / volMax) * 100}%` } as React.CSSProperties}
        >
          <div className="mb-rail">
            <div className="mb-fill" />
          </div>
          <div className="mb-knob-lane">
            <i className="mb-knob" />
          </div>
          <input
            type="range"
            data-role="volume"
            min={0}
            max={volMax}
            step={0.01}
            value={volume}
            aria-label={t("menubar.volume")}
            aria-valuetext={`%${Math.round(volume * 100)}`}
            onChange={(e) => setVolume(snapVolume(Number(e.target.value), volMax))}
          />
        </div>
      </footer>
    </div>
  );
}

// Çalma simgeleri macOS'un kendi oynatıcılarındaki biçimde: dolu, köşesi yumuşak,
// geri/ileri çift üçgen. (Uygulamanın çizgi simgeleri camın üstünde zayıf kalıyor.)
const PLAY = "M8 5.4v13.2L18.6 12z";
const PAUSE = "M8 6v12M16 6v12";
const BACK = "M11.6 7.4v9.2L4.6 12zM19.6 7.4v9.2l-7-4.6z";
const FORWARD = "M12.4 7.4v9.2l7-4.6zM4.4 7.4v9.2l7-4.6z";

function Glyph({ d, size, className }: { d: string; size: number; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} className={className} aria-hidden>
      <path
        d={d}
        fill="currentColor"
        stroke="currentColor"
        strokeWidth={d === PAUSE ? 4 : 1.8}
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    </svg>
  );
}

function VoteButton({
  dir,
  mine,
  pulse,
  disabled,
  label,
  onClick,
}: {
  dir: 1 | -1;
  mine: -1 | 0 | 1;
  pulse: Pulse | null;
  disabled: boolean;
  label: string;
  onClick: () => void;
}) {
  const Icon = dir > 0 ? ThumbsUp : ThumbsDown;
  const active = mine === dir;
  const p = pulse?.dir === dir ? pulse : null;
  return (
    <button
      className="mb-btn mb-vote"
      data-dir={dir > 0 ? "up" : "down"}
      aria-label={label}
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
    >
      <span key={p?.id ?? 0} className="mb-vote-icon" data-pulse={p?.kind}>
        <Icon size={16} fill={active ? "currentColor" : "none"} />
      </span>
    </button>
  );
}

/** Kısa durum yazısı: sanatçı satırının yerine geçer, sonra geri çekilir. */
function useNote() {
  const [text, setText] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const show = useCallback((s: string) => {
    clearTimeout(timer.current);
    setText(s);
    timer.current = setTimeout(() => setText(null), NOTE_MS);
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);
  return { text, show };
}

interface Pulse {
  id: number;
  dir: 1 | -1;
  kind: "ok" | "no";
}

/**
 * İyimser oy: basınca hemen dolar, ana pencere (lib/vote.ts) onaylayınca gerçek
 * durum devralır; reddederse geri alınır ve sebebi yazılır.
 */
function useOptimisticVote(st: MiniState | null, say: (s: string) => void) {
  const t = useT();
  const [pending, setPending] = useState<{ seq: number; dir: 1 | -1 } | null>(null);
  const [pulse, setPulse] = useState<Pulse | null>(null);
  const seq = useRef(0);
  const live = useRef({ t, say, pending });
  live.current = { t, say, pending };

  const refuse = useCallback((dir: 1 | -1, lastVoteAt?: number) => {
    const { t: tr, say: tell } = live.current;
    const left = cooldownRemaining(lastVoteAt);
    setPulse({ id: Date.now(), dir, kind: "no" });
    tell(
      left > 0
        ? tr("mini.voteCooldown", { mins: Math.ceil(left / 60_000) })
        : tr("mini.voteFailed")
    );
  }, []);

  const onAck = useCallback(
    (s: MiniState) => {
      const p = live.current.pending;
      if (!p || s.voteAck?.seq !== p.seq) return;
      setPending(null);
      if (!s.voteAck.ok) refuse(p.dir, s.lastVoteAt);
    },
    [refuse]
  );

  useEffect(() => {
    if (!pending) return;
    const id = setTimeout(() => {
      setPending(null);
      refuse(pending.dir);
    }, VOTE_TIMEOUT_MS);
    return () => clearTimeout(id);
  }, [pending, refuse]);

  const cast = (dir: 1 | -1) => {
    if (!st?.canVote || pending) return;
    if (cooldownRemaining(st.lastVoteAt) > 0) return refuse(dir, st.lastVoteAt);
    // Sayaç zamandan başlar: içerik yeniden yüklenirse eski onayla karışmasın.
    seq.current = Math.max(seq.current + 1, Date.now());
    setPending({ seq: seq.current, dir });
    setPulse({ id: Date.now(), dir, kind: "ok" });
    say(t(dir > 0 ? "player.liked" : "player.disliked"));
    send({ action: "vote", dir, seq: seq.current });
  };

  const settled = cooldownRemaining(st?.lastVoteAt) > 0 ? st?.myVote ?? 0 : 0;
  return { mine: pending ? pending.dir : settled, pulse, cast, onAck };
}
