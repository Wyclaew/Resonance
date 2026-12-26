import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  Cloud,
  CloudOff,
  RefreshCw,
  LogOut,
  Upload,
  Download,
  AlertTriangle,
  Check,
  KeyRound,
  Stethoscope,
  Archive,
  ChevronDown,
  Server,
} from "lucide-react";
import { useSettingsStore } from "../store/useSettingsStore";
import { useT } from "../lib/i18n";
import { getDeviceId } from "../lib/device";
import { isSyncConfigured, setOwnProject, usingOwnProject } from "../lib/sync/config";
import {
  completePasswordReset,
  getSupabase,
  savedEmail,
  resetSupabase,
  resetPassword,
  signIn,
  signOut,
  signUp,
} from "../lib/sync/client";
import {
  SCHEMA_OUTDATED,
  firstSyncPullReplace,
  firstSyncPushAll,
  hasSyncedBefore,
  startSync,
  stopSync,
  subscribeSync,
  syncNow,
  syncHealth,
  repairSync,
  type SyncState,
  type TableHealth,
} from "../lib/sync/engine";
import { useToastStore } from "../store/useToastStore";
import {
  createCloudBackup,
  listCloudBackups,
  restoreCloudBackup,
  type CloudBackup,
} from "../lib/cloudBackup";

// Ayarlar → Hesap: bulut senkronu (giriş, durum, ilk-senkron sihirbazı).

