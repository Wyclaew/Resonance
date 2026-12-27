import { useEffect, useRef, useState } from "react";
import { ListPlus, MoreHorizontal, Radio, RefreshCw, Sparkles } from "lucide-react";
import DeviceQueuePicker from "../components/DeviceQueuePicker";
import DiscoverFilters from "../components/discover/DiscoverFilters";
import DiscoverHero from "../components/discover/DiscoverHero";
import DiscoverQueue from "../components/discover/DiscoverQueue";
import Popover from "../components/Popover";
import RadioTuner from "../components/RadioTuner";
import ViewHeader from "../components/ViewHeader";
import { blockArtist } from "../lib/blocked";
import { DISCOVERY_FILTERS } from "../lib/filters";
import { useT } from "../lib/i18n";
import { topStyles } from "../lib/mood";
import { savePlaylistFromTracks } from "../lib/playlists";
import { labelsForArtists, loadTags } from "../lib/tags";
import { usePlayerStore } from "../store/usePlayerStore";
import { usePlaylistStore } from "../store/usePlaylistStore";
import { useToastStore } from "../store/useToastStore";

// Keşfet — kendi SAYFASI: gezinince kapanmaz, kuyruk ve filtreler aynı yerde.
export default function DiscoverView() {
  const t = useT();
  const queue = usePlayerStore((s) => s.queue);
  const queueIndex = usePlayerStore((s) => s.queueIndex);
  const current = usePlayerStore((s) => s.current);
  const discovering = usePlayerStore((s) => s.discovering);
  const activeFilters = usePlayerStore((s) => s.discoveryFilters);
  const setFilters = usePlayerStore((s) => s.setDiscoveryFilters);
  const startDiscovery = usePlayerStore((s) => s.startDiscovery);
  const removeFromQueue = usePlayerStore((s) => s.removeFromQueue);
  const refreshPlaylists = usePlaylistStore((s) => s.refresh);
  const toast = useToastStore((s) => s.show);

  const [draft, setDraft] = useState<string[]>(activeFilters);
  // Kuyruk boşken açık gelir ki ilk kullanımda filtreler görülsün.
  const [filtersOpen, setFiltersOpen] = useState(!current);
  const [tunerOpen, setTunerOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    void loadTags();
  }, []);

  // Tek düğme: filtre varsa onlarla, yoksa filtresiz. (Eskiden ayrı "Rastgele"
  // vardı; seçili filtreyi sessizce attığı için ikisi birbirini kilitliyordu.)
  const start = async () => {
    setFilters(draft);
    setFiltersOpen(false);
    await startDiscovery({ force: true });
  };

  // Engellenen sanatçının sıradaki şarkıları da gider, yoksa yine çalardı.
  const block = async (artist: string) => {
    await blockArtist(artist);
    const st = usePlayerStore.getState();
    for (const it of st.queue.slice(st.queueIndex + 1)) {
      if (it.artist.toLowerCase() === artist.toLowerCase()) removeFromQueue(it.uid);
    }
    toast(t("discover.blocked", { artist }), "info");
  };

  // Kuyruk geçici, liste kalıcı. Ad etkin filtrelerden, yoksa tarihten gelir.
  const save = async () => {
    if (queue.length === 0 || saving) return;
    setSaving(true);
    try {
      const label = DISCOVERY_FILTERS.filter((f) => activeFilters.includes(f.id))
        .map((f) => t(f.labelKey))
        .join(" · ");
      const date = new Date().toLocaleDateString(document.documentElement.lang);
      const name = `${t("discover.savedName")} — ${label || date}`;
      const { added } = await savePlaylistFromTracks(name, queue);
      await refreshPlaylists();
      toast(t("discover.saveQueueDone", { count: added, name }), "success");
    } catch (e) {
      console.error("[resonance] kuyruk kaydedilemedi:", e);
      toast(t("discover.saveQueueFailed"), "error");
    } finally {
      setSaving(false);
    }
  };

  const upcoming = queue.slice(queueIndex + 1);
  // Vurgu rengi "uygulanacak bir şey var" demektir: boş kuyruk ya da değişen filtre.
  const pending =
    !current || draft.length !== activeFilters.length || draft.some((f) => !activeFilters.includes(f));
  // Etiket birikmediyse sanatçı adı: yanlış tür yazmaktan dürüst.
  const liked = topStyles(3);
  const labels = labelsForArtists(liked);
  const landed = (labels.length > 0 ? labels : liked).join(" · ");
  const menuItem =
    "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm text-muted transition-colors hover:bg-surface-2 hover:text-text disabled:opacity-40";
  const startLabel = discovering
    ? t("discover.preparing")
    : t(current ? "discover.apply" : "discover.start");

  return (
    <div className="flex h-full flex-col">
      {tunerOpen && <RadioTuner onClose={() => setTunerOpen(false)} />}
      <ViewHeader title={t("discover.title")}>
        <DeviceQueuePicker />
        <div ref={menuRef}>
          <button
            onClick={() => setMenuOpen((v) => !v)}
            aria-label={t("player.more")}
            title={t("player.more")}
            className="grid h-9 w-9 place-items-center rounded-full text-muted transition-colors hover:bg-surface-2 hover:text-text"
          >
            <MoreHorizontal size={18} />
          </button>
          <Popover anchor={menuRef} open={menuOpen} onClose={() => setMenuOpen(false)} width={210}>
            <button
              className={menuItem}
              onClick={() => {
                setMenuOpen(false);
                setTunerOpen(true);
              }}
            >
              <Radio size={15} />
              {t("tuner.open")}
            </button>
            <button
              className={menuItem}
              disabled={saving || queue.length === 0}
              onClick={() => {
                setMenuOpen(false);
                void save();
              }}
            >
              <ListPlus size={15} />
              {t("discover.saveQueue")}
            </button>
          </Popover>
        </div>
        <button
          onClick={() => void start()}
          disabled={discovering}
          className={`flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-4 text-sm font-medium transition active:scale-[0.97] disabled:opacity-60 ${
            pending ? "bg-accent text-bg" : "bg-surface-2 text-text hover:bg-surface-3"
          }`}
        >
          {current ? (
            <RefreshCw size={14} className={discovering ? "animate-spin" : ""} />
          ) : (
            <Sparkles size={14} className={discovering ? "animate-pulse" : ""} />
          )}
          {startLabel}
        </button>
      </ViewHeader>

      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-8 pb-6">
        <DiscoverFilters
          draft={draft}
          onChange={setDraft}
          open={filtersOpen}
          onToggle={() => setFiltersOpen((v) => !v)}
        />
        {current ? (
          <>
            <DiscoverHero item={current} onBlock={(artist) => void block(artist)} />
            <div>
              <div className="mb-1.5 flex items-baseline justify-between gap-4 px-2">
                <h3 className="text-sm font-medium">{t("discover.upNext")}</h3>
                {landed && (
                  <span
                    title={t("discover.moodNow", { styles: landed })}
                    className="truncate text-xs text-faint"
                  >
                    {landed}
                  </span>
                )}
              </div>
              <div
                className={`transition-opacity duration-300 ${discovering ? "opacity-40" : ""}`}
              >
                <DiscoverQueue items={upcoming} offset={queueIndex + 1} />
              </div>
            </div>
          </>
        ) : (
          <div className="flex flex-col items-center gap-3 py-16 text-faint">
            <Sparkles size={36} strokeWidth={1.5} />
            <p className="text-sm">{t("discover.empty")}</p>
          </div>
        )}
      </div>
    </div>
  );
}
