import { useEffect, useState } from "react";
import { Library, HardDriveDownload, Plus } from "lucide-react";
import ViewHeader from "../components/ViewHeader";
import { usePlaylistStore } from "../store/usePlaylistStore";
import { useLibraryStore } from "../store/useLibraryStore";
import { useAppStore } from "../store/useAppStore";
import Mosaic from "../components/Mosaic";
import PlayingBars from "../components/PlayingBars";
import SmartListIcon from "../components/SmartListIcon";
import { usePlayingList } from "../lib/usePlayingList";
import { playlistCovers } from "../lib/playlists";
import { isTauri } from "../lib/db";
import { useT } from "../lib/i18n";
import { usePlayerStore } from "../store/usePlayerStore";
import { useToastStore } from "../store/useToastStore";
import { SMART_LISTS, runSmartList } from "../lib/smartLists";

/** Kartın adı + alt satırı; liste çalıyorsa adın yanında gösterge. */
function CardText({
  name,
  playing,
  moving,
  children,
}: {
  name: string;
  playing: boolean;
  moving: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className="min-w-0">
      <div className="flex items-center gap-2">
        <span className={`truncate text-sm font-medium ${playing ? "text-accent" : ""}`}>
          {name}
        </span>
        {playing && <PlayingBars moving={moving} size={12} />}
      </div>
      <div className="text-xs text-muted">{children}</div>
    </div>
  );
}

// ⭐ AKILLI LİSTELER (v1.8.3): kalıcı playlist satırı YOK — her açılışta
// play_history'den yeniden hesaplanır (bkz. lib/smartLists.ts). Böylece hem
// senkron yükü olmaz hem de liste hep güncel kalır.
function SmartLists() {
  const t = useT();
  const playShuffled = usePlayerStore((s) => s.playShuffled);
  const playNow = usePlayerStore((s) => s.playNow);
  const toast = useToastStore((s) => s.show);
  const { playingId, moving } = usePlayingList();
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState<string | null>(null);

  // Sayıları önden hesapla ki boş listeler kart olarak görünmesin.
  useEffect(() => {
    let alive = true;
    void (async () => {
      const out: Record<string, number> = {};
      for (const l of SMART_LISTS) {
        out[l.id] = (await runSmartList(l.id)).length;
      }
      if (alive) setCounts(out);
    })();
    return () => {
      alive = false;
    };
  }, []);

  const open = async (id: (typeof SMART_LISTS)[number]["id"], shuffle: boolean) => {
    setBusy(id);
    try {
      const tracks = await runSmartList(id);
      if (tracks.length === 0) {
        toast(t("smart.empty"), "info");
        return;
      }
      if (shuffle) playShuffled(tracks, `smart:${id}`);
      else playNow(tracks[0], tracks, `smart:${id}`);
    } finally {
      setBusy(null);
    }
  };

  const visible = SMART_LISTS.filter((l) => (counts[l.id] ?? 0) > 0);
  if (visible.length === 0) return null;

  return (
    <section className="mb-8">
      <div className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-faint">
        {t("smart.header")}
      </div>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(200px,1fr))] gap-3">
        {visible.map((l) => (
          <button
            key={l.id}
            onClick={() => void open(l.id, true)}
            disabled={busy === l.id}
            title={t(l.descKey)}
            className="group flex flex-col gap-3 rounded-xl border border-border bg-surface/50 p-4 text-left transition-all hover:-translate-y-0.5 hover:border-accent/40 hover:bg-surface hover:shadow-lg hover:shadow-black/20 disabled:opacity-50"
          >
            <SmartListIcon id={l.id} />
            <CardText
              name={t(l.labelKey)}
              playing={playingId === `smart:${l.id}`}
              moving={moving}
            >
              {t("smart.count", { n: counts[l.id] ?? 0 })}
            </CardText>
          </button>
        ))}
      </div>
    </section>
  );
}

