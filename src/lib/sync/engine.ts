import type { RealtimeChannel } from "@supabase/supabase-js";
import { getDb, isTauri } from "../db";
import { getSupabase, getUserId } from "./client";
import { isSyncConfigured, syncUrl } from "./config";
import { loadSettings, setSetting } from "../settings";
import { bumpTasteEpoch } from "../tasteParams";

// ═══════════════════════════════════════════════════════════════════════════
// Resonance senkron motoru — local-first, delta sync, last-write-wins.
//
// TEMEL FİKİR: her cihaz kendi SQLite'ını kaynak olarak kullanır (çevrimdışı
// tam çalışır). Motor yalnızca DEĞİŞENLERİ taşır:
//   • push : yerelde `updated_at > last_pushed` olan satırlar → buluta upsert
//   • pull : bulutta `synced_at > last_pulled` olan satırlar → yerele LWW merge
//
// ⭐ İKİ FARKLI ZAMAN DAMGASI — bu ayrım kritik, karıştırma:
//   • `updated_at` (epoch ms, CİHAZ saati) → yalnız ÇAKIŞMA ÇÖZÜMÜ (LWW).
//   • `synced_at`  (timestamptz, SUNUCU saati) → yalnız TESLİMAT penceresi.
//   Neden: iki cihazın saati birbirini tutmaz. Teslimat penceresi cihaz
//   saatine bağlansaydı, saati geri kalan cihaz diğerinin satırlarını
//   "zaten görmüşüm" sanıp SONSUZA DEK ATLARDI. Sunucu saati tek ve ortaktır.
//
// ⭐ SİLME = TOMBSTONE. Hard delete diğer cihaza "böyle bir satır hiç yoktu"
//   gibi görünür ve satır geri gelir. Bu yüzden `deleted = 1` yazılır ve tüm
//   okumalar `deleted = 0` filtreler (bkz. playlists.ts).
//
// SENKRONLANMAYANLAR (bilerek):
//   • `cache` → indirilen ses dosyaları cihaza özel (yolu ve varlığı farklı).
//   • `settings` → içinde `resumeState` (Keşfet kuyruğu), cihaz kimliği, ses
//     seviyesi gibi CİHAZA ÖZEL şeyler var; senkronlamak zarar verir.
// ═══════════════════════════════════════════════════════════════════════════

type TableSpec = {
  name: string;
  /** Yerel ON CONFLICT hedefi (SQLite). */
  conflict: string;
  /** Buluttaki benzersizlik hedefi (user_id dahil). */
  cloudConflict: string;
  /** Senkronlanan sütunlar (yerel = bulut isimleri birebir aynı). */
  cols: string[];
  /**
   * Yalnız belirli satırları taşı (settings için ŞART: tablonun tamamı değil,
   * beyaz listedeki anahtarlar senkronlanır). Push'ta SQL koşulu, pull'da aynı
   * kararı veren JS süzgeci — İKİSİ DE olmalı, yoksa bulutta duran cihaza özel
   * bir satır geri sızar.
   */
  pushWhere?: string;
  pullKeep?: (row: Record<string, unknown>) => boolean;
  /**
   * Sonradan eklenen sütunlar. Bu sürüme geçen cihazda satır zaten var ama
   * sütun boştur; bulutta dolu olabilir. LWW böyle bir satırı güncellemez
   * (damga aynı) ve cihaz satırı ilk değiştirdiğinde BOŞ değeri buluta yazıp
   * dolu olanı silerdi (ör. telefonda ad değiştirmek liste tarzını silerdi).
   * Bu yüzden tablonun ilk push'undan ÖNCE bir kez buluttan doldurulur.
   */
  fillOnce?: string[];
  /**
   * Sunucu şeması henüz yenilenmemişse YOK SAYILABİLEN sütunlar/tablo: senkronun
   * kalanı durmaz, sütun sunucuya gelince eksik değerler yeniden gönderilir
   * (bkz. resendFilledColumns). Yeni eklenen her sütun burada başlar.
   */
  optionalCols?: string[];
  optionalTable?: boolean;
};

// ⭐ SENKRONLANAN AYARLAR (v1.8.0) — beyaz liste, kara liste DEĞİL.
// Yeni bir ayar eklendiğinde varsayılan davranış "senkronlanmaz" olmalı:
// cihaza özel bir ayarı yanlışlıkla senkronlamak (ör. ses seviyesi, cihaz
// kimliği) sessiz ve can sıkıcı hatalar üretir.
export const SYNCED_SETTING_KEYS = new Set([
  "appearance.look",
  "appearance.theme",
  "appearance.language",
  "appearance.accent",
  "appearance.screensaverSeconds",
  "rec.enabled",
  "rec.source.youtube",
  "rec.source.library",
  "rec.everyN",
  "karma.halfLifeDays",
  "storage.audioQuality",
  "storage.cacheLimitGb",
  "storage.autoDownloadTop",
  "playback.prefetch",
  "playback.normalizeVolume",
  "playback.crossfadeSeconds",
  "playback.queueEndBehavior",
  "playback.sleepFadeSeconds",
  // Haftalık Keşif listesi (JSON, ~6 KB): tüm cihazlarda AYNI hafta listesi
  // görünsün diye senkronlanır.
  "discover.week",
  "discover.filterMix",
  // Profil fotoğrafı hesaba aittir: 256×256 JPEG data URL (~30-55 KB, en kötü
  // ~80 KB). Bulutta `value` text olduğu için boyut sınırına takılmaz.
  "profile.avatarDataUrl",
]);
// ⛔ BİLEREK DIŞARIDA: playback.resumeState (cihazın kendi kuyruğu —
// device_queue tablosu taşır), playback.savedVolume / rememberVolume,
// yt.cookiesBrowser (tarayıcı cihaza göre değişir),
// spotify.clientId/Secret (gizli anahtar buluta düz metin gitmesin),
// app.onboardingDone (yeni cihazda rehber görünsün), mini.geometry (mini
// oynatıcının konumu — ekran düzeni cihaza göre değişir).
/** Liste başına ayarlar: anahtarın sonunda liste kimliği durur. */
export const PLAY_MODE_PREFIX = "playlist.playMode.";
/** Anahtarı veriyle uzayan ayarlar (`playlist.prior/block.`, `rec.snooze.`: recBlocks.ts). */
const SYNCED_PREFIXES = [PLAY_MODE_PREFIX, "playlist.prior.", "playlist.block.", "rec.snooze."];
export function isSyncedSetting(key: string): boolean {
  return SYNCED_SETTING_KEYS.has(key) || SYNCED_PREFIXES.some((p) => key.startsWith(p));
}
const SETTINGS_WHERE = `(key IN (${[...SYNCED_SETTING_KEYS]
  .map((k) => `'${k}'`)
  .join(", ")})${SYNCED_PREFIXES.map((p) => ` OR key LIKE '${p}%'`).join("")})`;

