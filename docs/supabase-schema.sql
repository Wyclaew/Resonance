-- ═══════════════════════════════════════════════════════════════════════════
-- Resonance — Supabase (Postgres) senkron şeması
--
-- KURULUM: Supabase paneli → SQL Editor → bu dosyanın TAMAMINI yapıştır → Run.
-- Tekrar çalıştırmak güvenlidir (IF NOT EXISTS / DROP POLICY IF EXISTS).
--
-- TASARIM NOTLARI
--  • Her tabloda `user_id` var ve RLS ile kilitli: bir kullanıcı YALNIZCA
--    kendi satırlarını görebilir/yazabilir. anon key herkese açık olsa bile
--    başkasının verisine erişilemez.
--  • `synced_at` SUNUCU saatidir ve her yazımda trigger ile tazelenir.
--    İstemci "bu zamandan sonrasını ver" diye sorar. Cihaz saatleri
--    birbirini tutmadığı için teslimat penceresi ASLA cihaz saatine
--    bağlanamaz (bkz. src/lib/sync/engine.ts).
--  • `updated_at` CİHAZ saatidir ve yalnız çakışma çözümünde (last-write-wins)
--    kullanılır.
--  • ⚠️ BULUTTA YABANCI ANAHTAR (FK) YOK — bilerek. playlist_tracks satırı,
--    parçası henüz yüklenmemişken gelirse FK'lı şemada push komple patlardı.
--    Tutarlılık yerelde (SQLite) korunur; bulut yalnızca taşıyıcıdır.
--  • Silme = tombstone (`deleted = 1`), gerçek DELETE yok.
-- ═══════════════════════════════════════════════════════════════════════════

-- ── Tablolar ──────────────────────────────────────────────────────────────

create table if not exists public.tracks (
  user_id     uuid not null default auth.uid(),
  id          text not null,
  source      text not null default 'youtube',
  source_id   text not null default '',
  title       text not null default '',
  artist      text not null default '',
  album       text,
  duration_ms bigint not null default 0,
  thumbnail   text,
  added_at    bigint not null default 0,
  updated_at  bigint not null default 0,
  synced_at   timestamptz not null default now(),
  primary key (user_id, id)
);

create table if not exists public.playlists (
  user_id     uuid not null default auth.uid(),
  id          text not null,
  name        text not null default '',
  description text,
  source      text not null default 'local',
  source_url  text,
  created_at  bigint not null default 0,
  updated_at  bigint not null default 0,
  deleted     smallint not null default 0,
  synced_at   timestamptz not null default now(),
  primary key (user_id, id)
);

create table if not exists public.playlist_tracks (
  user_id     uuid not null default auth.uid(),
  playlist_id text not null,
  track_id    text not null,
  position    integer not null default 0,
  added_at    bigint not null default 0,
  vote        integer not null default 0,
  updated_at  bigint not null default 0,
  deleted     smallint not null default 0,
  synced_at   timestamptz not null default now(),
  primary key (user_id, playlist_id, track_id)
);

create table if not exists public.votes (
  user_id     uuid not null default auth.uid(),
  uid         text not null,
  track_id    text not null,
  playlist_id text,
  value       integer not null default 0,
  created_at  bigint not null default 0,
  hour        integer not null default 0,
  dow         integer not null default 0,
  device_id   text,
  updated_at  bigint not null default 0,
  deleted     smallint not null default 0,
  synced_at   timestamptz not null default now(),
  primary key (user_id, uid)
);

create table if not exists public.play_history (
  user_id    uuid not null default auth.uid(),
  uid        text not null,
  track_id   text not null,
  played_at  bigint not null default 0,
  ms_played  bigint not null default 0,
  hour       integer not null default 0,
  dow        integer not null default 0,
  device_id  text,
  updated_at bigint not null default 0,
  synced_at  timestamptz not null default now(),
  primary key (user_id, uid)
);

create table if not exists public.recommendation_history (
  user_id        uuid not null default auth.uid(),
  uid            text not null,
  track_id       text not null,
  recommended_at bigint not null default 0,
  device_id      text,
  updated_at     bigint not null default 0,
  synced_at      timestamptz not null default now(),
  primary key (user_id, uid)
);

