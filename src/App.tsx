import { lazy, Suspense, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, emit } from "@tauri-apps/api/event";
import Sidebar from "./components/Sidebar";
import NowPlayingBar from "./components/NowPlayingBar";
import LyricsPanel from "./components/LyricsPanel";
import QueuePanel from "./components/QueuePanel";
import CommandPalette from "./components/CommandPalette";
import Screensaver from "./components/Screensaver";
import Onboarding from "./components/Onboarding";
import WindowControls from "./components/WindowControls";
import Toasts from "./components/Toasts";
import MiniPlayer from "./components/MiniPlayer";
import MenuBarPlayer from "./components/MenuBarPlayer";
import { getDb, isTauri } from "./lib/db";
import { onPlaceholders, onRemoteApplied, startSync, stopSync } from "./lib/sync/engine";
import { loadPlaylistStyles } from "./lib/playlistProfile";
import { LIBRARY_CHANGED_EVENT, repairPlaceholderTracks } from "./lib/placeholderRepair";
import { maybeWeeklyCloudBackup } from "./lib/cloudBackup";
import { cacheCovers } from "./lib/covers";
import { startRemoteControl } from "./lib/remote";
import { ensureDiscoverWeek } from "./lib/discoverWeek";
// ⭐ Seyrek kullanılan görünümler tembel yüklenir (aşağıda, view importlarının yanında).
import UpdateDialog, { type UpdateInfo } from "./components/UpdateDialog";
import { loadSettings, setSetting } from "./lib/settings";
import { auditRelinks } from "./lib/relinkAudit";
import { onAuthEvent, wasSignOutIntentional } from "./lib/sync/client";
import { latestRemoteQueue, localQueueUpdatedAt, shouldOfferQueue } from "./lib/deviceQueue";
import { t } from "./lib/i18n";
import { useToastStore } from "./store/useToastStore";
import { autoDownloadTopTracks, pruneAudioCache } from "./lib/library";
import {
  initPlayer,
  usePlayerStore,
  prewarmDiscovery,
  prewarmQueueUrls,
} from "./store/usePlayerStore";
import { noteHeard } from "./store/player/listening";
import HomeView from "./views/HomeView";
import DiscoverView from "./views/DiscoverView";
import SearchView from "./views/SearchView";
import LibraryView from "./views/LibraryView";
import DownloadsView from "./views/DownloadsView";
import PlaylistView from "./views/PlaylistView";
// ⭐ TEMBEL GÖRÜNÜMLER (v1.9.9): ana paket küçülsün; ilk açılışta yalnız
// Şu An/Keşfet/Ara/Kütüphane/İndirilenler/Liste gerekir. Suspense yedeği
// `null` — yerelden yükleme onlarca ms, iskelet göstermek titreme olurdu.
const ImportView = lazy(() => import("./views/ImportView"));
const SettingsView = lazy(() => import("./views/SettingsView"));
const StatsView = lazy(() => import("./views/StatsView"));
const TasteView = lazy(() => import("./views/TasteView"));
const WrappedView = lazy(() => import("./views/WrappedView"));
const ArtistView = lazy(() => import("./views/ArtistView"));
const AccountView = lazy(() => import("./views/AccountView"));
const WrappedStory = lazy(() => import("./components/WrappedStory"));
import { useAppStore } from "./store/useAppStore";
import { useLibraryStore } from "./store/useLibraryStore";
import { usePlaylistStore } from "./store/usePlaylistStore";
import { useSettingsStore } from "./store/useSettingsStore";
import { parseEq, pushEq } from "./lib/eq";
import { useDocumentLang } from "./lib/useDocumentLang";
import { setMotionBackgrounded, setPowerSave } from "./lib/motion";
import { applyLook, parseLook, rememberFirstPaint } from "./lib/look";
import { volumeCap } from "./lib/volume";
import LookBackdrop from "./components/LookBackdrop";
import Splash from "./components/Splash";
import {
  saveMiniGeometry,
  toggleMiniPlayer,
  type MiniCommand,
  type MiniState,
} from "./lib/miniPlayer";
import { voteCurrent, KARMA_EVENT } from "./lib/vote";
import { getTrackKarma } from "./lib/playlists";

// ⭐ MİNİ PENCERE: aynı frontend `?mini=1` ile yüklenir ve TAMAMEN farklı
// (küçük) bir arayüz render eder. Ayrı bir HTML girişi tutmaya gerek yok.
// `?mini=bar` macOS'taki menü çubuğu oynatıcısıdır (src-tauri/src/menubar).
const MINI_KIND =
  typeof window === "undefined"
    ? null
    : new URLSearchParams(window.location.search).get("mini");