// ⚠️ SIRA ÖNEMLİ — yabancı anahtar bağımlılığı:
// playlist_tracks → playlists(id) ve tracks(id). Ebeveynler önce gelmeli,
// yoksa pull sırasında FK ihlali olur (SQLite'ta FK açık: sqlx varsayılanı).
const TABLES: TableSpec[] = [
  {
    name: "tracks",
    conflict: "id",
    cloudConflict: "user_id,id",
    cols: [
      "id", "source", "source_id", "title", "artist", "album",
      "duration_ms", "thumbnail", "added_at", "updated_at",
    ],
  },
  {
    name: "playlists",
    conflict: "id",
    cloudConflict: "user_id,id",
    cols: [
      "id", "name", "description", "source", "source_url",
      "created_at", "folder", "style_json", "updated_at", "deleted",
    ],
    fillOnce: ["folder", "style_json"],
  },
  {
    name: "playlist_tracks",
    conflict: "playlist_id, track_id",
    cloudConflict: "user_id,playlist_id,track_id",
    cols: [
      "playlist_id", "track_id", "position", "added_at", "vote",
      "updated_at", "deleted",
    ],
  },
  {
    name: "votes",
    conflict: "uid",
    cloudConflict: "user_id,uid",
    cols: [
      "uid", "track_id", "playlist_id", "value", "created_at",
      "hour", "dow", "device_id", "updated_at", "deleted",
    ],
  },
  {
    name: "play_history",
    conflict: "uid",
    cloudConflict: "user_id,uid",
    cols: [
      "uid", "track_id", "played_at", "ms_played", "hour", "dow",
      "device_id", "context", "playlist_id", "is_rec", "seed_artist", "updated_at",
    ],
    fillOnce: ["context", "playlist_id", "is_rec", "seed_artist"],
    optionalCols: ["is_rec", "seed_artist"],
  },
  {
    // Cihazlar arası "kaldığın yerden devam": her cihaz KENDİ satırını yazar
    // (anahtar device_id) → çakışma yok.
    name: "now_playing",
    conflict: "device_id",
    cloudConflict: "user_id,device_id",
    cols: [
      "device_id", "device_name", "track_id", "source_id", "title", "artist",
      "thumbnail", "duration_ms", "position_ms", "playing", "updated_at",
      "deleted",
    ],
  },
  {
    // "Bu sanatçıyı önerme" — anahtar sanatçı ADI (cihazdan bağımsız) →
    // iki cihaz aynı sanatçıyı engellese tek satırda birleşir.
    name: "blocked_artists",
    conflict: "artist",
    cloudConflict: "user_id,artist",
    cols: ["artist", "created_at", "updated_at", "deleted", "device_id"],
  },
  {
    // "Daha çok / daha az öner" — kullanıcının ELLE kararı. Türetilmiş veri
    // değil, bu yüzden senkronlanır (blocked_artists ile aynı gerekçe).
    name: "artist_prefs",
    conflict: "artist",
    cloudConflict: "user_id,artist",
    cols: ["artist", "weight", "created_at", "updated_at", "deleted", "device_id"],
  },
  {
    // Seçmeli ayar senkronu — yalnız beyaz listedeki anahtarlar.
    name: "settings",
    conflict: "key",
    cloudConflict: "user_id,key",
    cols: ["key", "value", "updated_at", "deleted", "device_id"],
    pushWhere: SETTINGS_WHERE,
    pullKeep: (r) => isSyncedSetting(String(r.key ?? "")),
  },
  {
    // Cihazlar arası KUYRUK (Keşfet partisi dahil). Cihaz başına satır.
    name: "device_queue",
    conflict: "device_id",
    cloudConflict: "user_id,device_id",
    cols: [
      "device_id", "device_name", "mode", "playlist_id", "queue_json",
      "queue_index", "position_ms", "filters_json", "seeds_json",
      "updated_at", "deleted",
    ],
  },
  {
    name: "recommendation_history",
    conflict: "uid",
    cloudConflict: "user_id,uid",
    cols: [
      "uid", "track_id", "recommended_at", "device_id", "playlist_id",
      "seed_artist", "updated_at",
    ],
    fillOnce: ["playlist_id", "seed_artist"],
    optionalCols: ["playlist_id", "seed_artist"],
  },
  {
    // Ses dosyasından ölçülen enerji: masaüstü ölçer, telefon buradan okur.
    name: "track_features",
    conflict: "track_id",
    cloudConflict: "user_id,track_id",
    cols: ["track_id", "rms", "bright", "low_flux", "pulse", "version", "updated_at"],
    optionalTable: true,
  },
];

// Bulutta NULL gelirse 0'a çekilecek sayısal NOT NULL sütunlar (şema uyumu).
const NUM_DEFAULT_0 = new Set([
  "updated_at", "deleted", "position", "vote", "duration_ms", "ms_played",
  "value", "hour", "dow", "added_at", "created_at", "played_at",
  "recommended_at", "position_ms", "playing", "queue_index",
]);

// Varsayılanı 0 OLMAYAN sayısal sütunlar. `artist_prefs.weight` yerelde
// NOT NULL DEFAULT 1: NULL yazılsaydı satır hiç uygulanamaz, pull su terazisi
// o satırda takılır ve her turda aynı hatayı tekrarlardı.
const NUM_DEFAULT_1 = new Set(["weight"]);

const PAGE = 500; // pull sayfa boyutu

// ⭐ 24 SAATTE BİR TAM TUR ("derin onarım"). Geriye pay yeni kaymayı önler ama
// GEÇMİŞTE kaçmış satırları geri getirmez. Tablolar küçük (birkaç yüz satır),
// günde bir kez baştan çekmek ucuz ve iki cihazı kendiliğinden eşitler.
const DEEP_PULL_EVERY_MS = 24 * 3600 * 1000;
const DEEP_PULL_KEY = "sync.lastDeepPull";
const PAGING_FIX_KEY = "sync.pagingFix193";
let deepSyncPending = false;
/** `repairSync` bir turu zorla derin yapar (damga okunmadan). */
let forceDeep = false;
const CHUNK = 400; // push yığın boyutu
const EPOCH0 = "1970-01-01T00:00:00Z";

// ── Durum & dinleyiciler ───────────────────────────────────────────────────

export type SyncStatus = "idle" | "syncing" | "error" | "off";

export type SyncState = {
  status: SyncStatus;
  lastSyncAt: number | null;
  lastError: string | null;
  pushed: number;
  pulled: number;
};

let state: SyncState = {
  status: "off",
  lastSyncAt: null,
  lastError: null,
  pushed: 0,
  pulled: 0,
};

type Listener = (s: SyncState) => void;
const listeners = new Set<Listener>();

export function subscribeSync(fn: Listener): () => void {
  listeners.add(fn);
  fn(state);
  return () => listeners.delete(fn);
}

function setState(patch: Partial<SyncState>) {
  state = { ...state, ...patch };
  for (const fn of listeners) fn(state);
}

export function getSyncState(): SyncState {
  return state;
}

// ── Su terazisi (watermark) defteri ────────────────────────────────────────

async function readWatermarks(table: string) {
  const db = await getDb();
  const rows = await db.select<{ last_pulled: string; last_pushed: number }[]>(
    `SELECT last_pulled, last_pushed FROM sync_state WHERE table_name = $1`,
    [table]
  );
  return {
    lastPulled: rows[0]?.last_pulled || "",
    lastPushed: rows[0]?.last_pushed ?? 0,
  };
}

async function writeWatermark(
  table: string,
  patch: { lastPulled?: string; lastPushed?: number }
) {
  const db = await getDb();
  const cur = await readWatermarks(table);
  await db.execute(
    `INSERT INTO sync_state (table_name, last_pulled, last_pushed)
     VALUES ($1, $2, $3)
     ON CONFLICT(table_name) DO UPDATE SET
       last_pulled = excluded.last_pulled, last_pushed = excluded.last_pushed`,
    [
      table,
      patch.lastPulled ?? cur.lastPulled,
      patch.lastPushed ?? cur.lastPushed,
    ]
  );
}

/**
 * En son ne zaman senkron oldu (epoch ms)? Hiç olmadıysa 0.
 *
 * ⚠️ NEDEN: oturum jetonu süresi dolduğunda ya da uygulama çevrimdışı
 * açıldığında senkron SESSİZCE duruyor. Kullanıcı hâlâ senkronlandığını
 * sanıyor ve "diğer cihazdaki değişiklikler neden gelmiyor" diyor. Bu değere
 * bakıp uzun süredir tur atılmadıysa uyarabiliyoruz — auth iç durumuna
 * güvenmek yerine GÖZLENEBİLİR sonucu ölçüyoruz.
 */
export async function lastSyncAt(): Promise<number> {
  if (!isTauri()) return 0;
  try {
    const db = await getDb();
    const rows = await db.select<{ m: number | null }[]>(
      `SELECT MAX(last_pushed) AS m FROM sync_state`
    );
    return rows[0]?.m ?? 0;
  } catch {
    return 0;
  }
}

