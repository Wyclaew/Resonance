import { useRef, useState, type ReactNode } from "react";
import {
  ArrowDownUp,
  Check,
  CheckSquare,
  ChevronLeft,
  ChevronRight,
  CircleCheck,
  DownloadCloud,
  Folder as FolderIcon,
  MoreHorizontal,
  Palette,
  Share2,
  Trash2,
} from "lucide-react";
import Popover from "./Popover";
import { useT, type TrKey } from "../lib/i18n";

export type SortMode =
  | "manual"
  | "karma"
  | "title"
  | "artist"
  | "addedNew"
  | "addedOld"
  | "duration";

const SORT_LABELS: Record<SortMode, TrKey> = {
  manual: "playlist.sortManualShort",
  karma: "playlist.karma",
  title: "playlist.sortTitleAz",
  artist: "playlist.sortArtistAz",
  addedNew: "playlist.sortAddedNew",
  addedOld: "playlist.sortAddedOld",
  duration: "playlist.sortDuration",
};

type Page = "main" | "sort" | "folder";

interface Props {
  empty: boolean;
  allDownloaded: boolean;
  downloading: boolean;
  onDownloadAll: () => void;
  sortMode: SortMode;
  onSort: (mode: SortMode) => void;
  selectMode: boolean;
  onToggleSelect: () => void;
  folder?: string;
  folders: string[];
  onFolder: (name: string) => Promise<void>;
  onStyle: () => void;
  onShare: () => void;
  onDelete: () => void;
}

/**
 * Liste sayfasının "⋯" menüsü: oynat dışındaki her şey burada. Sıra ve klasör
 * alt sayfadır (PlayerMoreMenu ile aynı desen; iç içe iki açılır menü birbirini
 * kapatıyordu). Sıralama ya da seçim açıkken düğmede nokta durur.
 */
export default function PlaylistMoreMenu(props: Props) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<Page>("main");
  const [draft, setDraft] = useState("");
  const anyActive = props.sortMode !== "manual" || props.selectMode;

  const close = () => {
    setOpen(false);
    setPage("main");
    setDraft("");
  };
  const run = (fn: () => void) => () => {
    close();
    fn();
  };
  const pickFolder = (name: string) => run(() => void props.onFolder(name));

  const back = (title: string) => (
    <button
      onClick={() => setPage("main")}
      className="mb-1 flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left text-xs font-medium text-faint hover:text-text"
    >
      <ChevronLeft size={14} />
      {title}
    </button>
  );
  const next = (value?: string) => (
    <span className="flex max-w-[7rem] items-center gap-1 text-[11px] text-faint">
      <span className="truncate">{value}</span>
      <ChevronRight size={14} className="shrink-0" />
    </span>
  );

  return (
    <div className="relative" ref={ref}>
      <button
        onClick={() => (open ? close() : setOpen(true))}
        title={t("playlist.more")}
        aria-label={t("playlist.more")}
        aria-expanded={open}
        className={`relative grid h-9 w-9 place-items-center rounded-full transition-colors hover:bg-surface hover:text-text ${
          open ? "bg-surface text-text" : "text-muted"
        }`}
      >
        <MoreHorizontal size={18} />
        {anyActive && (
          <span className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-accent" />
        )}
      </button>
      <Popover anchor={ref} open={open} onClose={close} width={240}>
        {page === "main" && (
          <>
            <Item
              icon={
                props.allDownloaded ? (
                  <CircleCheck size={15} className="text-up" />
                ) : (
                  <DownloadCloud size={15} />
                )
              }
              label={t(props.allDownloaded ? "playlist.downloadedAll" : "playlist.downloadAllBtn")}
              disabled={props.empty || props.allDownloaded || props.downloading}
              onClick={run(props.onDownloadAll)}
            />
            <Item
              icon={<ArrowDownUp size={15} />}
              label={t("playlist.sortTitle")}
              active={props.sortMode !== "manual"}
              trailing={next(t(SORT_LABELS[props.sortMode]))}
              onClick={() => setPage("sort")}
            />
            <Item
              icon={<CheckSquare size={15} />}
              label={t(props.selectMode ? "playlist.selectClear" : "playlist.selectMode")}
              active={props.selectMode}
              disabled={props.empty}
              onClick={run(props.onToggleSelect)}
            />
            <Item
              icon={<FolderIcon size={15} />}
              label={t("playlist.folder")}
              trailing={next(props.folder)}
              onClick={() => setPage("folder")}
            />
            <Item
              icon={<Palette size={15} />}
              label={t("playlist.style")}
              onClick={run(props.onStyle)}
            />
            <Item
              icon={<Share2 size={15} />}
              label={t("playlist.share")}
              disabled={props.empty}
              onClick={run(props.onShare)}
            />
            <div className="my-1 h-px bg-border" />
            <Item
              icon={<Trash2 size={15} />}
              label={t("playlist.deleteList")}
              danger
              onClick={run(props.onDelete)}
            />
          </>
        )}
        {page === "sort" && (
          <>
            {back(t("playlist.sortTitle"))}
            {(Object.keys(SORT_LABELS) as SortMode[]).map((m) => (
              <Choice
                key={m}
                label={t(SORT_LABELS[m])}
                selected={props.sortMode === m}
                onClick={run(() => props.onSort(m))}
              />
            ))}
          </>
        )}
        {page === "folder" && (
          <>
            {back(t("playlist.folder"))}
            <Choice
              label={t("playlist.folderNone")}
              selected={!props.folder}
              onClick={pickFolder("")}
            />
            {props.folders.map((f) => (
              <Choice
                key={f}
                label={f}
                selected={f === props.folder}
                onClick={pickFolder(f)}
              />
            ))}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (draft.trim()) pickFolder(draft.trim())();
              }}
              className="mt-1 flex items-center gap-1.5 border-t border-border pt-2"
            >
              <input
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder={t("playlist.folderNew")}
                className="min-w-0 flex-1 rounded-md border border-border bg-bg px-2 py-1 text-sm outline-none focus:border-accent"
              />
              <button
                type="submit"
                disabled={!draft.trim()}
                className="rounded-md bg-accent px-2 py-1 text-xs font-medium text-bg disabled:opacity-40"
              >
                {t("common.add")}
              </button>
            </form>
          </>
        )}
      </Popover>
    </div>
  );
}

function Item({
  icon,
  label,
  onClick,
  active,
  disabled,
  danger,
  trailing,
}: {
  icon: ReactNode;
  label: string;
  onClick: () => void;
  active?: boolean;
  disabled?: boolean;
  danger?: boolean;
  trailing?: ReactNode;
}) {
  const tone = danger
    ? "text-down"
    : active
    ? "text-accent"
    : "text-muted hover:text-text";
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-sm transition-colors hover:bg-surface-2 disabled:pointer-events-none disabled:opacity-40 ${tone}`}
    >
      <span className="shrink-0">{icon}</span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {trailing}
    </button>
  );
}

function Choice({
  label,
  selected,
  onClick,
}: {
  label: string;
  selected: boolean;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm transition-colors hover:bg-surface-2 ${
        selected ? "text-accent" : "text-text"
      }`}
    >
      <span className="truncate">{label}</span>
      {selected && <Check size={14} className="shrink-0" />}
    </button>
  );
}
