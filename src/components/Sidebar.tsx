import "../styles/ui.css";
import { Fragment, useEffect, useState } from "react";
import type { Playlist } from "../types";
import {
  Sparkles,
  Clock,
  Search,
  Library,
  Link2,
  HardDriveDownload,
  Plus,
  PanelLeftClose,
  PanelLeftOpen,
  Loader2,
  ChevronRight,
  Folder as FolderIcon,
} from "lucide-react";
import { useAppStore } from "../store/useAppStore";
import { usePlaylistStore } from "../store/usePlaylistStore";
import { usePlayerStore } from "../store/usePlayerStore";
import { useT } from "../lib/i18n";
import { playlistCovers } from "../lib/playlists";
import { isTauri } from "../lib/db";
import { usePlayingList } from "../lib/usePlayingList";
import Mosaic from "./Mosaic";
import PlayingBars from "./PlayingBars";
import ProfileMenu from "./ProfileMenu";
import type { ViewId } from "../types";

interface NavItemProps {
  icon: React.ReactNode;
  label: string;
  active: boolean;
  collapsed: boolean;
  onClick: () => void;
  /** Keşfet: vurgu renginde durur, hazırlanırken pasifleşir. */
  accent?: boolean;
  disabled?: boolean;
  /** İlk açılış turunun bu düğmeyi bulup vurgulaması için (Onboarding.tsx). */
  tour?: string;
}

// ⭐ Daralınca simgeler YERİNDEN OYNAMAZ: sol boşluk iki hâlde de aynı ve 64px'lik
// dar sütunun ortasına denk gelir. Etiketler DOM'da kalır, yalnız solar; satır
// yükseklikleri değişmediği için liste zıplamaz (bkz. styles/ui.css).
function NavItem({
  icon,
  label,
  active,
  collapsed,
  onClick,
  accent,
  disabled,
  tour,
}: NavItemProps) {
  const tone = accent
    ? `text-accent hover:bg-accent/10 ${active ? "bg-accent/10" : ""}`
    : active
    ? "bg-surface-2 text-text"
    : "text-muted hover:bg-surface hover:text-text";
  return (
    <button
      data-tour={tour}
      onClick={onClick}
      disabled={disabled}
      title={collapsed ? label : undefined}
      className={`group relative flex h-9 w-full items-center gap-3 rounded-md px-[15px] text-left text-sm transition-colors disabled:opacity-70 ${tone}`}
    >
      {active && <ActiveMark />}
      <span
        className={`shrink-0 transition-transform duration-200 group-hover:scale-110 ${
          active ? "text-accent" : ""
        }`}
      >
        {icon}
      </span>
      <span className="sidebar-label truncate">{label}</span>
    </button>
  );
}

/** Etkin öğenin sol kenarındaki vurgu çizgisi. */
function ActiveMark() {
  return (
    <span className="absolute left-0 top-1/2 h-5 w-[3px] -translate-y-1/2 rounded-r-full bg-accent" />
  );
}

const CLOSED_KEY = "resonance.closedFolders";

/** Klasörsüzler + (klasör adı, listeler) çiftleri — ikisi de ada göre sıralı. */
function groupByFolder(playlists: Playlist[]) {
  const loose: Playlist[] = [];
  const map = new Map<string, Playlist[]>();
  for (const pl of playlists) {
    const f = (pl.folder ?? "").trim();
    if (!f) loose.push(pl);
    else map.set(f, [...(map.get(f) ?? []), pl]);
  }
  const folders = [...map.entries()].sort((a, b) =>
    a[0].localeCompare(b[0], undefined, { sensitivity: "base" })
  );
  return { loose, folders };
}

function PlaylistItem({
  pl,
  covers,
  collapsed,
  active,
  playing,
  moving,
  indented,
  onClick,
}: {
  pl: Playlist;
  covers?: string[];
  collapsed: boolean;
  active: boolean;
  /** Çalan öğe bu listeden mi; `moving` ses o an akıyor mu. */
  playing: boolean;
  moving: boolean;
  indented?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      title={collapsed ? pl.name : undefined}
      className={`relative flex h-9 w-full items-center gap-2.5 rounded-md pr-3 text-left text-sm transition-[padding,background-color,color] duration-300 ${
        indented ? "pl-5" : "pl-[11px]"
      } ${active ? "bg-surface-2" : "hover:bg-surface"} ${
        playing ? "text-accent" : active ? "text-text" : "text-muted hover:text-text"
      }`}
    >
      {active && <ActiveMark />}
      <span className="relative shrink-0">
        <Mosaic covers={covers} size={26} rounded="rounded-md" />
        {/* Dar hâlde ad görünmez → gösterge kapağın üstüne biner. */}
        {playing && collapsed && (
          <span className="absolute inset-0 grid place-items-center rounded-md bg-bg/70">
            <PlayingBars moving={moving} size={12} />
          </span>
        )}
      </span>
      <span className="sidebar-label min-w-0 flex-1 truncate">{pl.name}</span>
      {playing && !collapsed && <PlayingBars moving={moving} size={12} />}
    </button>
  );
}