// ⭐ SU TERAZİSİNİN SAHİBİ. Teraziler "bu buluttan şuraya kadar aldım" der;
// başka hesaba ya da başka Supabase projesine geçince ANLAMSIZDIR: eski
// teraziyle devam edilirse yeni buluttaki eski satırlar hiç gelmez, yereldekiler
// hiç gitmez. Sahip değişince ilk senkron yönü yeniden sorulur.
const OWNER_KEY = "sync.owner";
const ownerId = (userId: string): string => `${syncUrl()}|${userId}`;

/** Bu cihaz BU hesapla daha önce senkron oldu mu? (ilk-senkron sihirbazı için) */
export async function hasSyncedBefore(): Promise<boolean> {
  if (!isTauri()) return false;
  const userId = await getUserId();
  if (!userId) return hasWatermarks();
  const owner = (await loadSettings())[OWNER_KEY];
  if (owner) return owner === ownerId(userId);
  if (!(await hasWatermarks())) return false;
  // Sahip kaydı olmayan eski kurulum: teraziler şu anki hesaba aittir.
  await setSetting(OWNER_KEY, ownerId(userId));
  return true;
}

/** İlk senkron başlarken: terazileri sıfırla ve bu hesaba bağla. */
async function claimWatermarks(): Promise<void> {
  const userId = await getUserId();
  if (!userId) throw new Error("oturum yok");
  for (const spec of TABLES) {
    await writeWatermark(spec.name, { lastPulled: "", lastPushed: 0 });
  }
  await setSetting(OWNER_KEY, ownerId(userId));
}

async function hasWatermarks(): Promise<boolean> {
  const db = await getDb();
  const rows = await db.select<{ c: number }[]>(
    `SELECT COUNT(*) AS c FROM sync_state
     WHERE last_pulled <> '' OR last_pushed > 0`
  );
  return (rows[0]?.c ?? 0) > 0;
}

// ── Yerele yazma (LWW merge) ───────────────────────────────────────────────

// `WHERE excluded.updated_at > tablo.updated_at` → LAST-WRITE-WINS.
// Eski bir satır geç ulaşsa bile yeniyi EZEMEZ.
//
// Bulut satırında HİÇ OLMAYAN sütun (sunucu şeması eski) yereldekini
// silmesin: yalnız gelen sütunlar güncellenir.
function upsertSql(spec: TableSpec, row: Record<string, unknown>): string {
  const ph = spec.cols.map((_, i) => `$${i + 1}`).join(", ");
  const conflictCols = spec.conflict.split(",").map((s) => s.trim());
  const sets = spec.cols
    .filter((c) => !conflictCols.includes(c) && row[c] !== undefined)
    .map((c) => `${c} = excluded.${c}`)
    .join(", ");
  return `INSERT INTO ${spec.name} (${spec.cols.join(", ")}) VALUES (${ph})
          ON CONFLICT(${spec.conflict}) DO UPDATE SET ${sets}
          WHERE excluded.updated_at > ${spec.name}.updated_at`;
}

// Bulutta NULL gelirse boş metne çekilecek NOT NULL metin sütunları. NULL
// yazılsaydı satır uygulanamaz ve (v1.9.3 öncesi) pull o sayfada takılırdı.
const STR_DEFAULT_EMPTY = new Set(["title", "artist", "queue_json", "file_path"]);

/** Bulut satırını yerele uygular; gerçekten bir şey değiştiyse true. */
async function applyRow(spec: TableSpec, row: Record<string, unknown>): Promise<boolean> {
  const db = await getDb();
  const res = await db.execute(upsertSql(spec, row), valuesFor(spec, row));
  return (res?.rowsAffected ?? 1) > 0;
}

/**
 * ⭐ SİLME, DÜZENLEMEYE YENİLMEZ (liste üyeliği). Satırın tamamı tek damga
 * taşıdığı için, şarkı bir cihazda silindikten SONRA başka bir cihazda yalnız
 * sırası değişse bile son-yazan-kazanır satırı canlı hâliyle geri getiriyordu.
 * Ayrım `added_at`te: gerçek yeniden ekleme onu silmenin ilerisine taşır,
 * düzenleme taşımaz. Kazanan silme yeni damga alır ki bulut da kabul etsin.
 * @returns satır burada çözüldü mü (true → normal birleştirme yapılmaz)
 */
async function keepRemoval(row: Record<string, unknown>): Promise<boolean> {
  const db = await getDb();
  const at = Number(row.updated_at ?? 0);
  const stamp = Math.max(Date.now(), at + 1);
  const key = [row.playlist_id, row.track_id];
  const res = row.deleted
    ? await db.execute(
        `UPDATE playlist_tracks SET deleted = 1, updated_at = MAX($1, updated_at + 1)
          WHERE playlist_id = $2 AND track_id = $3 AND deleted = 0
            AND updated_at > $4 AND added_at <= $4`,
        [stamp, ...key, at]
      )
    : await db.execute(
        `UPDATE playlist_tracks SET updated_at = $1
          WHERE playlist_id = $2 AND track_id = $3 AND deleted = 1
            AND updated_at < $4 AND updated_at >= $5`,
        [stamp, ...key, at, Number(row.added_at ?? 0)]
      );
  if ((res?.rowsAffected ?? 0) === 0) return false;
  notifyLocalChange(); // silme buluta yeniden yazılsın
  return true;
}

function valuesFor(spec: TableSpec, row: Record<string, unknown>): unknown[] {
  return spec.cols.map((c) => {
    const v = row[c];
    if (v === undefined || v === null) {
      if (NUM_DEFAULT_0.has(c)) return 0;
      if (NUM_DEFAULT_1.has(c)) return 1;
      if (STR_DEFAULT_EMPTY.has(c)) return "";
      // tracks.source / source_id kimlikten türetilebilir ("youtube:ID").
      if (spec.name === "tracks" && (c === "source" || c === "source_id")) {
        const id = String(row.id ?? "");
        const i = id.indexOf(":");
        if (i > 0) return c === "source" ? id.slice(0, i) : id.slice(i + 1);
      }
      return null;
    }
    return v;
  });
}

/**
 * Liste üyeliklerinin işaret ettiği parçalar yerelde yoksa buluttan getirir;
 * bulutta da yoksa YER TUTUCU açar (başlık boş, `updated_at = 0` → gerçek satır
 * gelince ezilir). Yer tutucunun adı `onPlaceholders` dinleyicisiyle doldurulur
 * (masaüstünde YouTube'dan). Böylece üyelik yabancı anahtar hatasıyla KAYBOLMAZ.
 *
 * Mobilde aynı iş bir DB tetikleyicisiyle de yapılıyor; `INSERT OR IGNORE`
 * olduğu için ikisi çakışmaz.
 */
async function ensureParentTracks(rows: Record<string, unknown>[], userId: string): Promise<void> {
  const sb = getSupabase();
  if (!sb) return;
  const db = await getDb();
  const ids = [...new Set(rows.map((r) => String(r.track_id ?? "")).filter(Boolean))];
  if (ids.length === 0) return;
  const missing: string[] = [];
  for (let i = 0; i < ids.length; i += 200) {
    const part = ids.slice(i, i + 200);
    const ph = part.map((_, j) => `$${j + 1}`).join(", ");
    const have = await db.select<{ id: string }[]>(
      `SELECT id FROM tracks WHERE id IN (${ph})`,
      part
    );
    const set = new Set(have.map((h) => h.id));
    for (const id of part) if (!set.has(id)) missing.push(id);
  }
  if (missing.length === 0) return;

  const spec = TABLES.find((t) => t.name === "tracks")!;
  const found = new Set<string>();
  for (let i = 0; i < missing.length; i += 100) {
    const { data, error } = await sb
      .from("tracks")
      .select("*")
      .eq("user_id", userId)
      .in("id", missing.slice(i, i + 100));
    if (error) break;
    for (const row of (data ?? []) as Record<string, unknown>[]) {
      try {
        await applyRow(spec, row);
        found.add(String(row.id));
      } catch (e) {
        console.error(`[sync] eksik parça uygulanamadı (${String(row.id)}):`, e);
      }
    }
  }
  const placeholders = missing.filter((id) => !found.has(id));
  for (const id of placeholders) {
    const i = id.indexOf(":");
    if (i <= 0) continue;
    await db
      .execute(
        `INSERT OR IGNORE INTO tracks
           (id, source, source_id, title, artist, duration_ms, added_at, updated_at)
         VALUES ($1, $2, $3, '', '', 0, $4, 0)`,
        [id, id.slice(0, i), id.slice(i + 1), Date.now()]
      )
      .catch(() => {});
  }
  console.warn(
    `[sync] ${missing.length} üyeliğin parçası yerelde yoktu: ${found.size} buluttan geldi, ` +
      `${placeholders.length} yer tutucu açıldı`
  );
  if (placeholders.length > 0) for (const fn of placeholderListeners) fn();
}

