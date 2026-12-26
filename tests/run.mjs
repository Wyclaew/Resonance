// Kritik akış testleri: `npm test` (ya da `node tests/run.mjs [ad]`).
//
// Yeni bağımlılık yok: Vite'ın getirdiği esbuild testi tek dosyaya toplar,
// Tauri ve Supabase paketlerini tests/fakes altındaki sahteleriyle değiştirir,
// node'un kendi test koşucusu çalıştırır. Veritabanı GERÇEK SQLite'tır
// (node:sqlite) ve şeması src-tauri/src/lib.rs içindeki migration'lardan kurulur.
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const fake = (name) => join(here, "fakes", name);
const alias = {
  "@tauri-apps/api/core": fake("tauri.ts"),
  "@tauri-apps/api/event": fake("tauri.ts"),
  "@tauri-apps/api/window": fake("tauri.ts"),
  "@tauri-apps/api/webviewWindow": fake("tauri.ts"),
  "@tauri-apps/plugin-global-shortcut": fake("tauri.ts"),
  "@tauri-apps/plugin-sql": fake("sql.ts"),
  "@supabase/supabase-js": fake("supabase.ts"),
};

const only = process.argv[2];
const files = readdirSync(here)
  .filter((f) => f.endsWith(".test.ts") && (!only || f.includes(only)))
  .map((f) => join(here, f));
const out = mkdtempSync(join(tmpdir(), "resonance-tests-"));
try {
  await build({
    entryPoints: files,
    outdir: out,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    sourcemap: "inline",
    logLevel: "warning",
    alias,
    define: {
      "import.meta.env": "{}",
      __ROOT__: JSON.stringify(dirname(here)),
    },
  });
  const run = spawnSync(
    process.execPath,
    [
      "--enable-source-maps",
      "--no-warnings",
      "--test",
      "--test-timeout=20000",
      // Çaların kendi bekçileri (45 sn yükleme, senkron) test bitince süreci açık tutmasın.
      "--test-force-exit",
      ...readdirSync(out).map((f) => join(out, f)),
    ],
    { stdio: "inherit" }
  );
  process.exitCode = run.status ?? 1;
} finally {
  rmSync(out, { recursive: true, force: true });
}
