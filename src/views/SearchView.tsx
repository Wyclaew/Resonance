import "../styles/ui.css";
import { useState, useRef, useEffect } from "react";
import { Search, Loader2, AlertCircle, Clock, X, Music2, TextQuote } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import TrackRow from "../components/TrackRow";
import type { Track } from "../types";
import { usePlayerStore } from "../store/usePlayerStore";
import { useSettingsStore } from "../store/useSettingsStore";
import { isLikelySong } from "../lib/recommender";
import { isTauri } from "../lib/db";
import { useT } from "../lib/i18n";
import { useOnline } from "../lib/net";
import { searchLibrary, playlistsHint, type LibraryHit } from "../lib/librarySearch";

const DEBOUNCE_MS = 150;
const MIN_CHARS = 2;
const HISTORY_KEY = "resonance.searchHistory";
const HISTORY_MAX = 8;

// ⭐ Küçük bellek içi LRU: aynı sorgu tekrar yazılınca (geri silip yeniden yazma,
// geçmişten seçme, sekmeler arası dönüş) ağa gitmeden ANINDA gelir. Süreli —
// YouTube sonuçları dakikalar içinde pek değişmez ama saatlerce eski kalmasın.
const CACHE_MAX = 40;
const CACHE_TTL_MS = 10 * 60 * 1000;
const searchCache = new Map<string, { at: number; res: Track[] }>();
function cacheGet(key: string): Track[] | null {
  const hit = searchCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    searchCache.delete(key);
    return null;
  }
  // LRU: en sona taşı
  searchCache.delete(key);
  searchCache.set(key, hit);
  return hit.res;
}
function cachePut(key: string, res: Track[]) {
  if (res.length === 0) return; // boş sonucu önbellekleme (geçici hata olabilir)
  searchCache.delete(key);
  searchCache.set(key, { at: Date.now(), res });
  while (searchCache.size > CACHE_MAX) {
    const oldest = searchCache.keys().next().value;
    if (oldest === undefined) break;
    searchCache.delete(oldest);
  }
}

// Boş ekrandaki dalga: ortada yüksek, kenarlara doğru sönen çubuklar.
const WAVE = Array.from({ length: 33 }, (_, i) => {
  const x = (i - 16) / 16;
  return Math.max(0.08, Math.exp(-4 * x * x) * (0.72 + 0.28 * Math.cos(i * 1.9)));
});

function loadHistory(): string[] {
  try {
    return JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]");
  } catch {
    return [];
  }
}
function saveHistory(h: string[]) {
  localStorage.setItem(HISTORY_KEY, JSON.stringify(h.slice(0, HISTORY_MAX)));
}