function CurrentView() {
  const view = useAppStore((s) => s.view);
  const activePlaylistId = useAppStore((s) => s.activePlaylistId);

  switch (view) {
    case "now":
      return <HomeView />;
    case "discover":
      return <DiscoverView />;
    case "search":
      return <SearchView />;
    case "library":
      return <LibraryView />;
    case "downloads":
      return <DownloadsView />;
    case "playlist":
      return <PlaylistView playlistId={activePlaylistId} />;
    case "import":
      return <ImportView />;
    case "stats":
      return <StatsView />;
    case "taste":
      return <TasteView />;
    case "wrapped":
      return <WrappedView />;
    // ⚠️ `activePlaylistId` alanı burada SANATÇI ADINI taşır — gezinme
    // argümanı tek alan olduğu için yeniden kullanılıyor.
    case "artist":
      return <ArtistView artist={activePlaylistId ?? ""} />;
    case "account":
      return <AccountView />;
    case "settings":
      return <SettingsView />;
    default:
      return <HomeView />;
  }
}

// ⭐ CİHAZLAR ARASI DEVAM — ARTIK SORARAK (v1.9.0).
//
// ⚠️ ESKİDEN OTOMATİKTİ ve kullanıcı bunu istemedi: "benim isteğim dışında
// Windows keşfetim Mac'e geçebiliyor; keşfet ben istersem değişsin". Haklı —
// başka bir cihazda gezinirken burada kurulmuş Keşfet partisinin sessizce
// değişmesi, en sinir bozucu senkron davranışı. Artık hiçbir şeyi kendiliğinden
// DEĞİŞTİRMİYORUZ: yalnız "getirmek ister misin?" diye soruyoruz; kuyruk
// ancak düğmeye basılırsa değişir.
//
// Diğer iki açık yol duruyor: Şu An'daki "kaldığın yer" kartı ve Keşfet'teki
// "Başka cihaz" seçici.
async function offerRemoteQueue(): Promise<void> {
  const st = usePlayerStore.getState();
  if (st.status === "playing" || st.status === "loading") return;

  const [remote, localAt] = await Promise.all([
    latestRemoteQueue(),
    localQueueUpdatedAt(),
  ]);
  if (!remote || remote.updatedAt <= localAt) return;
  if (!shouldOfferQueue(remote)) return;

  useToastStore.getState().show(
    t("sync.remoteQueueOffer", { device: remote.deviceName }),
    "info",
    {
      label: t("sync.remoteQueueBring"),
      fn: async () => {
        if (remote.mode === "discovery") {
          usePlayerStore.getState().restoreDiscovery({
            queue: remote.queue,
            queueIndex: remote.queueIndex,
            seedArtists: remote.seeds,
            filters: remote.filters,
            positionMs: remote.positionMs,
          });
        } else {
          usePlayerStore
            .getState()
            .restoreQueue(remote.queue, remote.queueIndex, remote.positionMs);
        }
        useToastStore
          .getState()
          .show(t("sync.resumedFrom", { device: remote.deviceName }), "info");
      },
    },
    // Fark edilmesi için biraz uzun dursun; yine de kendiliğinden kaybolur.
    14_000
  );
}

/**
 * Mini pencereye durum gönder.
 *
 * Tema/vurgu DOM'dan OKUNUR (ayarlardan yeniden hesaplanmaz): ana pencerede
 * o an gerçekten uygulanan değer neyse mini de birebir onu alsın — açık temada
 * vurgunun koyulaştırılması gibi kuralları ikinci kez yazmak zorunda kalmayız.
 */
let miniEmitAt = 0;
let miniEmitTimer: ReturnType<typeof setTimeout> | undefined;

// Mini'ye gönderilen karma önbelleği: parça değişince ya da oy/geri al
// (KARMA_EVENT) olunca tazelenir; ses sürüklerken her yayında DB'ye gitmesin.
let miniKarmaCache: {
  id: string;
  karma: number;
  lastVoteAt?: number;
  myVote: -1 | 0 | 1;
} | null = null;
// Mini'nin en son oy komutuna verdiğimiz cevap (iyimser arayüz bununla kapanır).
let miniVoteAck: { seq: number; ok: boolean } | undefined;