export default function Sidebar() {
  const t = useT();
  const view = useAppStore((s) => s.view);
  const activePlaylistId = useAppStore((s) => s.activePlaylistId);
  const navigate = useAppStore((s) => s.navigate);
  const collapsed = useAppStore((s) => s.sidebarCollapsed);
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);
  const playlists = usePlaylistStore((s) => s.playlists);
  const createPlaylist = usePlaylistStore((s) => s.create);
  const discovering = usePlayerStore((s) => s.discovering);
  const { playingId, moving } = usePlayingList();
  const [covers, setCovers] = useState<Record<string, string[]>>({});
  // Mağaza her liste değişikliğinde (ekleme, çıkarma, senkron) yeni dizi verir.
  useEffect(() => {
    if (!isTauri()) return;
    void playlistCovers().then(setCovers).catch(() => {});
  }, [playlists]);
  // Kapalı klasörler yalnız BU cihazda (görünüm tercihi, senkronlanmaz).
  const [closedFolders, setClosedFolders] = useState<Set<string>>(() => {
    try {
      return new Set(JSON.parse(localStorage.getItem(CLOSED_KEY) || "[]") as string[]);
    } catch {
      return new Set();
    }
  });
  const toggleFolder = (name: string) => {
    setClosedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      try {
        localStorage.setItem(CLOSED_KEY, JSON.stringify([...next]));
      } catch {
        /* depo yoksa yalnız bu oturum */
      }
      return next;
    });
  };
  const grouped = groupByFolder(playlists);

  // Keşfet artık KENDİ SAYFASI (v1.3.0). Sayfaya git; keşif zaten çalışıyorsa
  // startDiscovery mevcut kuyruğu KORUR (force yok) — sayfaya her girişte
  // sıranın sıfırlanmaması için bu şart.
  function handleDiscover() {
    navigate("discover");
    void usePlayerStore.getState().startDiscovery();
  }

  async function handleCreatePlaylist() {
    const p = await createPlaylist(t("nav.newPlaylist"));
    if (p) navigate("playlist", p.id);
  }

  const ICON = 18;

  const nav: { id: ViewId; icon: React.ReactNode; label: string }[] = [
    { id: "now", icon: <Clock size={ICON} />, label: t("nav.now") },
    { id: "search", icon: <Search size={ICON} />, label: t("nav.search") },
    { id: "library", icon: <Library size={ICON} />, label: t("nav.library") },
    {
      id: "downloads",
      icon: <HardDriveDownload size={ICON} />,
      label: t("nav.downloads"),
    },
    { id: "import", icon: <Link2 size={ICON} />, label: t("nav.import") },
  ];

  const item = (pl: Playlist, indented = false) => (
    <PlaylistItem
      key={pl.id}
      pl={pl}
      covers={covers[pl.id]}
      collapsed={collapsed}
      indented={indented && !collapsed}
      active={view === "playlist" && activePlaylistId === pl.id}
      playing={playingId === pl.id}
      moving={moving}
      onClick={() => navigate("playlist", pl.id)}
    />
  );

  return (
    <aside
      data-collapsed={collapsed}
      className={`sidebar-shell flex h-full shrink-0 flex-col overflow-hidden border-r border-border bg-bg ${
        collapsed ? "w-16" : "w-60"
      }`}
    >
      {/* Ad + daralt/genişlet. Düğme sağ kenara bağlı: genişlik değişirken
          kenarla birlikte kayar, dar hâlde kendiliğinden ortada durur. */}
      <div className="relative flex h-11 shrink-0 items-center">
        <span className="sidebar-label font-display whitespace-nowrap pl-[23px] text-[17px] font-semibold">
          Resonance
        </span>
        <button
          onClick={toggleSidebar}
          title={collapsed ? t("nav.expand") : t("nav.collapse")}
          aria-label={collapsed ? t("nav.expand") : t("nav.collapse")}
          aria-expanded={!collapsed}
          className="absolute right-[15px] grid h-8 w-8 place-items-center rounded-md text-faint transition-colors hover:bg-surface hover:text-text"
        >
          {collapsed ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />}
        </button>
      </div>

      <nav className="flex shrink-0 flex-col gap-0.5 px-2 py-2">
        {nav.map((n) => (
          <Fragment key={n.id}>
            <NavItem
              icon={n.icon}
              label={n.label}
              active={view === n.id}
              collapsed={collapsed}
              onClick={() => navigate(n.id)}
              tour={`nav-${n.id}`}
            />
            {/* "Şu An"dan hemen sonra: Keşfet (aksiyon — keşif çalmasını başlatır). */}
            {n.id === "now" && (
              <NavItem
                accent
                icon={
                  discovering ? (
                    <Loader2 size={ICON} className="animate-spin" />
                  ) : (
                    <Sparkles size={ICON} />
                  )
                }
                label={discovering ? t("nav.preparing") : t("nav.discover")}
                active={view === "discover"}
                collapsed={collapsed}
                disabled={discovering}
                onClick={handleDiscover}
                tour="nav-discover"
              />
            )}
          </Fragment>
        ))}
      </nav>

      {/* Playlistler */}
      <div className="mx-4 h-px shrink-0 bg-border" />
      <div className="ui-fold shrink-0" data-open={!collapsed}>
        <div>
          <div className="flex items-center justify-between whitespace-nowrap px-4 pb-1 pt-3">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-faint">
              {t("nav.playlists")}
            </span>
            <button
              onClick={handleCreatePlaylist}
              className="text-faint hover:text-text"
              title={t("nav.newPlaylist")}
              aria-label={t("nav.newPlaylist")}
            >
              <Plus size={15} />
            </button>
          </div>
        </div>
      </div>

      <div className="sidebar-lists flex-1 overflow-y-auto overflow-x-hidden px-2 pt-1.5">
        {playlists.length === 0 ? (
          !collapsed && (
            <p className="px-3 py-2 text-xs leading-relaxed text-faint">
              {t("nav.noPlaylists")}
            </p>
          )
        ) : (
          <>
            {/* Klasörsüz listeler önce, sonra klasörler (v1.9.6). Klasör bir
                etikettir; açık/kapalı durumu yalnız bu cihazda tutulur. */}
            {grouped.loose.map((pl) => item(pl))}
            {grouped.folders.map(([folder, items]) => {
              const open = !closedFolders.has(folder);
              return (
                <Fragment key={folder}>
                  <div className="ui-fold" data-open={!collapsed}>
                    <div>
                      <button
                        onClick={() => toggleFolder(folder)}
                        aria-expanded={open}
                        className="mt-1 flex w-full items-center gap-1.5 rounded-md px-3 py-1.5 text-left text-xs font-medium text-muted hover:bg-surface hover:text-text"
                      >
                        <ChevronRight
                          size={13}
                          className={`shrink-0 transition-transform ${open ? "rotate-90" : ""}`}
                        />
                        <FolderIcon size={13} className="shrink-0 text-faint" />
                        <span className="truncate">{folder}</span>
                        {/* Kapalı klasördeki liste çalıyorsa klasör söylesin. */}
                        {!open && items.some((pl) => pl.id === playingId) && (
                          <PlayingBars moving={moving} size={11} />
                        )}
                        <span className="ml-auto text-[11px] text-faint">{items.length}</span>
                      </button>
                    </div>
                  </div>
                  <div className="ui-fold" data-open={open || collapsed}>
                    <div>{items.map((pl) => item(pl, true))}</div>
                  </div>
                </Fragment>
              );
            })}
          </>
        )}
      </div>

      <div className="shrink-0 border-t border-border px-2 py-2">
        {/* Profil — Ayarlar'ın hemen üstü. Eskiden pencere başlık şeridindeydi:
            24px'lik düğme hem küçük hem de sürükleme bölgesiyle çakışıyordu. */}
        {/* Ayarlar artık PROFİL MENÜSÜNÜN İÇİNDE — hesap, tema, dil ve
            ayarların hepsi tek yerde toplandı. */}
        <ProfileMenu collapsed={collapsed} />
      </div>
    </aside>
  );
}