const placeholderListeners = new Set<() => void>();
/** Pull yer tutucu parça açınca çağrılır (adlarını doldurmak için). */
export function onPlaceholders(fn: () => void): () => void {
  placeholderListeners.add(fn);
  return () => placeholderListeners.delete(fn);
}

// ── Pull ───────────────────────────────────────────────────────────────────

async function pullTable(spec: TableSpec, userId: string): Promise<number> {
  const sb = getSupabase();
  if (!sb) return 0;

  const { lastPulled } = await readWatermarks(spec.name);
  // ⭐⭐ SU TERAZİSİNE GERİYE PAY (v1.9.2) — CİHAZLAR ARASI SATIR KAYBININ KÖKÜ.
  //
  // `synced_at` sunucuda TRIGGER ile yazılır ve Postgres'te `now()` işlem
  // BAŞLANGIÇ zamanıdır. İki cihaz aynı anda yazarken: A işlemi T1'de başlar,
  // B işlemi T2'de (T2 > T1) başlar ama B ÖNCE commit eder. Tam bu aralıkta
  // pull yapan cihaz yalnız B'yi görür ve su terazisini T2'ye taşır; A commit
  // ettiğinde damgası T1 (< T2) olduğu için `gt(synced_at, T2)` filtresine
  // ARTIK HİÇ TAKILMAZ → o satır o cihaza SONSUZA DEK gelmez.
  // Kullanıcının gördüğü tablo: "Favorite Songs Mac'te 240, Windows'ta 241".
  //
  // Çözüm: pencereyi biraz geriden başlat. Upsert'ler idempotent (LWW), aynı
  // satırı tekrar almak zararsız — sadece birkaç satırlık fazladan iş.
  const OVERLAP_MS = 2 * 60 * 1000;
  const base = lastPulled || EPOCH0;
  let since = base;
  if (deepSyncPending) {
    // 24 saatte bir TAM tur: eski kaçmış satırlar da onarılsın.
    since = EPOCH0;
  } else if (lastPulled) {
    const t = Date.parse(lastPulled);
    if (Number.isFinite(t)) since = new Date(t - OVERLAP_MS).toISOString();
  }
  let applied = 0;

  // ⭐⭐ SAYFALAMA: `synced_at > imleç` YETMİYORDU (v1.9.3) — TEMİZ KURULUMDA
  // YÜZLERCE SATIR KAYBI. Push 400'lük yığınlarla yazar ve bir yığındaki TÜM
  // satırlar AYNI `synced_at`'i taşır (trigger `now()` = işlem başlangıcı).
  // 500'lük sayfa "yığın 1 (400) + yığın 2'nin 100'ü" olunca imleç yığın 2'nin
  // zamanına geçiyor, `gt` yığın 2'nin kalan 300 satırını ATLIYORDU. Kullanıcı
  // Mac'i sıfırdan kurunca yüzlerce parça gelmedi, onlara bağlı liste
  // üyelikleri yabancı anahtar hatasıyla düştü: Favorite Songs 241 → 163.
  // Artık `gte` + aynı zamandaki satırlar için ofset; sıra birincil anahtarla
  // kesinleştirilir (ofset ancak sıra belirliyse güvenli).
  const conflictCols = spec.conflict.split(",").map((c) => c.trim());
  let cursor = since;
  let skipAtCursor = 0; // imleçle AYNI zamandaki satırlardan kaçı işlendi
  let firstPage = true;
  // Kalıcı damga YALNIZ hatasız ilerlenen noktaya kadar yazılır; hata olursa
  // sonraki tur o noktadan yeniden dener. Sayfalama ise hatada DURMAZ —
  // eskiden ilk hatada döngü kırılıyor ve sonraki sayfalar hiç gelmiyordu.
  let blocked = false;
  const failed: Record<string, unknown>[] = [];

  for (;;) {
    let q = sb
      .from(spec.name)
      .select("*")
      .eq("user_id", userId)
      // İlk sayfada `gt`: damgadaki satırlar zaten uygulanmıştı.
      [firstPage ? "gt" : "gte"]("synced_at", cursor)
      .order("synced_at", { ascending: true });
    for (const c of conflictCols) q = q.order(c, { ascending: true });
    const offset = firstPage ? 0 : skipAtCursor;
    const { data, error } = await q.range(offset, offset + PAGE - 1);
    if (error) throw new Error(`${spec.name} pull: ${error.message}`);
    const rows = (data ?? []) as Record<string, unknown>[];
    if (rows.length === 0) break;

    // Üyeliklerin parçaları eksikse önce onları getir (yoksa FK hatası).
    if (spec.name === "playlist_tracks") await ensureParentTracks(rows, userId);

    for (const row of rows) {
      try {
        // Beyaz liste dışı satırı yerele YAZMA (bulutta eski bir sürümden
        // kalmış olabilir); damga yine ilerlesin, yoksa takılırdı.
        if (!(spec.pullKeep && !spec.pullKeep(row))) {
          if (spec.name === "playlist_tracks" && (await keepRemoval(row))) applied++;
          else if (await applyRow(spec, row)) applied++;
        }
      } catch (e) {
        // Satırın KİMLİĞİNİ de yaz: kimliksiz hata ayıklanamıyor (mobilde
        // 54 satır bu yüzden sessizce düşerken sebebi bulunamadı).
        const key = conflictCols
          .map((c) => `${c}=${String(row[c] ?? "?")}`)
          .join(" ");
        console.error(`[sync] ${spec.name} satırı uygulanamadı (${key}):`, e);
        failed.push(row);
        if (!blocked) {
          blocked = true;
          // Bu satırın ÖNCESİ güvenli; bir sonraki tur buradan başlasın.
          if (cursor !== since) await writeWatermark(spec.name, { lastPulled: cursor });
        }
      }
    }

    // İmleci ilerlet: son satırın zamanı + o zamandaki satır sayısı.
    const lastTs = String(rows[rows.length - 1].synced_at);
    const atLast = rows.filter((r) => String(r.synced_at) === lastTs).length;
    skipAtCursor = !firstPage && lastTs === cursor ? skipAtCursor + atLast : atLast;
    cursor = lastTs;
    firstPage = false;
    if (rows.length < PAGE) break;
  }
  // ⚠️ Damga ancak TÜM sayfalar bitince yazılır: aynı zamanlı bir grubun
  // ortasında yazılsaydı sonraki tur `gt` ile grubun kalanını atlardı. (Yarıda
  // kesilen tur baştan tekrarlanır — upsert'ler idempotent.)
  if (!blocked && cursor !== since) {
    await writeWatermark(spec.name, { lastPulled: cursor });
  }

  // İkinci şans: başarısız satırları bir kez daha dene (aynı turda ebeveyni
  // sonradan gelmiş olabilir).
  if (failed.length > 0) {
    let still = 0;
    for (const row of failed) {
      try {
        if (await applyRow(spec, row)) applied++;
      } catch {
        still++;
      }
    }
    if (still === 0) {
      await writeWatermark(spec.name, { lastPulled: cursor });
      console.warn(`[sync] ${spec.name}: ${failed.length} satır ikinci denemede uygulandı`);
    } else {
      console.error(`[sync] ${spec.name}: ${still} satır uygulanamadı, sonraki turda yeniden denenecek`);
    }
  }

  return applied;
}

// ── Yeni sütunların bir kerelik doldurulması ───────────────────────────────