async function emitMiniState(): Promise<void> {
  // Kısıtla: ses kaydıracı sürüklenirken saniyede onlarca kez tetikleniyor;
  // her olay TÜM webview'lere serileşip gidiyor. Son durum yine de gider
  // (kuyruğa alınan çağrı), sadece seyrekleşir.
  // Ana pencere gizliyken (menü çubuğuna çekilmişken) WebKit sayaçları saniyeye
  // yuvarlar: ertelenen yayın geç kalırdı, o yüzden hemen gönderilir.
  const now = Date.now();
  if (now - miniEmitAt < 120 && !document.hidden) {
    clearTimeout(miniEmitTimer);
    miniEmitTimer = setTimeout(() => void emitMiniState(), 140);
    return;
  }
  miniEmitAt = now;
  // Karma: yalnız oy verilebilir parçada okunur; önbellek parçaya bağlı.
  const cur = usePlayerStore.getState().current;
  if (cur?.playlistId && cur.id) {
    if (miniKarmaCache?.id !== cur.id) {
      try {
        const k = await getTrackKarma(cur.playlistId, cur.id);
        miniKarmaCache = {
          id: cur.id,
          karma: k.karma,
          lastVoteAt: k.lastVoteAt,
          myVote: k.myVote as -1 | 0 | 1,
        };
      } catch {
        miniKarmaCache = null; // okunamazsa karma göstergesiz devam
      }
    }
  } else {
    miniKarmaCache = null;
  }
  const p = usePlayerStore.getState();
  const s = useSettingsStore.getState();
  const c = p.current;
  const root = document.documentElement;
  const nextItem = p.queue[p.queueIndex + 1];
  const state: MiniState = {
    title: c?.title ?? "",
    artist: c?.artist ?? "",
    thumbnail: c?.thumbnail,
    status: p.status,
    volume: p.volume,
    muted: p.muted,
    positionMs: p.positionMs,
    durationMs: p.durationMs,
    nextTitle: nextItem?.title ?? "",
    nextArtist: nextItem?.artist ?? "",
    canVote: Boolean(c?.playlistId && c?.id),
    theme: root.getAttribute("data-theme") ?? "dark",
    accent:
      getComputedStyle(root).getPropertyValue("--color-accent").trim() ||
      s.accentColor,
    lang: s.language,
    look: parseLook(s.look),
    powerSave: s.powerSave,
    volumeMax: volumeCap(),
    error: p.error ?? undefined,
    karma: miniKarmaCache && miniKarmaCache.id === c?.id ? miniKarmaCache.karma : 0,
    lastVoteAt:
      miniKarmaCache && miniKarmaCache.id === c?.id
        ? miniKarmaCache.lastVoteAt
        : undefined,
    myVote:
      miniKarmaCache && miniKarmaCache.id === c?.id ? miniKarmaCache.myVote : 0,
    voteAck: miniVoteAck,
  };
  await emit("mini-state", state);
}

// Windows mı? (çerçevesiz pencerede sol boşluk/buton yerleşimi için)
const isWindows =
  typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);

// Hex rengi verilen oranla koyulaştırır (açık tema kontrastı için).
function darken(hex: string, factor: number): string {
  const m = /^#?([\da-f]{6})$/i.exec(hex.trim());
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((c) =>
    Math.max(0, Math.min(255, Math.round(c * factor)))
  );
  return `#${ch.map((c) => c.toString(16).padStart(2, "0")).join("")}`;
}

export default function App() {
  // Mini pencere: ağır ana arayüzü hiç kurmadan küçük oynatıcıyı göster.
  // (Hook sırası bozulmasın diye tüm hook'lardan ÖNCE, ama App'in kendi
  // gövdesinde erken dönüş yapılamaz → ayrı bileşene ayrıldı.)
  if (MINI_KIND === "bar") return <MenuBarPlayer />;
  if (MINI_KIND !== null) return <MiniPlayer />;
  return <MainApp />;
}