export default function SearchView() {
  const t = useT();
  const online = useOnline();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Track[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searched, setSearched] = useState(false);
  const [history, setHistory] = useState<string[]>(loadHistory);
  // Geçmiş yalnız istenince açılır (kutuya tıklama ya da ↓): sayfaya girince
  // imleç kutuda olduğu için hep açık geliyordu.
  const [historyOpen, setHistoryOpen] = useState(false);
  // Klavyeyle seçili satır; -1 = yok.
  const [cursor, setCursor] = useState(-1);
  const listRef = useRef<HTMLDivElement>(null);
  // ⭐ SÖZDEN ARAMA (v1.8.3): "aklımda söz var, ad yok". lrclib'in arama ucu
  // sözü bulur, biz de bulunan şarkıyı YouTube'da arayıp çalarız.
  const [mode, setMode] = useState<"track" | "lyrics">("track");
  const [lyricHits, setLyricHits] = useState<
    { title: string; artist: string; snippet: string }[]
  >([]);
  const reqId = useRef(0);
  // ⭐ Kütüphane eşleşmeleri (v1.9.9+): YouTube'u beklemeden, bellekten anında.
  const [libHits, setLibHits] = useState<LibraryHit[]>([]);
  const libReq = useRef(0);

  const current = usePlayerStore((s) => s.current);
  const status = usePlayerStore((s) => s.status);
  const playNow = usePlayerStore((s) => s.playNow);

  function remember(q: string) {
    setHistory((prev) => {
      const next = [q, ...prev.filter((x) => x !== q)].slice(0, HISTORY_MAX);
      saveHistory(next);
      return next;
    });
  }
  function removeHistory(q: string, e: React.MouseEvent) {
    e.stopPropagation();
    setHistory((prev) => {
      const next = prev.filter((x) => x !== q);
      saveHistory(next);
      return next;
    });
  }

  async function runSearch(q: string, addToHistory = false) {
    if (!isTauri()) {
      setError(t("search.tauriOnly"));
      setSearched(true);
      return;
    }
    const id = ++reqId.current;
    setLoading(true);
    setError(null);
    try {
      if (mode === "lyrics") {
        // ⚠️ ÖLÇÜLDÜ (v1.9.6): lrclib'in arama ucu SÖZ İÇİNDE ARAMIYOR, yalnız
        // şarkı adı/sanatçı eşliyor ("i got my drivers license last week" → 0
        // sonuç). Aklındaki DİZEDEN şarkıyı bulan asıl yol YouTube araması:
        // söz videolarının başlık/altyazı metni indekslenmiş durumda (aynı
        // dize → "Olivia Rodrigo - drivers license", "Rihanna - We Found Love").
        // İkisini birlikte çalıştırıyoruz: lrclib ad eşleşmesini, YouTube
        // dizeyi bulur.
        const [hits, tracks] = await Promise.all([
          invoke<{ title: string; artist: string; snippet: string }[]>(
            "search_lyrics",
            { query: q }
          ).catch(() => []),
          invoke<Track[]>("search_youtube", {
            query: `${q} lyrics`,
            limit: 12,
            cookiesBrowser: useSettingsStore.getState().cookiesBrowser,
          }).catch(() => [] as Track[]),
        ]);
        if (id === reqId.current) {
          setLyricHits(hits);
          setResults(tracks.filter((tr) => isLikelySong(tr)));
          setSearched(true);
          if (addToHistory) remember(q);
        }
      } else {
        const key = q.toLowerCase();
        const cached = cacheGet(key);
        const res =
          cached ??
          (await invoke<Track[]>("search_youtube", {
            query: q,
            limit: 20,
            cookiesBrowser: useSettingsStore.getState().cookiesBrowser,
          }));
        if (!cached) cachePut(key, res);
        // Eski (yavaş) yanıt yeni sorgunun sonucunun üstüne yazmasın: id koruması.
        if (id === reqId.current) {
          setResults(res);
          setLyricHits([]);
          setSearched(true);
          if (addToHistory) remember(q);
        }
      }
    } catch (e) {
      if (id === reqId.current) setError(String(e));
    } finally {
      if (id === reqId.current) setLoading(false);
    }
  }

  // Yazdıkça otomatik ara (debounce). Sonuçlar gelene kadar eski liste durur.
  useEffect(() => {
    const q = query.trim();
    if (q.length < MIN_CHARS) {
      reqId.current++;
      setResults([]);
      setLyricHits([]);
      setError(null);
      setSearched(false);
      setLoading(false);
      return;
    }
    // Ağ yokken sorma: yt-dlp ~17 sn deneyip "sonuç yok" diyordu. Ağ dönünce
    // bu efekt yeniden çalışır ve yazılı sorgu kendiliğinden aranır.
    if (!online) {
      reqId.current++;
      setError(null);
      setLoading(false);
      return;
    }
    const handle = setTimeout(() => runSearch(q), DEBOUNCE_MS);
    return () => clearTimeout(handle);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, mode, online]);

  // Kütüphane araması: debounce YOK (bellek içi), yalnız şarkı kipinde.
  useEffect(() => {
    const id = ++libReq.current;
    const q = query.trim();
    if (mode !== "track" || q.length < MIN_CHARS) {
      setLibHits([]);
      return;
    }
    searchLibrary(q)
      .then((h) => {
        if (id === libReq.current) setLibHits(h);
      })
      .catch(() => {
        if (id === libReq.current) setLibHits([]);
      });
  }, [query, mode]);

  // Söz sonucundan çalma: lrclib yalnız "hangi şarkı" sorusunu cevaplar,
  // sesi yine YouTube'dan buluyoruz.
  async function playFromLyricHit(h: { title: string; artist: string }) {
    if (!isTauri()) return;
    setLoading(true);
    try {
      const res = await invoke<Track[]>("search_youtube", {
        query: `${h.artist} ${h.title}`,
        limit: 5,
        cookiesBrowser: useSettingsStore.getState().cookiesBrowser,
      });
      if (res.length > 0) {
        setResults(res);
        setLyricHits([]);
        playNow(res[0], res);
      } else {
        setError(t("search.noResults"));
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }

  const showHistory = historyOpen && query.trim().length === 0 && history.length > 0;
  const idle =
    !error && !searched && !loading && (online || !query.trim()) && results.length === 0 && libHits.length === 0;

  const playLibraryHit = (h: LibraryHit) => {
    playNow(
      h.track,
      libHits.map((x) => x.track)
    );
    if (query.trim()) remember(query.trim());
  };
  const playResult = (tr: Track) => {
    playNow(tr, results);
    if (query.trim()) remember(query.trim());
  };
  const openHistory = (h: string) => {
    setQuery(h);
    setHistoryOpen(false);
    void runSearch(h, true);
  };

  // Ekrandaki sırayla aynı: ok tuşları bu listede gezer, Enter seçileni açar.
  const actions: (() => void)[] = showHistory
    ? history.map((h) => () => openHistory(h))
    : [
        ...lyricHits.map((h) => () => void playFromLyricHit(h)),
        ...libHits.map((h) => () => playLibraryHit(h)),
        ...results.map((tr) => () => playResult(tr)),
      ];
  const libStart = lyricHits.length;
  const resultStart = libStart + libHits.length;

  // Liste değişince eski seçim başka bir şarkıyı göstermesin.
  useEffect(() => setCursor(-1), [query, mode, showHistory, results, lyricHits, libHits]);
  useEffect(() => {
    if (cursor < 0) return;
    listRef.current
      ?.querySelector(`[data-row="${cursor}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [cursor]);

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (query.trim() === "" && !historyOpen) setHistoryOpen(true);
      else setCursor((c) => Math.min(actions.length - 1, c + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setCursor((c) => Math.max(-1, c - 1));
    } else if (e.key === "Escape") {
      if (historyOpen) setHistoryOpen(false);
      else setQuery("");
    } else if (e.key === "Enter") {
      const q = query.trim();
      if (cursor >= 0 && actions[cursor]) actions[cursor]();
      else if (q.length >= MIN_CHARS) void runSearch(q, true);
    }
  }
  const mark = (i: number) =>
    !showHistory && cursor === i ? "bg-surface ring-1 ring-inset ring-accent/60" : "";

  return (
    <div className="flex h-full flex-col">
      <div className="px-8 pt-8">
        <div className="relative">
          <div className="flex items-center gap-3 rounded-xl border border-border bg-surface px-4 py-3.5 transition-colors focus-within:border-accent/60">
            <Search
              size={18}
              className={`shrink-0 ${loading ? "text-accent" : "text-faint"}`}
            />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onClick={() => setHistoryOpen(true)}
              onBlur={() => setHistoryOpen(false)}
              onKeyDown={onKeyDown}
              placeholder={t(mode === "lyrics" ? "search.lyricsPlaceholder" : "search.placeholder")}
              aria-label={t("nav.search")}
              className="min-w-0 flex-1 bg-transparent text-[15px] outline-none placeholder:text-faint"
            />
            {loading && (
              <Loader2 size={16} className="shrink-0 animate-spin text-accent" />
            )}
            {query && (
              <button
                onClick={() => setQuery("")}
                title={t("common.clear")}
                aria-label={t("common.clear")}
                className="shrink-0 text-faint transition-colors hover:text-text"
              >
                <X size={16} />
              </button>
            )}
            {/* Sözden bulma: ayrı bir satır yerine kutunun içindeki anahtar. */}
            <button
              onClick={() => {
                setMode((m) => (m === "lyrics" ? "track" : "lyrics"));
                setLyricHits([]);
                setResults([]);
                setSearched(false);
              }}
              title={t("search.modeLyrics")}
              aria-label={t("search.modeLyrics")}
              aria-pressed={mode === "lyrics"}
              className={`grid h-7 w-7 shrink-0 place-items-center rounded-md transition-colors ${
                mode === "lyrics" ? "bg-accent text-bg" : "text-faint hover:text-text"
              }`}
            >
              <TextQuote size={16} />
            </button>
          </div>

          {/* Arama geçmişi */}
          {showHistory && (
            <div className="absolute left-0 right-0 z-30 mt-1 animate-pop-in overflow-hidden rounded-xl border border-border bg-surface-2 py-1 shadow-2xl">
              {history.map((h, i) => (
                <button
                  key={h}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    openHistory(h);
                  }}
                  className={`group flex w-full items-center gap-3 px-4 py-2 text-left text-sm hover:bg-surface-3 hover:text-text ${
                    cursor === i ? "bg-surface-3 text-text" : "text-muted"
                  }`}
                >
                  <Clock size={14} className="shrink-0 text-faint" />
                  <span className="flex-1 truncate">{h}</span>
                  <span
                    role="button"
                    aria-label={t("common.remove")}
                    onMouseDown={(e) => {
                      e.preventDefault(); // odak kutuda kalsın, liste kapanmasın
                      removeHistory(h, e);
                    }}
                    className="text-faint opacity-0 hover:text-text group-hover:opacity-100"
                  >
                    <X size={14} />
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      <div
        ref={listRef}
        className={`mt-4 min-h-0 flex-1 overflow-y-auto px-6 pb-6 transition-opacity ${
          loading && results.length > 0 ? "opacity-60" : "opacity-100"
        }`}
      >
        {error && (
          <div className="mx-2 flex items-center gap-2 rounded-md border border-down/30 bg-down/10 px-3 py-2 text-sm text-down">
            <AlertCircle size={15} />
            {error}
          </div>
        )}

        {!online && query.trim().length >= MIN_CHARS && (
          <p className="px-2 pb-2 text-sm text-faint">{t("common.offline")}</p>
        )}

        {/* Boşken yazı yok; yalnız sakin bir dalga (styles/ui.css). */}
        {idle && (
          <div aria-hidden className="grid h-full place-items-center pb-16">
            <div className="search-wave">
              {WAVE.map((h, i) => (
                <i key={i} style={{ "--h": h, "--i": i } as React.CSSProperties} />
              ))}
            </div>
          </div>
        )}

        {/* İlk arama yükleniyor — iskelet (skeleton) */}
        {loading && results.length === 0 && (
          <div className="space-y-1 px-2">
            {Array.from({ length: 8 }).map((_, i) => (
              <div key={i} className="flex items-center gap-3 py-2">
                <div className="skeleton h-10 w-10 shrink-0" />
                <div className="flex-1 space-y-2">
                  <div
                    className="skeleton h-3"
                    style={{ width: `${45 - (i % 4) * 8}%` }}
                  />
                  <div className="skeleton h-2.5 w-1/5" />
                </div>
              </div>
            ))}
          </div>
        )}

        {!error &&
          online &&
          searched &&
          results.length === 0 &&
          lyricHits.length === 0 &&
          libHits.length === 0 &&
          !loading && (
            <p className="py-24 text-center text-sm text-faint">
              {t("search.noResults")}
            </p>
          )}

        {/* Söz sonuçları: tıklayınca şarkı YouTube'da aranıp çalınır. */}
        {lyricHits.map((h, i) => (
          <button
            key={`${h.title}-${h.artist}-${i}`}
            data-row={i}
            onClick={() => void playFromLyricHit(h)}
            className={`flex w-full items-start gap-3 rounded-md px-2 py-2.5 text-left transition-colors hover:bg-surface ${mark(i)}`}
          >
            <span className="mt-0.5 w-6 shrink-0 text-center text-xs tabular-nums text-faint">
              {i + 1}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm">{h.title}</span>
              <span className="block truncate text-xs text-muted">{h.artist}</span>
              {h.snippet && (
                <span className="mt-0.5 block truncate text-xs italic text-faint">
                  "{h.snippet}"
                </span>
              )}
            </span>
          </button>
        ))}

        {/* ⭐ Kütüphanende: aynı şarkı hangi listede, YouTube'a gitmeden gör. */}
        {libHits.length > 0 && (
          <div className="mb-3">
            <div className="px-2 pb-1 pt-1 text-[11px] font-semibold uppercase tracking-wider text-faint">
              {t("search.inLibrary")} · {libHits.length}
            </div>
            {libHits.map((h, i) => (
              <button
                key={h.track.id}
                data-row={libStart + i}
                onClick={() => playLibraryHit(h)}
                className={`flex w-full items-center gap-3 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-surface ${
                  current?.id === h.track.id ? "text-accent" : ""
                } ${mark(libStart + i)}`}
              >
                <span className="grid h-10 w-10 shrink-0 place-items-center overflow-hidden rounded bg-surface-3 text-faint">
                  {h.track.thumbnail ? (
                    <img src={h.track.thumbnail} alt="" className="h-full w-full object-cover" />
                  ) : (
                    <Music2 size={16} />
                  )}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm">{h.track.title}</span>
                  <span className="block truncate text-xs text-muted">{h.track.artist}</span>
                </span>
                <span className="max-w-[40%] truncate text-[11px] text-faint">
                  {playlistsHint(h, 3)}
                </span>
              </button>
            ))}
          </div>
        )}

        {results.map((tr, i) => (
          <div
            key={tr.id}
            data-row={resultStart + i}
            className={`rounded-md ${mark(resultStart + i)}`}
          >
            <TrackRow
              track={tr}
              index={i}
              isCurrent={current?.id === tr.id}
              isPlaying={status === "playing"}
              isLoading={status === "loading"}
              onPlay={() => playResult(tr)}
            />
          </div>
        ))}
      </div>
    </div>
  );
}
