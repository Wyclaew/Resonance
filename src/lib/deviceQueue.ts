import type { QueueItem } from "../types";
import { getDb, isTauri } from "./db";
import { getDeviceId } from "./device";
import { notifyLocalChange } from "./sync/engine";

// ═══════════════════════════════════════════════════════════════════════════
// CİHAZLAR ARASI KUYRUK — "Windows'ta bıraktığım Keşfet seti Mac'te açılsın"
//
// ⚠️ ESKİ DAVRANIŞ VE NEDEN YETMEDİ: kuyruk `settings.resumeState` içinde
// tutuluyordu ve `settings` BİLEREK hiç senkronlanmıyordu. `now_playing` ise
// yalnız TEK parçayı taşıyordu. Sonuç: kullanıcı Windows'ta Keşfet dinleyip
// Mac'i açınca kuyruk gelmiyor, uygulama sıfırdan yeni bir keşif kuruyordu
// (kullanıcının bildirdiği davranış).
//
// Bu tablo TÜM kuyruğu taşır: mod (keşif/normal), parçalar, index, pozisyon,
// filtreler ve tohum sanatçılar. Cihaz başına tek satır → çakışma yok
// (now_playing ile aynı desen).
//
// ⚠️ Kuyruk JSON'u onlarca KB olabiliyor: yalnız kuyruk ya da sıradaki yer
// DEĞİŞİNCE yazılır. Akan konum burada tutulmaz; okurken `now_playing`den alınır
// (o satır küçük ve zaten 15 saniyede bir tazeleniyor).
// ═══════════════════════════════════════════════════════════════════════════

export interface RemoteQueue {
  deviceId: string;
  deviceName: string;
  mode: "discovery" | "normal";
  playlistId: string | null;
  queue: QueueItem[];
  queueIndex: number;
  positionMs: number;
  filters: string[];
  seeds: string[];
  updatedAt: number;
}

function deviceName(): string {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  if (/Windows/i.test(ua)) return "Windows";
  if (/Android/i.test(ua)) return "Android";
  if (/iPhone|iPad/i.test(ua)) return "iOS";
  if (/Mac/i.test(ua)) return "Mac";
  return "Device";
}

let lastWritten = "";

export async function publishDeviceQueue(
  mode: "discovery" | "normal",
  queue: QueueItem[],
  queueIndex: number,
  positionMs: number,
  playlistId: string | null,
  filters: string[],
  seeds: string[]
): Promise<void> {
  if (!isTauri() || queue.length === 0) return;
  const now = Date.now();
  const queueJson = JSON.stringify(queue);
  const state = JSON.stringify([mode, playlistId, queueIndex, filters, seeds]) + queueJson;
  if (state === lastWritten) return;
  lastWritten = state; // await'ten ÖNCE: art arda çağrılar aynı satırı iki kez yazmasın
  try {
    const db = await getDb();
    await db.execute(
      `INSERT INTO device_queue
         (device_id, device_name, mode, playlist_id, queue_json, queue_index,
          position_ms, filters_json, seeds_json, updated_at, deleted)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 0)
       ON CONFLICT(device_id) DO UPDATE SET
         device_name = excluded.device_name, mode = excluded.mode,
         playlist_id = excluded.playlist_id, queue_json = excluded.queue_json,
         queue_index = excluded.queue_index, position_ms = excluded.position_ms,
         filters_json = excluded.filters_json, seeds_json = excluded.seeds_json,
         updated_at = excluded.updated_at, deleted = 0`,
      [
        getDeviceId(),
        deviceName(),
        mode,
        playlistId,
        queueJson,
        queueIndex,
        Math.floor(positionMs),
        JSON.stringify(filters),
        JSON.stringify(seeds),
        now,
      ]
    );
    notifyLocalChange();
  } catch (e) {
    lastWritten = ""; // sonraki çağrı yeniden denesin
    console.error("[resonance] cihaz kuyruğu yazılamadı:", e);
  }
}

/**
 * BAŞKA bir cihazın en son kuyruğu (bu cihazınki hariç).
 * Bulutta tablo yoksa / senkron kapalıysa sessizce null döner.
 */
export async function latestRemoteQueue(): Promise<RemoteQueue | null> {
  return (await listRemoteQueues())[0] ?? null;
}

const OFFER_KEY = "resonance.lastOfferedRemoteQueue";
/** Diğer cihaz bu kadar susup yeniden başladıysa yeni bir dinleme sayılır. */
const OFFER_GAP_MS = 30 * 60_000;

/**
 * "Diğer cihazın kuyruğu getirilsin mi?" sorulsun mu? Dinleme başına BİR kez:
 * diğer cihaz çaldıkça satırı tazelenir ve eskiden her tazelemede yeniden
 * soruluyordu. Görülen zaman her çağrıda ilerler.
 */