export default function LibraryView() {
  const t = useT();
  const playlists = usePlaylistStore((s) => s.playlists);
  const createPlaylist = usePlaylistStore((s) => s.create);
  const refreshPlaylists = usePlaylistStore((s) => s.refresh);
  const downloads = useLibraryStore((s) => s.downloads);
  const refreshLibrary = useLibraryStore((s) => s.refresh);
  const navigate = useAppStore((s) => s.navigate);
  const { playingId, moving } = usePlayingList();
  // Liste kartlarındaki kapak mozaiği (tek sorgu; liste değişince tazelenir).
  const [covers, setCovers] = useState<Record<string, string[]>>({});

  useEffect(() => {
    refreshPlaylists();
    refreshLibrary();
  }, [refreshPlaylists, refreshLibrary]);

  useEffect(() => {
    if (!isTauri()) return;
    void playlistCovers().then(setCovers).catch(() => {});
  }, [playlists.length]);

  async function handleCreate() {
    const p = await createPlaylist(t("library.newList"));
    if (p) navigate("playlist", p.id);
  }

  return (
    <div className="flex h-full flex-col">
      <ViewHeader title={t("library.title")}>
        <button
          onClick={handleCreate}
          className="flex items-center gap-2 rounded-full bg-surface-2 px-4 py-2 text-sm font-medium text-text hover:bg-surface-3"
        >
          <Plus size={16} /> {t("library.newList")}
        </button>
      </ViewHeader>

      <div className="min-h-0 flex-1 overflow-y-auto px-8 pb-8">
        <SmartLists />

        <div className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-faint">
          {t("nav.playlists")}
        </div>
        <div className="grid grid-cols-[repeat(auto-fill,minmax(200px,1fr))] gap-3">
          {/* İndirilenler kartı */}
          <button
            onClick={() => navigate("downloads")}
            className="group flex flex-col gap-3 rounded-xl border border-border bg-surface/50 p-4 text-left transition-all hover:-translate-y-0.5 hover:border-accent/40 hover:bg-surface hover:shadow-lg hover:shadow-black/20"
          >
            <div className="grid h-12 w-12 place-items-center rounded-lg bg-up/15 text-up">
              <HardDriveDownload size={22} />
            </div>
            <div className="min-w-0">
              <div className="truncate text-sm font-medium">{t("nav.downloads")}</div>
              <div className="text-xs text-muted">{t("playlist.trackCount", { count: downloads.length })}</div>
            </div>
          </button>

          {/* Çalma listeleri */}
          {playlists.map((pl) => (
            <button
              key={pl.id}
              onClick={() => navigate("playlist", pl.id)}
              className={`group flex flex-col gap-3 rounded-xl border bg-surface/50 p-4 text-left transition-all hover:-translate-y-0.5 hover:border-accent/40 hover:bg-surface hover:shadow-lg hover:shadow-black/20 ${
                playingId === pl.id ? "border-accent/50" : "border-border"
              }`}
            >
              <Mosaic covers={covers[pl.id]} size={48} />
              <CardText name={pl.name} playing={playingId === pl.id} moving={moving}>
                {t("playlist.trackCount", { count: pl.trackCount ?? 0 })}
                {pl.source && pl.source !== "local"
                  ? ` · ${pl.source === "spotify" ? "Spotify" : "YT Music"}`
                  : ""}
              </CardText>
            </button>
          ))}
        </div>

        {playlists.length === 0 && (
          <div className="mt-8 flex flex-col items-center justify-center gap-4 rounded-xl border border-dashed border-border px-6 py-12">
            <div className="grid h-14 w-14 place-items-center rounded-full bg-accent/10 text-accent">
              <Library size={26} strokeWidth={1.5} />
            </div>
            <p className="max-w-sm text-center text-sm leading-relaxed text-muted">
              {t("library.emptyState")}
            </p>
            <div className="flex flex-wrap items-center justify-center gap-2">
              <button
                onClick={handleCreate}
                className="rounded-full bg-accent px-4 py-2 text-sm font-medium text-bg"
              >
                {t("library.newList")}
              </button>
              <button
                onClick={() => navigate("import")}
                className="rounded-full bg-surface-2 px-4 py-2 text-sm text-text hover:bg-surface-3"
              >
                {t("nav.import")}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