function fmtTime(ms: number | null): string {
  if (!ms) return "—";
  return new Date(ms).toLocaleTimeString(document.documentElement.lang, {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function SyncSettings() {
  const t = useT();
  const toast = useToastStore((s) => s.show);
  const deviceId = getDeviceId();

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [password2, setPassword2] = useState("");
  const [authMode, setAuthMode] = useState<"in" | "up">("in");
  const [notice, setNotice] = useState<string | null>(null);
  // Sıfırlama bağlantısı yapıştırma paneli (Site URL localhost olduğu için
  // maildeki bağlantı tarayıcıda AÇILAMIYOR — token'ı burada işliyoruz).
  const [resetOpen, setResetOpen] = useState(false);
  const [resetLink, setResetLink] = useState("");
  const [newPass, setNewPass] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [userEmail, setUserEmail] = useState<string | null>(savedEmail);
  const [needsFirstSync, setNeedsFirstSync] = useState(false);
  const [confirmPull, setConfirmPull] = useState(false);
  const [sync, setSync] = useState<SyncState | null>(null);

  const configured = isSyncConfigured();
  const language = useSettingsStore((s) => s.language);
  const [browserWaiting, setBrowserWaiting] = useState(false);

  useEffect(() => subscribeSync(setSync), []);

  // ⭐ TARAYICIDA GİRİŞ (v1.9.3): şifre yöneticisi eklentileri (Bitwarden…)
  // uygulama penceresine giremez → form tarayıcıda açılır, doldurulan bilgiler
  // yerel sunucu üzerinden buraya gelir (src-tauri/src/browser_login.rs).
  useEffect(() => {
    let off: (() => void) | undefined;
    let alive = true;
    void listen("browser-login", async () => {
      const creds = await invoke<{ email: string; password: string } | null>(
        "take_browser_login"
      ).catch(() => null);
      if (!creds || !alive) return;
      setBrowserWaiting(false);
      setEmail(creds.email);
      setBusy(true);
      setErr(null);
      try {
        await signIn(creds.email, creds.password);
        void invoke("focus_main_window").catch(() => {});
      } catch (e) {
        setErr(authError(e));
      } finally {
        setBusy(false);
      }
    }).then((u) => {
      if (alive) off = u;
      else u();
    });
    return () => {
      alive = false;
      off?.();
    };
  }, []);

  // Supabase'in İngilizce hata metinleri → arayüz dili.
  const authError = (e: unknown): string => {
    const msg = e instanceof Error ? e.message : String(e);
    if (/invalid login credentials/i.test(msg)) return t("sync.badCredentials");
    if (/email not confirmed/i.test(msg)) return t("sync.emailNotConfirmed");
    return msg;
  };

  const startBrowserLogin = async () => {
    setErr(null);
    setNotice(null);
    try {
      await invoke("start_browser_login", { lang: language });
      setBrowserWaiting(true);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  // Oturum durumunu izle (giriş/çıkış anında UI güncellensin).
  useEffect(() => {
    const sb = getSupabase();
    if (!sb) return;
    let alive = true;
    const apply = async (mail: string | null) => {
      if (!alive) return;
      setUserEmail(mail);
      if (mail) setNeedsFirstSync(!(await hasSyncedBefore()));
    };
    void sb.auth.getSession().then(({ data }) =>
      apply(data.session?.user.email ?? savedEmail())
    );
    const { data: sub } = sb.auth.onAuthStateChange((_e, session) =>
      void apply(session?.user.email ?? savedEmail())
    );
    return () => {
      alive = false;
      sub.subscription.unsubscribe();
    };
  }, []);

  if (!configured) {
    return (
      <div className="max-w-2xl">
        <div className="rounded-lg border border-border bg-surface p-5">
          <div className="flex items-center gap-2 text-muted">
            <CloudOff size={18} />
            <span className="text-sm font-semibold">
              {t("sync.notConfigured")}
            </span>
          </div>
          <p className="mt-2 text-sm leading-relaxed text-muted">
            {t("sync.notConfiguredBody")}
          </p>
          <code className="mt-3 block rounded bg-surface-2 px-3 py-2 font-mono text-xs text-faint">
            src/lib/sync/config.ts
          </code>
        </div>
        <OwnProjectCard />
        <OwnProjectCard />
      <DeviceRow deviceId={deviceId} />
      </div>
    );
  }

  const doAuth = async (mode: "in" | "up") => {
    setBusy(true);
    setErr(null);
    try {
      if (mode === "in") await signIn(email.trim(), password);
      else {
        await signUp(email.trim(), password);
        setNotice(t("sync.signUpDone"));
      }
      setPassword("");
      setPassword2("");
    } catch (e) {
      setErr(authError(e));
    } finally {
      setBusy(false);
    }
  };

  const doReset = async () => {
    setBusy(true);
    setErr(null);
    setNotice(null);
    try {
      await resetPassword(email);
      setNotice(t("sync.resetSent"));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const doApplyReset = async () => {
    setBusy(true);
    setErr(null);
    setNotice(null);
    try {
      await completePasswordReset(resetLink, newPass);
      setResetOpen(false);
      setResetLink("");
      setNewPass("");
      setNotice(t("sync.resetDone"));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setErr(msg === "invalid-reset-link" ? t("sync.resetLinkBad") : msg);
    } finally {
      setBusy(false);
    }
  };

  const doFirstSync = async (mode: "push" | "pull") => {
    setBusy(true);
    setErr(null);
    try {
      // ÖNCE yedek. Pull yıkıcıdır: yedek alınamadıysa hiç başlama.
      const backup = invoke("backup_db");
      if (mode === "pull") await backup;
      else await backup.catch(() => {});
      if (mode === "push") await firstSyncPushAll();
      else await firstSyncPullReplace();
      setNeedsFirstSync(false);
      setConfirmPull(false);
      await startSync();
      toast(t("sync.firstDone"), "success");
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  // ── Giriş yapılmamış ──
  // Giriş ve KAYIT ayrı sekmeler: eskiden iki düğme yan yanaydı ve kullanıcı
  // hangisinde olduğunu karıştırıp yanlış butona basıyordu.
  if (!userEmail) {
    const canSubmit =
      !busy &&
      email.trim().length > 0 &&
      password.length >= 6 &&
      (authMode === "in" || password === password2);
    return (
      <div className="max-w-2xl">
        <div className="rounded-lg border border-accent/30 bg-accent/5 p-5">
          <div className="flex items-center gap-2 text-accent">
            <Cloud size={18} />
            <span className="text-sm font-semibold">{t("sync.signInTitle")}</span>
          </div>
          <p className="mt-2 text-sm leading-relaxed text-muted">
            {t("sync.signInBody")}
          </p>

          {/* Sekmeler */}
          <div className="mt-4 flex gap-1 rounded-md bg-surface-2 p-1">
            {(["in", "up"] as const).map((m) => (
              <button
                key={m}
                onClick={() => {
                  setAuthMode(m);
                  setErr(null);
                  setNotice(null);
                  setPassword2("");
                }}
                className={`flex-1 rounded px-3 py-1.5 text-sm transition-colors ${
                  authMode === m
                    ? "bg-accent font-medium text-bg"
                    : "text-muted hover:text-text"
                }`}
              >
                {m === "in" ? t("sync.signIn") : t("sync.signUp")}
              </button>
            ))}
          </div>

          <form
            className="mt-3 flex flex-col gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (canSubmit) void doAuth(authMode);
            }}
          >
            {/* name + autoComplete: şifre yöneticileri ve OS anahtar zinciri
                alanları ancak bu ipuçlarıyla tanır. */}
            <input
              type="email"
              name="username"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder={t("sync.email")}
              autoComplete="username"
              className="rounded-md border border-border bg-surface px-3 py-2 text-sm outline-none focus:border-accent"
            />
            <input
              type="password"
              name="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={t("sync.password")}
              autoComplete={
                authMode === "in" ? "current-password" : "new-password"
              }
              className="rounded-md border border-border bg-surface px-3 py-2 text-sm outline-none focus:border-accent"
            />
            {authMode === "up" && (
              <input
                type="password"
                name="password_confirm"
                value={password2}
                onChange={(e) => setPassword2(e.target.value)}
                placeholder={t("sync.passwordAgain")}
                autoComplete="new-password"
                className="rounded-md border border-border bg-surface px-3 py-2 text-sm outline-none focus:border-accent"
              />
            )}
            {authMode === "up" &&
              password2.length > 0 &&
              password !== password2 && (
                <p className="text-xs text-down">{t("sync.passwordMismatch")}</p>
              )}
            {authMode === "up" && password.length > 0 && password.length < 6 && (
              <p className="text-xs text-muted">{t("sync.passwordTooShort")}</p>
            )}

            <div className="flex items-center gap-3">
              <button
                type="submit"
                disabled={!canSubmit}
                className="rounded-md bg-accent px-4 py-2 text-sm font-medium text-bg disabled:opacity-40"
              >
                {authMode === "in" ? t("sync.signIn") : t("sync.signUp")}
              </button>
              {authMode === "in" && (
                <button
                  type="button"
                  disabled={busy || !email.trim()}
                  onClick={() => {
                    setResetOpen(true);
                    void doReset();
                  }}
                  className="text-sm text-muted underline-offset-2 hover:text-text hover:underline disabled:opacity-40"
                >
                  {t("sync.forgot")}
                </button>
              )}
            </div>
          </form>

          {authMode === "in" && (
            <div className="mt-4 border-t border-border pt-4">
              <button
                type="button"
                disabled={busy}
                onClick={() => void startBrowserLogin()}
                className="inline-flex items-center gap-2 rounded-md border border-border bg-surface px-3 py-2 text-sm text-text transition-colors hover:border-accent/60 disabled:opacity-40"
              >
                <KeyRound size={15} className="text-accent" />
                {t("sync.browserLogin")}
              </button>
              <p className="mt-2 text-xs leading-relaxed text-faint">
                {browserWaiting ? t("sync.browserLoginWaiting") : t("sync.browserLoginHint")}
              </p>
            </div>
          )}

          {authMode === "up" && (
            <p className="mt-3 text-xs text-faint">{t("sync.signUpNote")}</p>
          )}

          {/* Sıfırlama bağlantısını yapıştır → yeni şifre */}
          {resetOpen && authMode === "in" && (
            <div className="mt-4 rounded-md border border-border bg-surface p-3">
              <p className="text-xs leading-relaxed text-muted">
                {t("sync.resetPasteHelp")}
              </p>
              <textarea
                value={resetLink}
                onChange={(e) => setResetLink(e.target.value)}
                placeholder="http://localhost:3000/#access_token=…"
                rows={2}
                className="mt-2 w-full resize-none rounded-md border border-border bg-bg px-2 py-1.5 font-mono text-[11px] outline-none focus:border-accent"
              />
              <input
                type="password"
                value={newPass}
                onChange={(e) => setNewPass(e.target.value)}
                placeholder={t("sync.newPassword")}
                autoComplete="new-password"
                className="mt-2 w-full rounded-md border border-border bg-bg px-3 py-2 text-sm outline-none focus:border-accent"
              />
              <div className="mt-2 flex gap-2">
                <button
                  type="button"
                  disabled={busy || !resetLink.trim() || newPass.length < 6}
                  onClick={() => void doApplyReset()}
                  className="rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-bg disabled:opacity-40"
                >
                  {t("sync.resetApply")}
                </button>
                <button
                  type="button"
                  onClick={() => setResetOpen(false)}
                  className="rounded-md bg-surface-2 px-3 py-1.5 text-sm text-text"
                >
                  {t("common.cancel")}
                </button>
              </div>
            </div>
          )}
          {notice && <p className="mt-3 text-sm text-up">{notice}</p>}
          {err && <p className="mt-3 text-sm text-down">{err}</p>}
        </div>
        <OwnProjectCard />
        <OwnProjectCard />
      <DeviceRow deviceId={deviceId} />
      </div>
    );
  }

  // ── Giriş yapılmış, ilk senkron seçimi bekliyor ──
  if (needsFirstSync) {
    return (
      <div className="max-w-2xl">
        <div className="rounded-lg border border-border bg-surface p-5">
          <div className="flex items-center gap-2">
            <AlertTriangle size={18} className="text-accent" />
            <span className="text-sm font-semibold">{t("sync.firstTitle")}</span>
          </div>
          <p className="mt-2 text-sm leading-relaxed text-muted">
            {t("sync.firstBody")}
          </p>

          <div className="mt-4 space-y-2">
            <button
              disabled={busy}
              onClick={() => void doFirstSync("push")}
              className="flex w-full items-start gap-3 rounded-md border border-border p-3 text-left transition-colors hover:border-accent disabled:opacity-40"
            >
              <Upload size={16} className="mt-0.5 shrink-0 text-accent" />
              <span>
                <span className="block text-sm font-medium">
                  {t("sync.firstPush")}
                </span>
                <span className="mt-0.5 block text-xs text-muted">
                  {t("sync.firstPushDesc")}
                </span>
              </span>
            </button>

            <button
              disabled={busy}
              onClick={() => setConfirmPull(true)}
              className="flex w-full items-start gap-3 rounded-md border border-border p-3 text-left transition-colors hover:border-down disabled:opacity-40"
            >
              <Download size={16} className="mt-0.5 shrink-0 text-down" />
              <span>
                <span className="block text-sm font-medium">
                  {t("sync.firstPull")}
                </span>
                <span className="mt-0.5 block text-xs text-muted">
                  {t("sync.firstPullDesc")}
                </span>
              </span>
            </button>
          </div>

          {confirmPull && (
            <div className="mt-3 rounded-md border border-down/40 bg-down/5 p-3">
              <p className="text-sm text-text">{t("sync.firstPullConfirm")}</p>
              <div className="mt-3 flex gap-2">
                <button
                  disabled={busy}
                  onClick={() => void doFirstSync("pull")}
                  className="rounded-md bg-down px-3 py-1.5 text-sm font-medium text-white disabled:opacity-40"
                >
                  {t("sync.firstPullConfirmYes")}
                </button>
                <button
                  disabled={busy}
                  onClick={() => setConfirmPull(false)}
                  className="rounded-md bg-surface-2 px-3 py-1.5 text-sm text-text disabled:opacity-40"
                >
                  {t("common.cancel")}
                </button>
              </div>
            </div>
          )}

          {busy && (
            <p className="mt-3 text-sm text-muted">{t("sync.working")}</p>
          )}
          {err && <p className="mt-3 text-sm text-down">{err}</p>}
        </div>
        <OwnProjectCard />
        <OwnProjectCard />
      <DeviceRow deviceId={deviceId} />
      </div>
    );
  }

  // ── Normal durum ──
  const statusLabel =
    sync?.status === "syncing"
      ? t("sync.statusSyncing")
      : sync?.status === "error"
      ? t("sync.statusError")
      : sync?.status === "idle"
      ? t("sync.statusIdle")
      : t("sync.statusOff");

  return (
    <div className="max-w-2xl">
      <div className="rounded-lg border border-border bg-surface p-5">
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2">
            <Cloud size={18} className="shrink-0 text-accent" />
            <span className="truncate text-sm font-medium">{userEmail}</span>
          </div>
          <button
            onClick={() => {
              stopSync();
              void signOut();
            }}
            className="flex shrink-0 items-center gap-1.5 rounded-md bg-surface-2 px-3 py-1.5 text-sm text-muted transition-colors hover:text-text"
          >
            <LogOut size={14} />
            {t("sync.signOut")}
          </button>
        </div>

        <div className="mt-4 flex items-center gap-2 text-sm">
          {sync?.status === "syncing" ? (
            <RefreshCw size={14} className="animate-spin text-accent" />
          ) : sync?.status === "error" ? (
            <AlertTriangle size={14} className="text-down" />
          ) : (
            <Check size={14} className="text-up" />
          )}
          <span className={sync?.status === "error" ? "text-down" : "text-muted"}>
            {statusLabel}
          </span>
          {sync?.lastSyncAt ? (
            <span className="text-faint">
              · {t("sync.lastSync")} {fmtTime(sync.lastSyncAt)}
            </span>
          ) : null}
        </div>

        {sync?.lastError && (
          <p className="mt-2 break-words text-xs text-down">
            {sync.lastError.startsWith(SCHEMA_OUTDATED)
              ? t("sync.schemaOutdated") +
                sync.lastError.slice(SCHEMA_OUTDATED.length)
              : sync.lastError}
          </p>
        )}

        <button
          disabled={sync?.status === "syncing"}
          onClick={() => void syncNow()}
          className="mt-4 flex items-center gap-2 rounded-md bg-accent px-4 py-2 text-sm font-medium text-bg disabled:opacity-40"
        >
          <RefreshCw size={14} />
          {t("sync.syncNow")}
        </button>
      </div>

      <SyncHealthCard />
      <CloudBackupCard />

      <p className="mt-4 text-xs leading-relaxed text-faint">
        {t("sync.whatSyncs")}
      </p>
      <OwnProjectCard />
      <DeviceRow deviceId={deviceId} />
    </div>
  );
}

/**
 * ⭐ SENKRON SAĞLIĞI (v1.9.5): tablo başına yerel ve buluttaki satır sayısı.
 *
 * NEDEN: kullanıcının Mac'i sıfırdan kurulunca buluttan EKSİK veri çekti
 * (Favorite Songs 241 → 163) ve bunu kimse fark etmedi; ancak veritabanına
 * bakınca ortaya çıktı. Sayılar yan yana durunca fark bir bakışta görünür.
 */
function SyncHealthCard() {
  const t = useT();
  const [rows, setRows] = useState<TableHealth[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState(false);

  const load = async () => {
    setBusy(true);
    setErr(null);
    try {
      setRows(await syncHealth());
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const repair = async () => {
    setBusy(true);
    setErr(null);
    try {
      await repairSync();
      setRows(await syncHealth());
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const mismatched = (rows ?? []).filter((r) => r.cloud !== null && r.cloud !== r.local);

  return (
    <div className="mt-4 rounded-lg border border-border bg-surface p-5">
      <button
        onClick={() => {
          setOpen((v) => !v);
          if (!rows) void load();
        }}
        className="flex w-full items-center justify-between gap-3 text-left"
      >
        <span className="flex items-center gap-2 text-sm font-medium">
          <Stethoscope size={16} className="text-accent" />
          {t("sync.healthTitle")}
        </span>
        <span className="flex items-center gap-2 text-xs">
          {rows && mismatched.length > 0 && (
            <span className="rounded-full bg-down/15 px-2 py-0.5 text-down">
              {t("sync.healthDiff", { n: mismatched.length })}
            </span>
          )}
          {rows && mismatched.length === 0 && (
            <span className="text-up">{t("sync.healthOk")}</span>
          )}
          <ChevronDown
            size={16}
            className={`text-muted transition-transform ${open ? "rotate-180" : ""}`}
          />
        </span>
      </button>

      {open && (
        <>
          <p className="mt-3 text-xs leading-relaxed text-muted">
            {t("sync.healthBody")}
          </p>
          <div className="mt-3 overflow-hidden rounded-md border border-border">
            <div className="flex items-center gap-3 border-b border-border bg-surface-2 px-3 py-1.5 text-[11px] uppercase tracking-wide text-faint">
              <span className="flex-1">{t("sync.healthTable")}</span>
              <span className="w-20 text-right">{t("sync.healthLocal")}</span>
              <span className="w-20 text-right">{t("sync.healthCloud")}</span>
            </div>
            {(rows ?? []).map((r) => {
              const diff = r.cloud !== null && r.cloud !== r.local;
              return (
                <div
                  key={r.table}
                  className={`flex items-center gap-3 px-3 py-1.5 text-sm ${
                    diff ? "bg-down/5" : ""
                  }`}
                >
                  <span className="flex-1 truncate font-mono text-xs text-muted">
                    {r.table}
                  </span>
                  <span className="tnum w-20 text-right">{r.local}</span>
                  <span className={`tnum w-20 text-right ${diff ? "text-down" : "text-muted"}`}>
                    {r.cloud ?? "—"}
                  </span>
                </div>
              );
            })}
            {rows === null && (
              <div className="px-3 py-3 text-sm text-muted">{t("common.loading")}</div>
            )}
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              disabled={busy}
              onClick={() => void load()}
              className="rounded-md bg-surface-2 px-3 py-1.5 text-sm text-text disabled:opacity-40"
            >
              {t("sync.healthRefresh")}
            </button>
            <button
              disabled={busy}
              onClick={() => void repair()}
              className="flex items-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-bg disabled:opacity-40"
            >
              {busy && <RefreshCw size={13} className="animate-spin" />}
              {t("sync.healthRepair")}
            </button>
            <span className="text-xs text-faint">{t("sync.healthRepairHint")}</span>
          </div>
          {err && <p className="mt-2 text-xs text-down">{err}</p>}
        </>
      )}
    </div>
  );
}

/**
 * ⭐ BULUTA YEDEK (v1.9.5): yerel yedekler uygulama klasöründe duruyordu ve o
 * klasör silinince (2026-09-15) 12 yedeğin hepsi birden gitti.
 */
function CloudBackupCard() {
  const t = useT();
  const toast = useToastStore((s) => s.show);
  const [list, setList] = useState<CloudBackup[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [confirmId, setConfirmId] = useState<string | null>(null);

  const load = async () => {
    setBusy(true);
    setErr(null);
    try {
      setList(await listCloudBackups());
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const backupNow = async () => {
    setBusy(true);
    setErr(null);
    try {
      await createCloudBackup();
      setList(await listCloudBackups());
      toast(t("sync.backupDone"), "success");
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const restore = async (id: string) => {
    setBusy(true);
    setErr(null);
    setConfirmId(null);
    try {
      const r = await restoreCloudBackup(id);
      toast(
        t("sync.backupRestored", { tracks: r.tracks, playlists: r.playlists }),
        "success"
      );
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-4 rounded-lg border border-border bg-surface p-5">
      <button
        onClick={() => {
          setOpen((v) => !v);
          if (!list) void load();
        }}
        className="flex w-full items-center justify-between gap-3 text-left"
      >
        <span className="flex items-center gap-2 text-sm font-medium">
          <Archive size={16} className="text-accent" />
          {t("sync.backupTitle")}
        </span>
        <ChevronDown
          size={16}
          className={`text-muted transition-transform ${open ? "rotate-180" : ""}`}
        />
      </button>

      {open && (
        <>
          <p className="mt-3 text-xs leading-relaxed text-muted">
            {t("sync.backupBody")}
          </p>
          <div className="mt-3 space-y-1.5">
            {(list ?? []).map((b) => (
              <div
                key={b.id}
                className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-border px-3 py-2 text-sm"
              >
                <span className="tnum text-muted">{fmtTime(b.createdAt)}</span>
                <span className="text-xs text-faint">{b.device}</span>
                <span className="text-xs text-faint">
                  {t("sync.backupSummary", {
                    tracks: b.tracks,
                    playlists: b.playlists,
                    mb: (b.bytes / (1024 * 1024)).toFixed(1),
                  })}
                </span>
                {confirmId === b.id ? (
                  <span className="ml-auto flex items-center gap-2">
                    <button
                      disabled={busy}
                      onClick={() => void restore(b.id)}
                      className="rounded-md bg-down px-2.5 py-1 text-xs font-medium text-bg disabled:opacity-40"
                    >
                      {t("sync.backupRestoreConfirm")}
                    </button>
                    <button
                      onClick={() => setConfirmId(null)}
                      className="text-xs text-muted hover:text-text"
                    >
                      {t("common.cancel")}
                    </button>
                  </span>
                ) : (
                  <button
                    disabled={busy}
                    onClick={() => setConfirmId(b.id)}
                    className="ml-auto rounded-md bg-surface-2 px-2.5 py-1 text-xs text-text disabled:opacity-40"
                  >
                    {t("sync.backupRestore")}
                  </button>
                )}
              </div>
            ))}
            {list !== null && list.length === 0 && (
              <p className="text-sm text-muted">{t("sync.backupEmpty")}</p>
            )}
            {list === null && <p className="text-sm text-muted">{t("common.loading")}</p>}
          </div>
          <div className="mt-3 flex items-center gap-2">
            <button
              disabled={busy}
              onClick={() => void backupNow()}
              className="flex items-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-bg disabled:opacity-40"
            >
              {busy && <RefreshCw size={13} className="animate-spin" />}
              {t("sync.backupNow")}
            </button>
            <span className="text-xs text-faint">{t("sync.backupAuto")}</span>
          </div>
          {err && <p className="mt-2 text-xs text-down">{err}</p>}
        </>
      )}
    </div>
  );
}

/**
 * ⭐ KENDİ SUPABASE PROJEN (v1.9.6): depo herkese açık; uygulamayı kuran
 * herkesin aynı projeye düşmemesi için kendi projesini verebilsin.
 */
function OwnProjectCard() {
  const t = useT();
  const toast = useToastStore((s) => s.show);
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState("");
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const own = usingOwnProject();

  const apply = async (clear: boolean) => {
    setBusy(true);
    try {
      // Oturum ESKİ projeye ait → önce çık, sonra istemciyi düşür.
      stopSync();
      await signOut().catch(() => {});
      setOwnProject(clear ? "" : url, clear ? "" : key);
      resetSupabase();
      toast(t(clear ? "sync.ownCleared" : "sync.ownSaved"), "success");
      setUrl("");
      setKey("");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-4 rounded-lg border border-border bg-surface p-5">
      <button
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-3 text-left"
      >
        <span className="flex items-center gap-2 text-sm font-medium">
          <Server size={16} className="text-accent" />
          {t("sync.ownTitle")}
        </span>
        <span className="flex items-center gap-2 text-xs">
          <span className={own ? "text-accent" : "text-faint"}>
            {own ? t("sync.ownYours") : t("sync.ownDefault")}
          </span>
          <ChevronDown
            size={16}
            className={`text-muted transition-transform ${open ? "rotate-180" : ""}`}
          />
        </span>
      </button>

      {open && (
        <>
          <p className="mt-3 text-xs leading-relaxed text-muted">
            {t("sync.ownBody")}
          </p>
          <input
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://xxxx.supabase.co"
            spellCheck={false}
            className="mt-3 w-full rounded-md border border-border bg-bg px-3 py-2 font-mono text-xs outline-none focus:border-accent"
          />
          <input
            value={key}
            onChange={(e) => setKey(e.target.value)}
            placeholder={t("sync.ownKeyPlaceholder")}
            spellCheck={false}
            className="mt-2 w-full rounded-md border border-border bg-bg px-3 py-2 font-mono text-xs outline-none focus:border-accent"
          />
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              disabled={busy || !url.trim() || !key.trim()}
              onClick={() => void apply(false)}
              className="rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-bg disabled:opacity-40"
            >
              {t("sync.ownSave")}
            </button>
            {own && (
              <button
                disabled={busy}
                onClick={() => void apply(true)}
                className="rounded-md bg-surface-2 px-3 py-1.5 text-sm text-text disabled:opacity-40"
              >
                {t("sync.ownReset")}
              </button>
            )}
          </div>
          <p className="mt-2 text-xs leading-relaxed text-faint">
            {t("sync.ownSteps")}
          </p>
        </>
      )}
    </div>
  );
}

function DeviceRow({ deviceId }: { deviceId: string }) {
  const t = useT();
  return (
    <div className="mt-5 border-t border-border pt-4">
      <div className="text-sm font-medium">{t("account.thisDevice")}</div>
      <div className="mt-1 font-mono text-xs text-faint">{deviceId}</div>
      <div className="mt-1 text-xs text-muted">{t("account.deviceDesc")}</div>
    </div>
  );
}