-- Migration v13: ses dosyasından ölçülen enerji özellikleri (lib/tasteCore.ts).
-- Masaüstü ölçer, telefon buradan okur.
create table if not exists public.track_features (
  user_id    uuid not null default auth.uid(),
  track_id   text not null,
  rms        double precision not null,
  bright     double precision not null,
  low_flux   double precision not null,
  pulse      double precision not null,
  version    integer not null default 1,
  updated_at bigint not null default 0,
  synced_at  timestamptz not null default now(),
  primary key (user_id, track_id)
);

create table if not exists public.now_playing (
  user_id     uuid not null default auth.uid(),
  device_id   text not null,
  device_name text,
  track_id    text,
  source_id   text,
  title       text,
  artist      text,
  thumbnail   text,
  duration_ms bigint not null default 0,
  position_ms bigint not null default 0,
  playing     smallint not null default 0,
  updated_at  bigint not null default 0,
  deleted     smallint not null default 0,
  synced_at   timestamptz not null default now(),
  primary key (user_id, device_id)
);

create table if not exists public.blocked_artists (
  user_id    uuid not null default auth.uid(),
  artist     text not null,
  created_at bigint not null default 0,
  updated_at bigint not null default 0,
  deleted    smallint not null default 0,
  device_id  text,
  synced_at  timestamptz not null default now(),
  primary key (user_id, artist)
);

-- "Daha çok / daha az öner" — kullanıcının ELLE kararı (v1.8.0).
-- weight varsayılanı 1'dir (0 DEĞİL): 0 "hiç önerme" anlamına gelirdi.
create table if not exists public.artist_prefs (
  user_id    uuid not null default auth.uid(),
  artist     text not null,
  weight     double precision not null default 1,
  created_at bigint not null default 0,
  updated_at bigint not null default 0,
  deleted    smallint not null default 0,
  device_id  text,
  synced_at  timestamptz not null default now(),
  primary key (user_id, artist)
);

-- ⭐ SEÇMELİ AYAR SENKRONU (v1.8.0). Tablonun TAMAMI değil, istemcideki
-- beyaz listedeki anahtarlar taşınır (SYNCED_SETTING_KEYS, sync/engine.ts):
-- tema/dil/öneri ayarları ve avatar gelir; ses seviyesi, çerez tarayıcısı,
-- Spotify anahtarları ve cihazın kendi kuyruğu BİLEREK dışarıda kalır.
create table if not exists public.settings (
  user_id    uuid not null default auth.uid(),
  key        text not null,
  value      text,
  updated_at bigint not null default 0,
  deleted    smallint not null default 0,
  device_id  text,
  synced_at  timestamptz not null default now(),
  primary key (user_id, key)
);

-- ⭐ CİHAZLAR ARASI KUYRUK (v1.8.0). now_playing yalnız tek parçayı taşıyor;
-- bu tablo Keşfet partisinin tamamını (parçalar + index + filtreler + tohum
-- sanatçılar) taşır. Cihaz başına tek satır → çakışma yok.
create table if not exists public.device_queue (
  user_id      uuid not null default auth.uid(),
  device_id    text not null,
  device_name  text,
  mode         text,
  playlist_id  text,
  queue_json   text not null default '',
  queue_index  integer not null default 0,
  position_ms  bigint not null default 0,
  filters_json text,
  seeds_json   text,
  updated_at   bigint not null default 0,
  deleted      smallint not null default 0,
  synced_at    timestamptz not null default now(),
  primary key (user_id, device_id)
);

-- ── synced_at trigger'ı (sunucu saati) ────────────────────────────────────

create or replace function public.touch_synced_at()
returns trigger
language plpgsql
as $$
begin
  new.synced_at = now();
  return new;
end;
$$;