/** Yalnız yerelde BOŞ olan hücreleri doldurur; satır damgasına dokunmaz. */
async function fillNewColumns(spec: TableSpec, userId: string): Promise<void> {
  const sb = getSupabase();
  if (!sb || !spec.fillOnce) return;
  const doneKey = (c: string) => `sync.filled.${spec.name}.${c}`;
  const settings = await loadSettings();
  const pending = spec.fillOnce.filter((c) => settings[doneKey(c)] !== "1");
  if (pending.length === 0) return;
  const db = await getDb();
  const keys = spec.conflict.split(",").map((c) => c.trim());
  const where = keys.map((k, i) => `${k} = $${i + 2}`).join(" AND ");
  for (const col of pending) {
    let filled = 0;
    let missing = false;
    for (let from = 0; ; from += PAGE) {
      let q = sb
        .from(spec.name)
        .select([...keys, col].join(", "))
        .eq("user_id", userId)
        .not(col, "is", null);
      for (const k of keys) q = q.order(k, { ascending: true });
      const { data, error } = await q.range(from, from + PAGE - 1);
      if (error) {
        // Sunucu şeması henüz eski: doldurulacak bir şey de yok, sonra bakılır.
        if (isMissingColumn(error)) {
          missing = true;
          break;
        }
        throw new Error(`${spec.name} ${col}: ${error.message}`);
      }
      const rows = (data ?? []) as unknown as Record<string, unknown>[];
      for (const r of rows) {
        const res = await db.execute(
          `UPDATE ${spec.name} SET ${col} = $1 WHERE ${where} AND ${col} IS NULL`,
          [r[col], ...keys.map((k) => r[k])]
        );
        filled += res?.rowsAffected ?? 0;
      }
      if (rows.length < PAGE) break;
    }
    if (missing) continue;
    await setSetting(doneKey(col), "1");
    if (filled > 0) console.info(`[sync] ${spec.name}.${col}: ${filled} satır buluttan dolduruldu`);
  }
}

function isMissingTable(message: string): boolean {
  return /could not find the table/i.test(message) || /PGRST205/.test(message);
}

function isMissingColumn(error: { code?: string; message?: string }): boolean {
  return (
    error.code === "PGRST204" ||
    error.code === "42703" ||
    /could not find the '.*' column|column .* does not exist/i.test(error.message ?? "")
  );
}

/** Sunucuda bulunmadığı görülen isteğe bağlı sütunlar (tablo → sütunlar). */
const absentCols = new Map<string, Set<string>>();
const absentKey = (table: string, col: string) => `sync.absent.${table}.${col}`;

function pushCols(spec: TableSpec): string[] {
  const absent = absentCols.get(spec.name);
  return absent ? spec.cols.filter((c) => !absent.has(c)) : spec.cols;
}

/** Hatadaki sütun isteğe bağlıysa "yok" diye işaretler; değilse false. */
async function dropAbsentColumn(
  spec: TableSpec,
  error: { code?: string; message?: string }
): Promise<boolean> {
  if (!isMissingColumn(error)) return false;
  const col = pushCols(spec).find(
    (c) =>
      spec.optionalCols?.includes(c) &&
      new RegExp(`['".]${c}\\b`).test(error.message ?? "")
  );
  if (!col) return false;
  absentCols.set(spec.name, (absentCols.get(spec.name) ?? new Set()).add(col));
  await setSetting(absentKey(spec.name, col), "1");
  console.warn(`[sync] ${spec.name}.${col} sunucuda yok; şema yenilenene kadar gönderilmiyor`);
  return true;
}

/**
 * Daha önce "sunucuda yok" denen sütun artık varsa, onsuz gönderilmiş satırlar
 * yeni damgayla yeniden gönderilir (aynı damgalı satırı sunucu yok sayıyor).
 */
async function resendFilledColumns(spec: TableSpec): Promise<void> {
  const sb = getSupabase();
  if (!sb || !spec.optionalCols) return;
  if (deepSyncPending) absentCols.delete(spec.name); // günde bir yeniden bak
  const settings = await loadSettings();
  for (const col of spec.optionalCols) {
    if (settings[absentKey(spec.name, col)] !== "1") continue;
    if (absentCols.get(spec.name)?.has(col)) continue;
    const { error } = await sb.from(spec.name).select(col).not(col, "is", null).limit(1);
    if (error) {
      if (!(await dropAbsentColumn(spec, error))) throw new Error(`${spec.name} ${col}: ${error.message}`);
      continue;
    }
    const db = await getDb();
    await db.execute(`UPDATE ${spec.name} SET updated_at = $1 WHERE ${col} IS NOT NULL`, [Date.now()]);
    await setSetting(absentKey(spec.name, col), "0");
  }
}

// ── Kendi yazdığımız satırların yankısı ────────────────────────────────────

// Buluta yazılan her satır Realtime'dan BİZE de döner. Eskiden bu yankı 11
// tablonun tümünü çektiriyordu: çalarken yaklaşık 15 saniyede bir tam pull.
const ECHO_TTL_MS = 2 * 60 * 1000;
const sentRows = new Map<string, number>();
const echoKey = (spec: TableSpec, row: Record<string, unknown>): string =>
  [
    spec.name,
    ...spec.conflict.split(",").map((c) => String(row[c.trim()])),
    String(Number(row.updated_at ?? 0)),
  ].join("\u0001");

function rememberSent(spec: TableSpec, rows: Record<string, unknown>[]): void {
  const now = Date.now();
  for (const [k, at] of sentRows) if (now - at > ECHO_TTL_MS) sentRows.delete(k);
  for (const r of rows) sentRows.set(echoKey(spec, r), now);
}

// ── Push ───────────────────────────────────────────────────────────────────

async function pushTable(spec: TableSpec, userId: string): Promise<number> {
  const sb = getSupabase();
  if (!sb) return 0;
  await fillNewColumns(spec, userId); // push'tan ÖNCE (bkz. TableSpec.fillOnce)
  await resendFilledColumns(spec);
  const db = await getDb();
  const { lastPushed } = await readWatermarks(spec.name);
  // v1.9.3 öncesi oy yazımı `updated_at` vermiyordu (0) → hiç gönderilmemiş
  // oylar. "Şimdi" damgasıyla işaretle ki bu turda buluta çıksınlar. Yalnız
  // olay tablolarında güvenli: `tracks`'te 0 bilerek YER TUTUCU demek.
  if (spec.name === "votes") {
    await db.execute(`UPDATE votes SET updated_at = $1 WHERE updated_at = 0`, [Date.now()]);
  }
  // ⭐⭐ PUSH TARAFINDA DA GERİYE PAY (v1.9.2) — kaybolan satırın ASIL yeri.
  //
  // Su terazisi, gönderilen satırların EN BÜYÜK `updated_at`'ine taşınıyor.
  // Ama `updated_at` cihaz saatinden gelir ve TOPLU yazımlarda (liste içe
  // aktarma, çoklu ekleme) çok sayıda satır AYNI milisaniyeyi taşır. Seçim
  // yapıldıktan sonra aynı damgayla yazılan bir satır `> lastPushed`
  // koşuluna bir daha TAKILMAZ → o satır buluta HİÇ çıkmaz.
  // Kullanıcının tablosu: "Windows'ta 241, Mac'te 240" — eksik satır Mac'e
  // gelmiyordu çünkü buluta hiç ulaşmamıştı.
  //
  // Çözüm: pencereyi 60 sn geriden başlat (upsert idempotent, LWW zaten
  // eskiyi ezmiyor) + derin turda HER ŞEYİ yeniden gönder.
  const PUSH_OVERLAP_MS = 60 * 1000;
  const from = deepSyncPending
    ? 0
    : Math.max(0, Math.min(lastPushed, Date.now()) - PUSH_OVERLAP_MS);

  const rows = await db.select<Record<string, unknown>[]>(
    `SELECT ${pushCols(spec).join(", ")} FROM ${spec.name}
     WHERE updated_at > $1${spec.pushWhere ? ` AND ${spec.pushWhere}` : ""}
     ORDER BY updated_at ASC`,
    [from]
  );
  if (rows.length === 0) return 0;

  // Eski sürümün geleceğe taşıdığı damga da burada düzelir.
  let maxUpdated = Math.min(lastPushed, Date.now());
  for (let i = 0; i < rows.length; i += CHUNK) {
    let chunk: Record<string, unknown>[] = rows
      .slice(i, i + CHUNK)
      .map((r) => ({ ...r, user_id: userId }));
    // Yankı cevaptan önce de gelebilir → göndermeden önce not edilir.
    rememberSent(spec, chunk);
    for (;;) {
      const send = new Set([...pushCols(spec), "user_id"]);
      chunk = chunk.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => send.has(k))));
      const { error } = await sb
        .from(spec.name)
        .upsert(chunk, { onConflict: spec.cloudConflict });
      if (!error) break;
      if (!(await dropAbsentColumn(spec, error))) {
        throw new Error(`${spec.name} push: ${error.message}`);
      }
    }
    // ⛔ Damga ŞİMDİ'yi aşamaz: saati ileri bir cihazdan gelen satır damgayı
    // geleceğe taşırsa bu cihazın yeni yazımları o ana kadar hiç gönderilmezdi.
    const now = Date.now();
    for (const r of chunk) {
      const u = Math.min(now, Number(r.updated_at ?? 0));
      if (u > maxUpdated) maxUpdated = u;
    }
    // Yığın başına yaz: yarıda kesilirse baştan başlamayalım.
    await writeWatermark(spec.name, { lastPushed: maxUpdated });
  }
  return rows.length;
}