export function shouldOfferQueue(remote: RemoteQueue): boolean {
  try {
    const seen = JSON.parse(localStorage.getItem(OFFER_KEY) ?? "{}");
    const known = typeof seen === "object" && seen ? (seen as Record<string, number>) : {};
    const last = Number(known[remote.deviceId] ?? 0);
    localStorage.setItem(
      OFFER_KEY,
      JSON.stringify({ ...known, [remote.deviceId]: remote.updatedAt })
    );
    return remote.updatedAt - last > OFFER_GAP_MS;
  } catch {
    return true; // depo okunamazsa yine de sor
  }
}

/**
 * TÜM diğer cihazların kuyrukları (en yeniden eskiye).
 *
 * ⭐ Neden ayrı: `latestRemoteQueue` otomatik devralma için "en yeni"yi seçer.
 * Ama kullanıcı hangi cihazdan devam edeceğini KENDİ seçmek isteyebilir
 * ("Mac'teki keşfeti getir") — üç cihaz varken otomatik seçim yeterli değil.
 */
export async function listRemoteQueues(): Promise<RemoteQueue[]> {
  if (!isTauri()) return [];
  try {
    const db = await getDb();
    const rows = await db.select<
      {
        device_id: string;
        device_name: string | null;
        mode: string | null;
        playlist_id: string | null;
        queue_json: string;
        queue_index: number;
        position_ms: number;
        filters_json: string | null;
        seeds_json: string | null;
        updated_at: number;
        np_track: string | null;
        np_position: number | null;
      }[]
    >(
      `SELECT q.device_id, q.device_name, q.mode, q.playlist_id, q.queue_json,
              q.queue_index, q.position_ms, q.filters_json, q.seeds_json,
              MAX(q.updated_at, COALESCE(n.updated_at, 0)) AS updated_at,
              n.track_id AS np_track, n.position_ms AS np_position
         FROM device_queue q
         LEFT JOIN now_playing n ON n.device_id = q.device_id AND n.deleted = 0
              AND n.updated_at >= q.updated_at
        WHERE q.deleted = 0 AND q.device_id <> $1 AND q.queue_json <> ''
        ORDER BY 10 DESC`,
      [getDeviceId()]
    );
    const out: RemoteQueue[] = [];
    const seenNames = new Set<string>();
    const ownName = deviceName();
    for (const r of rows) {
      // ⛔ Aynı makine birden çok kimlikle görünebiliyor (webview verisi
      // sıfırlanınca yeni cihaz kimliği üretiliyordu — bkz. durableStorage.ts).
      // Kullanıcı üç cihazı varken listede üç ayrı "Mac" gördü. Cihaz adı
      // başına yalnız EN YENİ satır; bu cihazla aynı adı taşıyanlar bu
      // makinenin eski kimlikleridir → gösterilmez.
      const name = r.device_name || "Device";
      if (name === ownName && ownName !== "Device") continue;
      if (seenNames.has(name)) continue;
      try {
        const queue = JSON.parse(r.queue_json) as QueueItem[];
        if (!Array.isArray(queue) || queue.length === 0) continue;
        seenNames.add(name);
        const queueIndex = Math.min(Math.max(0, r.queue_index), queue.length - 1);
        const live = r.np_track === queue[queueIndex].id ? r.np_position : null;
        out.push({
          deviceId: r.device_id,
          deviceName: r.device_name || "Device",
          mode: r.mode === "discovery" ? "discovery" : "normal",
          playlistId: r.playlist_id,
          queue,
          queueIndex,
          positionMs: live ?? r.position_ms,
          filters: r.filters_json ? (JSON.parse(r.filters_json) as string[]) : [],
          seeds: r.seeds_json ? (JSON.parse(r.seeds_json) as string[]) : [],
          updatedAt: r.updated_at,
        });
      } catch {
        /* bozuk satırı atla */
      }
    }
    return out;
  } catch (e) {
    console.warn("[resonance] cihaz kuyrukları okunamadı:", e);
    return [];
  }
}

/** Bu cihazda en son ne zaman çalındı (hangisi daha yeni karşılaştırması). */
export async function localQueueUpdatedAt(): Promise<number> {
  if (!isTauri()) return 0;
  try {
    const db = await getDb();
    const rows = await db.select<{ updated_at: number }[]>(
      `SELECT MAX(q.updated_at, COALESCE(n.updated_at, 0)) AS updated_at
         FROM device_queue q LEFT JOIN now_playing n ON n.device_id = q.device_id
        WHERE q.device_id = $1`,
      [getDeviceId()]
    );
    return rows[0]?.updated_at ?? 0;
  } catch {
    return 0;
  }
}