do $$
declare tbl text;
begin
  foreach tbl in array array[
    'tracks','playlists','playlist_tracks',
    'votes','play_history','recommendation_history','now_playing',
    'blocked_artists','artist_prefs','settings','device_queue','track_features'
  ] loop
    execute format('drop trigger if exists trg_touch_%1$s on public.%1$I', tbl);
    execute format(
      'create trigger trg_touch_%1$s before insert or update on public.%1$I
       for each row execute function public.touch_synced_at()', tbl);
  end loop;
end $$;

-- ── Son-yazan-kazanır koruması (v1.9.3) ───────────────────────────────────
-- ⛔ NEDEN: upsert satırı KOŞULSUZ eziyordu. Bir cihazın ESKİ kopyası (ör. günlük
-- derin push) diğer cihazda yapılmış YENİ bir değişikliği — silme, oy geri alma —
-- buluta geri yazabiliyordu. Artık gelen yazım mevcut satırdan yeni değilse
-- (updated_at küçük ya da EŞİT) o satır için güncelleme ATLANIR.
-- EŞİT de atlanır: aynı satırı yeniden göndermek synced_at'i tazeleyip tüm
-- cihazlara boşuna yeniden çektiriyordu.
-- Tetikleyici adı "trg_lww_" → "trg_touch_"tan ÖNCE çalışır (alfabetik);
-- NULL döndürünce synced_at dokunulmaz.
create or replace function public.keep_newer_row()
returns trigger
language plpgsql
as $$
begin
  if new.updated_at <= old.updated_at then
    return null;
  end if;
  return new;
end;
$$;

do $$
declare tbl text;
begin
  foreach tbl in array array[
    'tracks','playlists','playlist_tracks',
    'votes','play_history','recommendation_history','now_playing',
    'blocked_artists','artist_prefs','settings','device_queue','track_features'
  ] loop
    execute format('drop trigger if exists trg_lww_%1$s on public.%1$I', tbl);
    execute format(
      'create trigger trg_lww_%1$s before update on public.%1$I
       for each row execute function public.keep_newer_row()', tbl);
  end loop;
end $$;

-- ── Pull sorgusu indeksleri (user_id + synced_at) ─────────────────────────

create index if not exists idx_tracks_sync   on public.tracks(user_id, synced_at);
create index if not exists idx_pl_sync       on public.playlists(user_id, synced_at);
create index if not exists idx_pt_sync       on public.playlist_tracks(user_id, synced_at);
create index if not exists idx_votes_sync    on public.votes(user_id, synced_at);
create index if not exists idx_hist_sync     on public.play_history(user_id, synced_at);
create index if not exists idx_rechist_sync  on public.recommendation_history(user_id, synced_at);
create index if not exists idx_np_sync       on public.now_playing(user_id, synced_at);
create index if not exists idx_blocked_sync  on public.blocked_artists(user_id, synced_at);
create index if not exists idx_prefs_sync    on public.artist_prefs(user_id, synced_at);
create index if not exists idx_settings_sync on public.settings(user_id, synced_at);
create index if not exists idx_dq_sync       on public.device_queue(user_id, synced_at);
create index if not exists idx_features_sync on public.track_features(user_id, synced_at);

-- v1.9.6: çalma listesi klasörü (tek etiket sütunu; boş = kök).
alter table public.playlists add column if not exists folder text;

-- v1.9.7: dinlemenin bağlamı ('filter' = Keşfet filtresiyle dinlendi).
-- Filtreli dinlemeler genel zevk profiline tam ağırlıkla girmez.
alter table public.play_history add column if not exists context text;
alter table public.play_history add column if not exists playlist_id text;
alter table public.playlists add column if not exists style_json text;

-- Migration v13: dinlenen parça öneri miydi, öneri hangi listede/tohumla geldi.
alter table public.play_history add column if not exists is_rec smallint;
alter table public.play_history add column if not exists seed_artist text;
alter table public.recommendation_history add column if not exists playlist_id text;
alter table public.recommendation_history add column if not exists seed_artist text;

-- ── Uzaktan kumanda (v1.9.6) ──────────────────────────────────────────────
-- Telefon → bilgisayar komutları ("çal", "sonraki", "ses 0.4"). Ses hedef
-- cihazda çalmaya devam eder; burada YALNIZ komut taşınır. Hedef cihaz kendi
-- satırlarını Realtime ile dinler, uygular ve SİLER (kalıcı kuyruk değil:
-- kapalı uygulamaya gönderilen komut anlamsızdır, 60 sn'den eskisi atılır).
create table if not exists public.remote_commands (
  user_id       uuid not null references auth.users(id) on delete cascade,
  id            text not null,
  target_device text not null,
  action        text not null,
  value         double precision,
  payload       text,
  created_at    bigint not null default 0,
  primary key (user_id, id)
);
-- v1.9.8: devretme (handoff) komutu kuyruğu JSON olarak taşır.
alter table public.remote_commands add column if not exists payload text;
create index if not exists idx_remote_target
  on public.remote_commands(user_id, target_device, created_at);

alter table public.remote_commands enable row level security;
drop policy if exists r_select on public.remote_commands;
drop policy if exists r_insert on public.remote_commands;
drop policy if exists r_delete on public.remote_commands;
create policy r_select on public.remote_commands for select using (user_id = auth.uid());
create policy r_insert on public.remote_commands for insert with check (user_id = auth.uid());
create policy r_delete on public.remote_commands for delete using (user_id = auth.uid());

-- ── Buluta yedek (v1.9.5) ─────────────────────────────────────────────────
-- ⛔ NEDEN: yedekler yalnız uygulamanın kendi klasöründeydi; o klasör silinince
-- (2026-09-15, kullanıcının Mac'i) 12 yedeğin hepsi birden gitti. Yedek BAŞKA
-- BİR YERDE durmalı. Depolama kovası kurmak gerekmesin diye JSON metin olarak.
-- ⚠️ Bu tablo SENKRON TABLOSU DEĞİL: `synced_at`/LWW tetikleyicileri yok,
-- uygulama listesine (TABLES) eklenmez; yedekler birleştirilmez.
create table if not exists public.cloud_backups (
  user_id     uuid not null references auth.users(id) on delete cascade,
  id          text not null,
  created_at  bigint not null default 0,
  device_id   text,
  device_name text,
  bytes       bigint not null default 0,
  tracks      integer not null default 0,
  playlists   integer not null default 0,
  payload     text not null,
  primary key (user_id, id)
);
create index if not exists idx_backups_at on public.cloud_backups(user_id, created_at desc);

alter table public.cloud_backups enable row level security;
drop policy if exists b_select on public.cloud_backups;
drop policy if exists b_insert on public.cloud_backups;
drop policy if exists b_delete on public.cloud_backups;
create policy b_select on public.cloud_backups for select using (user_id = auth.uid());
create policy b_insert on public.cloud_backups for insert with check (user_id = auth.uid());
create policy b_delete on public.cloud_backups for delete using (user_id = auth.uid());

-- ── RLS: herkes yalnız KENDİ satırını görür/yazar ─────────────────────────

do $$
declare tbl text;
begin
  foreach tbl in array array[
    'tracks','playlists','playlist_tracks',
    'votes','play_history','recommendation_history','now_playing',
    'blocked_artists','artist_prefs','settings','device_queue','track_features'
  ] loop
    execute format('alter table public.%I enable row level security', tbl);

    execute format('drop policy if exists p_select on public.%I', tbl);
    execute format('drop policy if exists p_insert on public.%I', tbl);
    execute format('drop policy if exists p_update on public.%I', tbl);
    execute format('drop policy if exists p_delete on public.%I', tbl);

    execute format(
      'create policy p_select on public.%I for select
       using (user_id = auth.uid())', tbl);
    execute format(
      'create policy p_insert on public.%I for insert
       with check (user_id = auth.uid())', tbl);
    execute format(
      'create policy p_update on public.%I for update
       using (user_id = auth.uid()) with check (user_id = auth.uid())', tbl);
    execute format(
      'create policy p_delete on public.%I for delete
       using (user_id = auth.uid())', tbl);
  end loop;
end $$;

-- ── Realtime (canlı senkron) ──────────────────────────────────────────────
-- Bu olmadan diğer cihazın değişikliği ANINDA gelmez; yalnız periyodik
-- (5 dk) ve odaklanma tetikleriyle gelir.

do $$
declare tbl text;
begin
  foreach tbl in array array[
    'tracks','playlists','playlist_tracks',
    'votes','play_history','recommendation_history','now_playing',
    'blocked_artists','artist_prefs','settings','device_queue','track_features',
    'remote_commands'
  ] loop
    -- Zaten ekliyse hata verir; yoksay.
    begin
      execute format('alter publication supabase_realtime add table public.%I', tbl);
    exception when duplicate_object then null;
    end;
  end loop;
end $$;