// ── Tam bir senkron turu ───────────────────────────────────────────────────

export type SyncMode = "full" | "push" | "pull";
type SyncRequest = { mode: SyncMode; tables: Set<string> | null };

let running = false;
/** Tur sürerken gelen istekler: TEK bir ek turda birleşir. */
let queued: SyncRequest | null = null;

function mergeRequests(a: SyncRequest | null, b: SyncRequest): SyncRequest {
  if (!a) return b;
  return {
    mode: a.mode === b.mode ? a.mode : "full",
    // Birinin kapsamı "hepsi" ise birleşim de hepsidir.
    tables: a.tables && b.tables ? new Set([...a.tables, ...b.tables]) : null,
  };
}

/**
 * @param mode "full" (varsayılan) | "push" | "pull"
 *
 * ⭐ NEDEN AYRIM VAR (v1.8.0): her yerel değişiklik (her çalınan şarkı bile
 * play_history yazar) TAM tur tetikliyordu. Push tarafı ucuz — değişmemiş
 * tablo hiç ağ isteği yapmaz — ama PULL her tablo için mutlaka bir istek
 * atar: şarkı başına 10+ gereksiz istek. Kullanıcı "sürekli senkronlayıp
 * duruyor" diye bildirdi. Artık yerel değişiklik yalnız PUSH eder; pull
 * realtime bildirimi, periyodik tur ve pencere odağıyla gelir.
 */
export function syncNow(mode: SyncMode = "full"): Promise<void> {
  return runSync({ mode, tables: null });
}

async function runSync(req: SyncRequest): Promise<void> {
  if (!isTauri() || !isSyncConfigured()) return;
  if (running) {
    queued = mergeRequests(queued, req);
    return;
  }
  running = true; // await'ten ÖNCE: iki tur aynı anda başlamasın
  const { mode, tables } = req;
  let userId: string | null = null;
  try {
    userId = await getUserId();
    // ⛔ İlk senkronun YÖNÜ seçilmeden hiçbir şey gönderilmez/çekilmez: yerel
    // bir değişiklik kullanıcı "buluttan al" diyecekken yereli buluta yazardı.
    if (userId && !(await hasSyncedBefore())) userId = null;
  } catch (e) {
    console.error("[sync] oturum okunamadı:", e);
  }
  if (!userId) {
    running = false;
    queued = null;
    setState({ status: "off" });
    return;
  }
  const uid = userId;
  setState({ status: "syncing", lastError: null });

  try {
    let pushed = 0;
    let pulled = 0;
    const changed = new Set<string>();
    const errors: string[] = [];

    // ⭐ TABLO BAŞINA HATA YALITIMI. Eskiden döngü doğrudan `await` ediyordu:
    // TEK bir tablonun hatası (ör. bulutta o tablo yok) tüm turu iptal
    // ediyordu — sonraki push'lar VE BÜTÜN PULL'LAR hiç çalışmıyordu.
    // Gerçekte yaşandı: `now_playing` bulutta olmayınca senkron komple durdu.
    // Artık bir tablo patlasa da diğerleri taşınır; hata toplanıp bildirilir.
    const guard = async (spec: TableSpec, dir: string, fn: () => Promise<number>) => {
      try {
        return await fn();
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        // Sunucu şeması eski: bu tablo beklesin, terazisi ilerlemez → tablo
        // gelince her şey kendiliğinden gönderilir.
        if (spec.optionalTable && isMissingTable(msg)) return 0;
        console.error(`[sync] ${spec.name} ${dir} başarısız:`, e);
        errors.push(msg);
        return 0;
      }
    };

    // ÖNCE PUSH: yereldeki değişiklik buluta çıkmadan pull edilirse, gelen
    // eski satır LWW'de kaybeder ama gereksiz iş olur. Push→pull daha temiz.
    // Derin onarım turu mu? (günde bir; push'u da kapsar → kaçmış satırlar
    // buluta çıkar, sonra diğer cihaz onları çeker.)
    deepSyncPending = false;
    if (mode === "full") {
      try {
        const settings = await loadSettings();
        const last = Number(settings[DEEP_PULL_KEY] ?? 0);
        deepSyncPending =
          forceDeep ||
          !Number.isFinite(last) ||
          Date.now() - last > DEEP_PULL_EVERY_MS ||
          // v1.9.3 sayfalama düzeltmesinden sonra BİR KEZ baştan çek: eski
          // sürümün atladığı satırlar ancak böyle gelir (damga zaten ileride).
          settings[PAGING_FIX_KEY] !== "1";
      } catch {
        deepSyncPending = false;
      }
      if (deepSyncPending) console.info("[resonance] senkron: derin onarım turu");
    }

    const doPush = async () => {
      for (const spec of TABLES) {
        pushed += await guard(spec, "push", () => pushTable(spec, uid));
      }
    };
    const doPull = async () => {
      for (const spec of TABLES) {
        if (tables && !tables.has(spec.name)) continue;
        const n = await guard(spec, "pull", () => pullTable(spec, uid));
        pulled += n;
        if (n > 0) changed.add(spec.name);
      }
    };

    // ⛔ DERİN TURDA ÖNCE ÇEK (v1.9.3). Bulutta son-yazan-kazanır koruması YOK
    // (upsert satırı koşulsuz ezer). Derin push TÜM yerel satırları gönderdiği
    // için, önce gönderilirse bu cihazın ESKİ kopyası diğer cihazdaki YENİ bir
    // değişikliği (silme, oy geri alma) buluta geri yazabilirdi. Önce çekince
    // yerel satırlar zaten LWW ile birleşmiş en yeni hâli taşır.
    // Normal turda sıra push → pull kalır: push yalnız son değişenleri gönderir.
    if (deepSyncPending && mode === "full") {
      await doPull();
      await doPush();
    } else {
      if (mode !== "pull") await doPush();
      if (mode !== "push") await doPull();
    }
    // Hatalı turu "tamamlandı" sayma: onarım (özellikle bir kerelik sayfalama
    // onarımı) ağ hatasında sessizce atlanmasın.
    if (mode !== "push" && deepSyncPending && errors.length === 0) {
      try {
        await setSetting(DEEP_PULL_KEY, String(Date.now()));
        await setSetting(PAGING_FIX_KEY, "1");
        console.info("[resonance] senkron: derin onarım turu tamamlandı");
      } catch {
        /* damga yazılamadıysa bir dahaki turda yine denenir */
      }
    }

    deepSyncPending = false;
    setState({
      status: errors.length > 0 ? "error" : "idle",
      lastSyncAt: Date.now(),
      pushed,
      pulled,
      lastError: errors.length > 0 ? describeSyncError(errors) : null,
    });
    if (changed.size > 0) notifyRemoteApplied(changed);
    if (errors.length > 0) scheduleRetry(errors);
    else retryAttempt = 0;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error("[sync] tur başarısız:", e);
    setState({ status: "error", lastError: msg });
    scheduleRetry([msg]);
  } finally {
    running = false;
    if (queued) {
      const next = queued;
      queued = null;
      void runSync(next);
    }
  }
}