function MainApp() {
  useDocumentLang();
  const accentColor = useSettingsStore((s) => s.accentColor);
  // Ekolayzer: ayarlar yüklenince / değişince ses motoruna it (bayat değer
  // ya da erken çağrı olmasın diye `ready` beklenir; bypass'ta Rust'ta maliyet yok).
  const eqJson = useSettingsStore((s) => s.eqJson);
  const settingsReady = useSettingsStore((s) => s.ready);
  useEffect(() => {
    if (settingsReady) pushEq(parseEq(eqJson));
  }, [eqJson, settingsReady]);
  // Ses kalitesi indirme motorunda durur. Ayar senkronlandığı için başka
  // cihazdan da değişebilir; yalnız açılışta bildirmek yetmiyordu.
  const audioQuality = useSettingsStore((s) => s.audioQuality);
  useEffect(() => {
    if (!settingsReady || !isTauri()) return;
    invoke("set_audio_quality", { quality: audioQuality }).catch(() => {});
  }, [audioQuality, settingsReady]);
  const theme = useSettingsStore((s) => s.theme);
  const look = useSettingsStore((s) => parseLook(s.look));
  const powerSave = useSettingsStore((s) => s.powerSave);
  const volumeBoost = useSettingsStore((s) => s.volumeBoost);
  // Ayar DB'den gelmeden yazma: hatırlanan değeri varsayılanla ezerdi.
  useEffect(() => {
    if (settingsReady) setPowerSave(powerSave);
  }, [powerSave, settingsReady]);
  useEffect(() => {
    applyLook(look);
    if (settingsReady) rememberFirstPaint({ look, theme, accentColor });
  }, [look, theme, accentColor, settingsReady]);
  // Yükseltici kapanınca ses %100'e iner (sessizdeyse sessiz kalır).
  useEffect(() => {
    const p = usePlayerStore.getState();
    if (volumeBoost || p.volume <= 1) return;
    p.setVolume(1);
    if (p.muted) p.toggleMute();
  }, [volumeBoost]);
  const lyricsOpen = useAppStore((s) => s.lyricsOpen);
  const queueOpen = useAppStore((s) => s.queueOpen);
  const commandOpen = useAppStore((s) => s.commandOpen);
  const view = useAppStore((s) => s.view);
  const activePlaylistId = useAppStore((s) => s.activePlaylistId);
  const screensaverSeconds = useSettingsStore((s) => s.screensaverSeconds);
  const idle = useAppStore((s) => s.idle);
  const setIdle = useAppStore((s) => s.setIdle);
  const setBackgrounded = useAppStore((s) => s.setBackgrounded);

  // Ambiyans/ekran koruyucu: belirlenen süre etkileşim olmazsa devreye girer,
  // herhangi bir hareket/tuş/tıkla kapanır. 0 = kapalı. Pencere arka plandayken
  // (odak yok) tetiklenmez — ikinci ekranda dururken gereksiz animasyon çalmasın.
  useEffect(() => {
    if (!screensaverSeconds || screensaverSeconds <= 0) {
      setIdle(false);
      return;
    }
    let timer: ReturnType<typeof setTimeout>;
    const arm = () => {
      setIdle(false);
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!useAppStore.getState().backgrounded) setIdle(true);
      }, screensaverSeconds * 1000);
    };
    const events = ["mousemove", "mousedown", "keydown", "wheel", "touchstart"];
    events.forEach((e) => window.addEventListener(e, arm, { passive: true }));
    arm();
    return () => {
      clearTimeout(timer);
      events.forEach((e) => window.removeEventListener(e, arm));
    };
  }, [screensaverSeconds]);

  // Arka plan FPS modu: pencere odağı kaybedince (ör. ikinci ekranda, üstte başka
  // uygulama) animasyon/geçişleri durdur ve tick sıklığını kıs → GPU/CPU tasarrufu.
  useEffect(() => {
    const onBlur = () => {
      setBackgrounded(true);
      setMotionBackgrounded(true);
    };
    const onFocus = () => {
      setBackgrounded(false);
      setMotionBackgrounded(false);
    };
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
    };
  }, []);

  // DB'yi açılışta başlat (migration'ları tetikler). Tauri dışında atlanır.
  useEffect(() => {
    if (!isTauri()) return;
    getDb()
      .then(async () => {
        console.info("[resonance] veritabanı hazır");
        await Promise.all([
          useLibraryStore.getState().refresh(),
          usePlaylistStore.getState().refresh(),
        ]);
        useSettingsStore
          .getState()
          .load()
          .then(() => {
            const s = useSettingsStore.getState();
            if (s.rememberVolume) usePlayerStore.getState().setVolume(s.savedVolume);
            // Kaldığın yerden devam. mode:"discovery" → tüm Keşfet kuyruğu
            // (reroll atmadıkça değişmez); değilse tek şarkı (geriye dönük uyum).
            if (s.resumeState) {
              try {
                const r = JSON.parse(s.resumeState);
                // Konum ayrı kaydedilir; aynı parçaya aitse o geçerli.
                const pos = s.resumePosition ? JSON.parse(s.resumePosition) : null;
                const playingId = r.track?.id ?? r.queue?.[r.queueIndex ?? 0]?.id;
                if (pos?.id && pos.id === playingId) r.positionMs = pos.ms;
                if (r.mode === "discovery" && Array.isArray(r.queue) && r.queue.length) {
                  usePlayerStore.getState().restoreDiscovery({
                    queue: r.queue,
                    queueIndex: r.queueIndex ?? 0,
                    seedArtists: r.seedArtists ?? [],
                    filters: r.filters ?? [],
                    positionMs: r.positionMs || 0,
                  });
                } else if (r.track?.id) {
                  usePlayerStore.getState().restoreState(r.track, r.positionMs || 0);
                }
                // Kapanmadan önce dinlenen kısım, çıkışta kendi saatiyle yazılsın.
                const back = usePlayerStore.getState().current;
                // `null`: burada hiç çalmadı (devralınmış). Alan yoksa eski sürümün kaydıdır.
                if (back && pos?.id === back.id && pos.at !== null) noteHeard(back.uid, pos.at);
              } catch {
                /* bozuk resume state — yoksay */
              }
            }
            // Kuyruk (kaldığın yer / Keşfet partisi) geri geldiyse adreslerini
            // hemen ısıt: kullanıcı play'e bastığında beklemesin.
            prewarmQueueUrls();
            // Keşif önerilerini arka planda hazırla → Keşfet'e basınca anında başlasın.
            void prewarmDiscovery();
            // ⚠️ Önbellek budaması AYARLAR YÜKLENDİKTEN SONRA çalışmalı —
            // yukarıda çağrılırsa store hâlâ VARSAYILAN sınırı taşır ve
            // kullanıcının seçtiği (daha küçük) sınır hiç uygulanmaz.
            // İndirilenler korunur; yalnız geçici dosyalar en eskiden silinir.
            void pruneAudioCache();
            // Çevrimdışı hazırlık: en çok dinlenenleri arka planda indir.
            // Budamadan SONRA çağrılır — önce yer açılsın, sonra doldurulsun.
            void autoDownloadTopTracks((tr) =>
              useLibraryStore.getState().download(tr)
            );
          });
        // Veri varsa otomatik yedek al (kazara kayba karşı güvenlik ağı).
        const hasData =
          usePlaylistStore.getState().playlists.length > 0 ||
          useLibraryStore.getState().downloads.length > 0;
        if (hasData) invoke("backup_db").catch(() => {});
        // Bulut senkronu: yalnız yapılandırılmış VE oturum açıksa başlar
        // (aksi halde sessizce hiçbir şey yapmaz — uygulama %100 yerel).
        void startSync();
        // Liste tarzları belleğe: dinleme kaydı (recordOutgoing) eşzamanlı okur.
        void loadPlaylistStyles();
        // Telefon uzaktan kumanda olabilsin (tablo yoksa sessizce kapalı).
        void startRemoteControl();
        // ⚠️ SENKRON OTURUMU SESSİZCE DÜŞEBİLİYOR (jeton süresi dolar ya da
        // uygulama çevrimdışı açılır). Eskiden hiçbir şey söylenmiyordu:
        // kullanıcı senkronun çalıştığını sanıp diğer cihazdaki değişikliklerin
        // neden gelmediğini anlayamıyordu. Artık haber veriyoruz.
        onAuthEvent((event) => {
          if (event === "SIGNED_OUT") {
            stopSync();
            if (!wasSignOutIntentional()) {
              useToastStore.getState().show(t("sync.sessionLost"), "error");
            }
          }
          // ⭐ Çıkış yapıp yeniden girince senkron BAŞLAMIYORDU (yalnız
          // açılışta başlıyordu). Olayın içinden supabase çağrısı kilitlenir
          // (kendi belgesi) → bir sonraki döngüye bırakılır.
          // TOKEN_REFRESHED: çevrimdışı açılışta jetonun süresi dolmuşsa oturum
          // ancak ağ dönünce gelir; yalnız SIGNED_IN beklenince senkron o
          // oturum boyunca kapalı kalıyordu.
          if (event === "SIGNED_IN" || event === "TOKEN_REFRESHED") {
            setTimeout(() => {
              void startSync();
              void startRemoteControl();
            }, 0);
          }
        });
      })
      .catch((e) => console.error("[resonance] veritabanı hatası:", e));
    initPlayer();
  }, []);

  // ⭐ MİNİ PENCERE KÖPRÜSÜ: mini ayrı bir JS bağlamı olduğu için kuyruk
  // mantığına, veritabanına ve ayarlara erişemez; komutları buraya yollar,
  // biz uygularız. Durumu da `mini-state` ile ona geri iteriz.
  useEffect(() => {
    const un = listen<MiniCommand>("mini-command", (e) => {
      const p = usePlayerStore.getState();
      const cmd = e.payload;
      switch (cmd.action) {
        case "toggle":
          p.toggle();
          break;
        case "next":
          p.next();
          break;
        case "prev":
          p.prev();
          break;
        case "seek":
          p.seek(cmd.ms);
          break;
        case "volume":
          p.setVolume(cmd.value);
          break;
        case "mute":
          p.toggleMute();
          break;
        case "vote":
          // Oy alt bardakiyle AYNI yoldan geçer (ensureTrack + cooldown).
          // Bitince önbellek atılır ve mini'ye güncel karma + onay gider
          // (reddedilen oy da `ok:false` ile bildirilir → iyimser arayüz geri alınır).
          void voteCurrent(cmd.dir).then((r) => {
            miniKarmaCache = null;
            miniVoteAck = { seq: cmd.seq ?? 0, ok: r.ok };
            miniEmitAt = 0;
            void emitMiniState();
          });
          return; // yayın yukarıdaki then içinde, oy bittikten sonra
        case "showMain":
          invoke("focus_main_window").catch(() => {});
          break;
        case "geometry":
          saveMiniGeometry({ x: cmd.x, y: cmd.y, compact: cmd.compact });
          return; // durum değişmedi, yeniden yayına gerek yok
        case "sync":
          break; // aşağıdaki yayın zaten güncel durumu gönderiyor
      }
      void emitMiniState();
    });
    return () => {
      void un.then((f) => f());
    };
  }, []);

  // Karma değişti (alt bar / mini / geri al): mini'ye taze karmayı ilet.
  useEffect(() => {
    const onKarma = () => {
      miniKarmaCache = null;
      miniEmitAt = 0;
      void emitMiniState();
    };
    window.addEventListener(KARMA_EVENT, onKarma);
    return () => window.removeEventListener(KARMA_EVENT, onKarma);
  }, []);

  // Mini'ye durum iten efekt: bağımlılıklar mini'nin GÖSTERDİĞİ her alan.
  // (Çalarken pozisyon burada YOK — `playback-tick` ile saniyede 4 kez gidiyor.
  // Dururken motor boş olabilir ve tick taşımaz: sarma ancak böyle görünür.)
  const miniDeps = usePlayerStore((s) => {
    const n = s.queue[s.queueIndex + 1];
    return [
      s.current?.id,
      s.status,
      s.status === "playing" ? "" : Math.round(s.positionMs),
      s.volume,
      s.muted,
      s.error,
      n?.id,
      Boolean(s.current?.playlistId),
    ].join("|");
  });
  const miniTheme = useSettingsStore((s) => s.theme);
  const miniAccent = useSettingsStore((s) => s.accentColor);
  const miniLang = useSettingsStore((s) => s.language);
  useEffect(() => {
    // ⚠️ rAF ŞART: tema/vurgu DOM'a AŞAĞIDAKİ efektlerde yazılıyor ve React
    // efektleri TANIM SIRASINDA çalıştırıyor → burada doğrudan okusaydık bir
    // ÖNCEKİ temayı gönderirdik. (Ölçüldü: ana pencere açık temaya geçti,
    // mini oynatıcı koyu kaldı.) rAF geri çağrısı aynı commit'in TÜM
    // efektlerinden sonra, boyamadan önce çalışır.
    // ⚠️ Gizli pencerede rAF HİÇ çalışmaz: ana pencere kapalıyken şarkı
    // kendiliğinden değişince menü çubuğu oynatıcısı eski parçada kalırdı.
    // Mikro görev yine tüm efektlerden sonra koşar ve gizliyken yavaşlatılmaz.
    if (document.hidden) {
      queueMicrotask(() => void emitMiniState());
      return;
    }
    const id = requestAnimationFrame(() => void emitMiniState());
    return () => cancelAnimationFrame(id);
  }, [miniDeps, miniTheme, miniAccent, miniLang, look, powerSave, volumeBoost]);

  // ⭐ OTOMATİK GÜNCELLEME (v1.9.2) — v1.9.8'de köşedeki küçük toast yerine
  // EKRANIN ORTASINDA pencere (`UpdateDialog`). Güncel olunmadıkça HER
  // açılışta gösterilir; "devam et" yalnız bu oturum için kapatır. Ağ yoksa
  // ya da sürüm henüz yayımlanmadıysa sessiz (açılışı bozmasın).
  const [update, setUpdate] = useState<UpdateInfo | null>(null);
  useEffect(() => {
    if (!isTauri()) return;
    const id = setTimeout(() => {
      invoke<UpdateInfo | null>("app_update_info")
        .then((info) => {
          if (info) setUpdate(info);
        })
        .catch(() => {});
    }, 4_000);
    return () => clearTimeout(id);
  }, []);

  // Menü çubuğundaki (tepsi) metin: çalan parça. Uygulama gizliyken bile
  // orada ne çaldığı görünsün.
  const trackLabel = usePlayerStore((s) =>
    s.current ? `${s.current.title} — ${s.current.artist}` : ""
  );
  useEffect(() => {
    if (!isTauri()) return;
    invoke("set_tray_title", { text: trackLabel }).catch(() => {});
  }, [trackLabel]);

  // ⭐ TEMA/VURGU DOM'DAN İZLENİR. Yukarıdaki efekt yalnız AYAR değişince
  // çalışır; ama efektif tema ayar sabitken de değişebilir: tema "sistem"
  // iken macOS/Windows koyu↔açık geçtiğinde `data-theme` güncellenir, hiçbir
  // ayar değişmez ve mini eski temada kalırdı. Kök öğedeki `data-theme` ve
  // inline `style` (vurgu rengi) değişimlerini izleyip yeniden yayınlıyoruz.
  useEffect(() => {
    const obs = new MutationObserver(() => void emitMiniState());
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-look", "style"],
    });
    return () => obs.disconnect();
  }, []);

  // Uzaktan (diğer cihazdan) veri geldiğinde listeleri tazele — kullanıcı
  // Ayarlar'a girip elle yenilemek zorunda kalmasın.
  // ⭐ YILLIK ÖZET YIL SONUNDA (v1.9.6): kullanıcının isteği "sürekli
  // görünmesin, Spotify gibi yıl sonunda çıksın". Aralık ayında (ve ocağın
  // ilk haftasında) BİR KEZ sorulur; istersen Zevk/İstatistik sayfasından
  // yıl boyu açabilirsin.
  const [storyYear, setStoryYear] = useState<number | null>(null);
  useEffect(() => {
    if (!isTauri()) return;
    const now = new Date();
    const month = now.getMonth();
    const inSeason = month === 11 || (month === 0 && now.getDate() <= 7);
    if (!inSeason) return;
    const year = month === 0 ? now.getFullYear() - 1 : now.getFullYear();
    const key = `wrapped.seen.${year}`;
    let cancelled = false;
    const id = setTimeout(() => {
      void (async () => {
        const seen = (await loadSettings())[key];
        if (seen || cancelled) return;
        const db = await getDb();
        const rows = await db.select<{ n: number }[]>(
          `SELECT COUNT(*) AS n FROM play_history
            WHERE played_at >= $1 AND played_at < $2`,
          [new Date(year, 0, 1).getTime(), new Date(year + 1, 0, 1).getTime()]
        );
        // Birkaç şarkılık yıl için özet göstermek anlamsız.
        if ((rows[0]?.n ?? 0) < 50) return;
        useToastStore.getState().show(
          t("wrapped.storyReady", { year }),
          "info",
          {
            label: t("wrapped.storyOpen", { year }),
            fn: () => {
              void setSetting(key, String(Date.now()));
              setStoryYear(year);
            },
          },
          20_000
        );
      })();
    }, 35_000);
    return () => {
      cancelled = true;
      clearTimeout(id);
    };
  }, []);

  // Senkron yer tutucu parça açtıysa (bulutta parçası olmayan üyelik) adlarını
  // doldur; açılışta da bir kez bak (önceki turdan kalmış olabilir).
  useEffect(() => {
    const run = () =>
      void repairPlaceholderTracks().then((n) => {
        if (n > 0) {
          void useLibraryStore.getState().refresh();
          void usePlaylistStore.getState().refresh();
          window.dispatchEvent(new Event(LIBRARY_CHANGED_EVENT));
        }
      });
    const t = setTimeout(run, 25_000);
    const off = onPlaceholders(() => setTimeout(run, 1500));
    // Haftalık bakım: buluta yedek (yerel yedekler uygulama klasörüyle birlikte
    // silinebiliyor) ve yanlış yeniden bağlanmış parçaların denetimi.
    const maint = setTimeout(() => {
      // Haftalık Keşif: hafta değiştiyse yeni liste (ağ ister, sessiz).
      void ensureDiscoverWeek()
        .then((list) => {
          if (list.length > 0) window.dispatchEvent(new Event(LIBRARY_CHANGED_EVENT));
        })
        .catch(() => {});
      void maybeWeeklyCloudBackup();
      // Eskiden inenlerin kapağı da tamamlansın, silinenlerinki gitsin.
      // Liste okunamadıysa boş liste "hepsini sil" sayılmasın.
      const { ready, downloads } = useLibraryStore.getState();
      if (ready) void cacheCovers(downloads, true);
      void auditRelinks().then((n) => {
        if (n > 0) void useLibraryStore.getState().refresh();
      });
    }, 60_000);
    return () => {
      clearTimeout(t);
      clearTimeout(maint);
      off();
    };
  }, []);

  useEffect(
    () =>
      onRemoteApplied((tables) => {
        const has = (...names: string[]) => names.some((n) => tables.has(n));
        if (has("tracks")) void useLibraryStore.getState().refresh();
        if (has("playlists", "playlist_tracks")) {
          void usePlaylistStore.getState().refresh();
          void loadPlaylistStyles(); // başka cihazda atanan liste tarzı
        }
        // senkronlanan ayarlar (tema/dil/avatar…)
        if (has("settings")) void useSettingsStore.getState().load();
        if (has("device_queue")) void offerRemoteQueue();
      }),
    []
  );

  // Vurgu rengini uygula (Görünüm ayarı).
  //
  // AÇIK TEMADA KOYULAŞTIR: kullanıcının seçtiği kehribar (#e0a33c) beyaz
  // zeminde ~1.9:1 kontrast veriyor — okunmuyor. Inline style stylesheet'i
  // ezdiği için :root[data-theme="light"] içindeki --color-accent'e güvenilemez;
  // rengi burada koyulaştırıp yazıyoruz. Seçilen renk kimliğini korur (ton aynı),
  // yalnız parlaklık düşer.
  // DİKKAT: isLight'ı DOM'dan (data-theme) okuma — bu efekt aşağıdaki tema
  // efektinden ÖNCE çalışır, ilk render'da öznitelik daha yazılmamış olur
  // (açık temada vurgu koyulaşmadan kalırdı). Doğrudan ayardan hesapla.
  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    const apply = () => {
      const isLight = theme === "light" || (theme === "system" && mq.matches);
      document.documentElement.style.setProperty(
        "--color-accent",
        isLight ? darken(accentColor, 0.62) : accentColor
      );
    };
    apply();
    // Sistem açık/koyu geçince de: yoksa vurgu eski temanın tonunda kalıyordu.
    if (theme !== "system") return;
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [accentColor, theme]);

  // Tema: koyu / açık / sistem. `data-theme` özniteliği index.css'teki
  // :root[data-theme="light"] token override'ını tetikler.
  // "system" seçiliyse OS tercihi CANLI izlenir (kullanıcı gece moduna
  // geçince uygulama da geçsin — yeniden başlatma gerekmesin).
  useEffect(() => {
    const root = document.documentElement;
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    const apply = () => {
      const effective = theme === "system" ? (mq.matches ? "light" : "dark") : theme;
      root.setAttribute("data-theme", effective);
    };
    apply();
    if (theme !== "system") return;
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [theme]);

  // Klavye kısayolları (input/textarea dışında).
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      // Komut paleti (Cmd/Ctrl+K) — input içindeyken bile çalışır.
      if ((e.metaKey || e.ctrlKey) && (e.key === "k" || e.key === "K")) {
        e.preventDefault();
        const a = useAppStore.getState();
        a.setCommand(!a.commandOpen);
        return;
      }
      // Yan paneli daralt/genişlet (Cmd/Ctrl+B).
      if ((e.metaKey || e.ctrlKey) && (e.key === "b" || e.key === "B")) {
        e.preventDefault();
        useAppStore.getState().toggleSidebar();
        return;
      }
      const t = e.target as HTMLElement | null;
      if (
        t &&
        (t.tagName === "INPUT" ||
          t.tagName === "TEXTAREA" ||
          t.isContentEditable)
      )
        return;
      // ⚠️ Değiştirici tuşlu kombinasyonlar BİZİM değil: Cmd+M (küçült) aynı
      // zamanda sesi kapatıyor, Cmd+Q (çık) sırayı açıyor, Ctrl+Space (giriş
      // kaynağı) çalmayı değiştiriyordu. Shift serbest (Shift+P, Shift+ok).
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      // Boşluk basılı tutulunca tekrar olayı oynat/duraklatı titretmesin.
      if (e.repeat && e.code === "Space") return;
      const p = usePlayerStore.getState();
      switch (e.code) {
        case "Space":
          e.preventDefault();
          p.toggle();
          break;
        case "ArrowRight":
          if (e.shiftKey) p.next();
          else p.seek(Math.min(p.durationMs, p.positionMs + 5000));
          break;
        case "ArrowLeft":
          if (e.shiftKey) p.prev();
          else p.seek(Math.max(0, p.positionMs - 5000));
          break;
        case "ArrowUp":
          e.preventDefault();
          p.setVolume(p.volume + 0.05); // üst sınırı store bilir
          break;
        case "ArrowDown":
          e.preventDefault();
          p.setVolume(Math.max(0, p.volume - 0.05));
          break;
        case "KeyM":
          p.toggleMute();
          break;
        case "KeyL":
          useAppStore.getState().toggleLyrics();
          break;
        case "KeyQ":
          useAppStore.getState().toggleQueue();
          break;
        case "KeyP":
          // Mini oynatıcı (küçük, hep üstte pencere).
          if (e.shiftKey) void toggleMiniPlayer();
          break;
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div className="app-shell relative isolate flex h-screen w-screen flex-col overflow-hidden bg-bg text-text">
      {!idle && <LookBackdrop look={look} />}
      {/* SÜRÜKLEME ŞERİDİ — başlık çubuğu gizli, pencere yalnız buradan taşınır.
          macOS: trafik ışıkları sol tarafta yüzer → sol 5rem boşluk (aşağıdaki
          paddingLeft) ışıklara tıklama buraya düşmesin diye. Windows: solda boşluk
          yok, SAĞDA kendi min/maks/kapat butonlarımız (WindowControls). */}
      <div
        data-tauri-drag-region
        className="app-top flex h-7 w-full shrink-0 items-stretch justify-end bg-bg"
        style={{ paddingLeft: isWindows ? 0 : "5rem" }}
      >
        <WindowControls />
      </div>
      {/* AMBİYANS = ANA İÇERİĞİ UNMOUNT ET (liste/sidebar/playbar).
          ⚠️ ÖLÇÜLDÜ: bu RAM'i DÜŞÜRMEZ — WebKit heap high-water mark tutar,
          DOM serbest bıraksan da RSS'i OS'a geri vermez (debug'da 122MB sabit).
          FAYDASI CPU/PİL: ambiyanstayken playback-tick (250ms) tüm UI'yı değil
          yalnız küçük Screensaver'ı yeniden render eder → arka planda oyun
          oynarken (kullanıcının senaryosu) render yükü ciddi düşer.
          Çalma Rust thread'inde sürdüğü için playbar sökülse de ses durmaz;
          durum zustand'da olduğundan geri gelince kayıp olmaz. */}
      {!idle && (
        <>
          <div className="app-body flex min-h-0 flex-1">
            <Sidebar />
            <main className="app-main relative min-w-0 flex-1 overflow-hidden bg-bg">
              <div
                aria-hidden
                className="ambient-glow pointer-events-none absolute inset-x-0 top-0 h-80"
              />
              {/* view (ve aktif liste) değişince yumuşak fade-in */}
              <div
                key={`${view}:${activePlaylistId ?? ""}`}
                className="relative h-full animate-fade-in"
              >
                <Suspense fallback={null}>
                  <CurrentView />
                </Suspense>
              </div>
              {lyricsOpen && <LyricsPanel />}
              {queueOpen && <QueuePanel />}
            </main>
          </div>
          <NowPlayingBar />
        </>
      )}
      {update && <UpdateDialog info={update} onLater={() => setUpdate(null)} />}
      {storyYear !== null && (
        <Suspense fallback={null}>
          <WrappedStory year={storyYear} onClose={() => setStoryYear(null)} />
        </Suspense>
      )}
      {commandOpen && <CommandPalette />}
      {idle && <Screensaver />}
      <Onboarding />
      <Toasts />
      <Splash />
    </div>
  );
}