// ⭐ HATADAN SONRA KENDİLİĞİNDEN YENİDEN DENE (v1.9.3): ağ hatasıyla biten tur
// eskiden bir sonraki odak/10 dk'lık tura kadar bekliyordu; bu arada verilen
// oy diğer cihaza geçmiyordu. 30 sn → 1 → 2 → 4 → en çok 5 dk. Şema hatası
// kendiliğinden düzelmez → yeniden denenmez.
let retryAttempt = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleRetry(errors: string[]): void {
  if (!started) return;
  if (errors.some(isMissingTable)) return;
  if (retryTimer) return;
  const delay = Math.min(5 * 60_000, 30_000 * 2 ** retryAttempt);
  retryAttempt++;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void syncNow("full");
  }, delay);
}

/**
 * Hata mesajlarını kullanıcının ANLAYACAĞI bir cümleye çevirir.
 *
 * En sık karşılaşılan: sunucu şeması eski (uygulama yeni bir tablo ekledi ama
 * Supabase'de o tablo yok) → PostgREST "Could not find the table … in the
 * schema cache" der. Kullanıcının yapması gereken tek şey
 * `docs/supabase-schema.sql`'i yeniden çalıştırmak; dosya idempotent.
 */
function describeSyncError(errors: string[]): string {
  const missing = errors.find(isMissingTable);
  if (missing) {
    const m = /public\.([a-z_]+)/i.exec(missing);
    return `${SCHEMA_OUTDATED}${m ? ` (${m[1]})` : ""}`;
  }
  // Birden çok farklı hata varsa ilkini göster, sayıyı ekle.
  return errors.length > 1 ? `${errors[0]} (+${errors.length - 1})` : errors[0];
}

// UI'da gösterilecek metin i18n'den gelmeli ama engine React dışı → t() kullan.
const SCHEMA_OUTDATED = "__SCHEMA_OUTDATED__";
export { SCHEMA_OUTDATED };

// ── Tetikleyiciler ─────────────────────────────────────────────────────────

let changeTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Yerelde veri değişti — senkronu debounce'lu tetikler.
 * Senkron kapalı/oturum yoksa hiçbir şey yapmaz (her yazma yolundan
 * güvenle çağrılabilir).
 */
export function notifyLocalChange(delayMs = LOCAL_PUSH_DELAY_MS): void {
  // Yerel veri değişti → zevk sinyali önbelleği eskidi (senkron kapalı da olsa).
  bumpTasteEpoch();
  if (!isSyncConfigured()) return;
  // Bekleyen daha erken bir gönderim varsa onu ERTELEME (hızlı istek kaybolmasın).
  if (changeTimer && changeAt <= Date.now() + delayMs) return;
  if (changeTimer) clearTimeout(changeTimer);
  changeAt = Date.now() + delayMs;
  // 3sn → 8sn ve TAM tur yerine yalnız PUSH: bir şarkı dinlemek bile
  // play_history yazdığı için eski hâli dakikada birkaç kez tam tur
  // çalıştırıyordu (her turda tablo başına bir pull isteği).
  changeTimer = setTimeout(() => {
    changeTimer = null;
    void syncNow("push");
  }, delayMs);
}
const LOCAL_PUSH_DELAY_MS = 8000;
let changeAt = 0;

// Uzaktan veri geldiğinde UI'ın kendini tazelemesi için (playlist listesi vb.).
// Değişen tabloları da alır: başka bir cihaz çalarken 15 saniyede bir gelen
// konum satırı bütün listeleri yeniden okutmasın.
type RemoteListener = (tables: ReadonlySet<string>) => void;
const remoteListeners = new Set<RemoteListener>();
export function onRemoteApplied(fn: RemoteListener): () => void {
  remoteListeners.add(fn);
  return () => remoteListeners.delete(fn);
}
function notifyRemoteApplied(tables: ReadonlySet<string>) {
  bumpTasteEpoch(); // başka cihazın oyu/dinlemesi geldi
  for (const fn of remoteListeners) fn(tables);
}

// Uzaktan değişiklik bildirimi geldi → yalnız PULL (bizim push'umuz zaten
// olan biteni buluta yazdı; tam tur atmak gereksiz ikinci tur demek).
let remotePullTimer: ReturnType<typeof setTimeout> | null = null;
let remoteTables: Set<string> | null = new Set();
/** @param table yalnız bu tablo değişti; verilmezse hepsi çekilir. */
function scheduleRemotePull(table?: string): void {
  if (!table) remoteTables = null;
  else if (remoteTables) {
    remoteTables.add(table);
    // Üyelik satırının ebeveynleri de gelsin (yabancı anahtar).
    if (table === "playlist_tracks") remoteTables.add("playlists").add("tracks");
  }
  if (remotePullTimer) clearTimeout(remotePullTimer);
  remotePullTimer = setTimeout(() => {
    remotePullTimer = null;
    const tables = remoteTables;
    remoteTables = new Set();
    void runSync({ mode: "pull", tables });
  }, 4000);
}

let channel: RealtimeChannel | null = null;
let periodic: ReturnType<typeof setInterval> | null = null;
let started = false;

/**
 * Oturum açıkken canlı senkronu başlatır (realtime + periyodik + odak).
 * Oturum tazelenince de çağrılır: çevrimdışıyken jetonu dolan istemci oturum
 * vermez; ağ dönünce senkron buradan başlar ya da kaldığı yerden sürer.
 */
export async function startSync(): Promise<void> {
  if (!isTauri() || !isSyncConfigured()) return;
  if (started) {
    if (state.status === "off") await syncNow();
    return;
  }
  started = true; // await'ten ÖNCE: oturum olayları art arda gelebiliyor
  let userId: string | null = null;
  try {
    userId = await getUserId();
    if (userId && !(await hasSyncedBefore())) userId = null; // önce yön seçilsin
  } catch (e) {
    console.error("[sync] başlatılamadı:", e);
  }
  if (!userId || !started) {
    started = false;
    return;
  }

  const sb = getSupabase();
  if (sb) {
    // CANLI: diğer cihaz yazdığı anda haber gelir → pull. Debounce, aynı anda
    // gelen çok sayıda satır için tek tur çalıştırır.
    channel = sb.channel("resonance-sync");
    for (const spec of TABLES) {
      // Sunucuda olmayabilecek tablo dinlenmez: tek geçersiz abonelik bütün
      // kanalı düşürür. Değişiklikleri periyodik tur getirir.
      if (spec.optionalTable) continue;
      channel = channel.on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: spec.name,
          filter: `user_id=eq.${userId}`,
        },
        (payload) => {
          const row = payload.new as Record<string, unknown> | undefined;
          if (row && sentRows.has(echoKey(spec, row))) return; // kendi yazımız
          scheduleRemotePull(spec.name);
        }
      );
    }
    // ⭐ KOPUP YENİDEN BAĞLANINCA ÇEK (v1.9.3): kanal koptuğu sürede gelen
    // bildirimler KAYBOLUR (realtime geçmişi yeniden oynatmaz). Eskiden bu
    // aradaki değişiklikler 10 dakikalık periyodik tura kadar bekliyordu —
    // üstelik pencere gizliyken (menü çubuğu kipi) odak olayı da gelmiyor.
    let hadError = false;
    channel.subscribe((status) => {
      if (status === "SUBSCRIBED") {
        if (hadError) {
          hadError = false;
          console.info("[resonance] senkron: canlı kanal yeniden bağlandı");
          scheduleRemotePull();
        }
      } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
        hadError = true;
      }
    });
  }

  // Yedek tam tur: realtime kopabilir (uyku, ağ değişimi).
  periodic = setInterval(() => void syncNow("full"), 10 * 60 * 1000);
  window.addEventListener("focus", onFocus);
  window.addEventListener("online", onOnline);
  // ⭐ UYKUDAN UYANMA: bilgisayar uyurken zamanlayıcılar durur; uyanınca ne
  // odak ne ağ olayı garanti. Duvar saati beklenenden çok ilerlediyse uyku
  // olmuştur → tam tur.
  lastBeat = Date.now();
  heartbeat = setInterval(() => {
    const nowMs = Date.now();
    if (nowMs - lastBeat > HEARTBEAT_MS * 3) {
      console.info("[resonance] senkron: uykudan uyanma algılandı");
      void syncNow("full");
    }
    lastBeat = nowMs;
  }, HEARTBEAT_MS);

  void syncNow();
}

const HEARTBEAT_MS = 30_000;
let heartbeat: ReturnType<typeof setInterval> | null = null;
let lastBeat = 0;

function onFocus() {
  void syncNow();
}

function onOnline() {
  // Ağ yeni geldiğinde DNS/TLS birkaç saniye tutmayabilir.
  setTimeout(() => void syncNow("full"), 2000);
}

export function stopSync(): void {
  started = false;
  if (channel) {
    void channel.unsubscribe();
    channel = null;
  }
  if (periodic) {
    clearInterval(periodic);
    periodic = null;
  }
  if (changeTimer) {
    clearTimeout(changeTimer);
    changeTimer = null;
  }
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  if (remotePullTimer) {
    clearTimeout(remotePullTimer);
    remotePullTimer = null;
  }
  remoteTables = new Set();
  sentRows.clear();
  retryAttempt = 0;
  if (heartbeat) {
    clearInterval(heartbeat);
    heartbeat = null;
  }
  window.removeEventListener("focus", onFocus);
  window.removeEventListener("online", onOnline);
  setState({ status: "off", pushed: 0, pulled: 0 });
}

// ── Senkron sağlığı (yerel ↔ bulut satır sayısı) ───────────────────────────
//
// ⭐ NEDEN (v1.9.5): kullanıcının Mac'i sıfırdan kurulunca buluttan eksik veri
// çekti (Favorite Songs 241 → 163) ve bunu FARK EDEN OLMADI; ancak biri
// veritabanına bakınca ortaya çıktı. Sayıları yan yana göstermek, bir daha
// sessiz kalmasını engeller.

export interface TableHealth {
  table: string;
  local: number;
  cloud: number | null; // null = sayılamadı (ağ/şema)
}

export async function syncHealth(): Promise<TableHealth[]> {
  const sb = getSupabase();
  const db = await getDb();
  const userId = await getUserId();
  const out: TableHealth[] = [];
  for (const spec of TABLES) {
    let local = 0;
    try {
      // `updated_at > 0`: yer tutucu parçalar (0) BİLEREK gönderilmez; sayılsalar
      // panel sahte "fark" gösterirdi.
      const rows = await db.select<{ n: number }[]>(
        `SELECT COUNT(*) AS n FROM ${spec.name}
          WHERE updated_at > 0${spec.pushWhere ? ` AND ${spec.pushWhere}` : ""}`
      );
      local = Number(rows[0]?.n ?? 0);
    } catch {
      /* tablo yoksa 0 */
    }
    let cloud: number | null = null;
    if (sb && userId) {
      try {
        // `head: true` → satırları indirmeden yalnız sayıyı getirir.
        const { count, error } = await sb
          .from(spec.name)
          .select("*", { count: "exact", head: true })
          .eq("user_id", userId);
        cloud = error ? null : count ?? null;
      } catch {
        cloud = null;
      }
    }
    out.push({ table: spec.name, local, cloud });
  }
  return out;
}

/**
 * "Onar": su terazilerine bakmadan İKİ YÖNDE sıfırdan tam tur.
 * Pull önce çalışır (bkz. derin tur notu) → eski kopya yeniyi ezmez.
 */
export async function repairSync(): Promise<void> {
  try {
    await setSetting(DEEP_PULL_KEY, "0");
    await setSetting(PAGING_FIX_KEY, "0");
  } catch {
    /* damga yazılamasa da tur zorlanır */
  }
  forceDeep = true;
  try {
    await syncNow("full");
  } finally {
    forceDeep = false;
  }
}

// ── İlk senkron modları ────────────────────────────────────────────────────

/**
 * "Bu cihaz kaynak": tüm yerel veriyi buluta yükler.
 * Su terazilerini sıfırlar → her satır yeniden push edilir.
 */
export async function firstSyncPushAll(): Promise<void> {
  await claimWatermarks();
  await syncNow();
}

/**
 * "Buluttan al": YEREL veriyi bulutun kopyasıyla değiştirir.
 *
 * ⚠️ YIKICI. Çağıranın ÖNCE `backup_db` ile yedek alması ZORUNLU.
 *
 * `tracks` BİLEREK SİLİNMEZ: `cache` tablosu tracks'e ON DELETE CASCADE ile
 * bağlı → tracks silinseydi İNDİRİLMİŞ DOSYA KAYITLARI da uçar, uygulama
 * diskteki sesleri "indirilmemiş" sanardı. tracks yalnızca metadata olduğu
 * ve anahtarı YouTube id'si olduğu için birleşmesi zararsız (kopya oluşmaz).
 */
export async function firstSyncPullReplace(): Promise<void> {
  const sb = getSupabase();
  const userId = await getUserId();
  if (!sb || !userId) throw new Error("oturum yok");
  // ⭐ ÖNCE İNDİR, SONRA SİL. Eskiden yerel tablolar silinip sonra çekiliyordu:
  // ağ tam o anda koparsa cihaz BOŞ kalıyordu. Artık bulutun kopyası eksiksiz
  // elde olmadan hiçbir şey silinmez; hata burada fırlar ve yerel aynen durur.
  const copies = new Map<string, Record<string, unknown>[]>();
  for (const spec of TABLES) {
    const rows = await downloadAll(spec, userId);
    if (rows) copies.set(spec.name, rows);
  }

  // Terazi silmeden ÖNCE sıfırlanır: uygulama yarıda kapanırsa bir sonraki
  // senkron baştan çeker ve işi tamamlar.
  await claimWatermarks();
  const db = await getDb();
  for (const table of REPLACED_TABLES) {
    if (copies.has(table)) await db.execute(`DELETE FROM ${table}`);
  }
  for (const spec of TABLES) {
    for (const row of copies.get(spec.name) ?? []) {
      if (spec.pullKeep && !spec.pullKeep(row)) continue;
      try {
        await applyRow(spec, row);
      } catch {
        // Ebeveyni eksik satır: aşağıdaki tam tur onu tamamlar (ensureParentTracks).
      }
    }
  }
  await syncNow();
  if (state.status === "error" && state.lastError) throw new Error(state.lastError);
}

const REPLACED_TABLES = [
  "playlist_tracks", "playlists", "votes", "play_history",
  "recommendation_history", "now_playing", "blocked_artists",
];

/** Tablonun buluttaki tamamı; sunucuda o tablo HİÇ yoksa null (yerele dokunma). */
async function downloadAll(
  spec: TableSpec,
  userId: string
): Promise<Record<string, unknown>[] | null> {
  const sb = getSupabase();
  if (!sb) throw new Error("oturum yok");
  const keys = spec.conflict.split(",").map((c) => c.trim());
  const out: Record<string, unknown>[] = [];
  for (let from = 0; ; from += PAGE) {
    let q = sb.from(spec.name).select("*").eq("user_id", userId);
    for (const k of keys) q = q.order(k, { ascending: true });
    const { data, error } = await q.range(from, from + PAGE - 1);
    if (error && isMissingTable(`${error.code ?? ""} ${error.message}`)) return null;
    if (error) throw new Error(`${spec.name}: ${error.message}`);
    const rows = (data ?? []) as Record<string, unknown>[];
    out.push(...rows);
    if (rows.length < PAGE) return out;
  }
}
