// `node scripts/taste/run.mjs evaluate|simulate`: betiği gerçek çekirdekle (src/lib/learning) derleyip çalıştırır.
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const name = process.argv[2] ?? "evaluate";
const out = mkdtempSync(join(tmpdir(), "resonance-taste-"));
try {
  const outfile = join(out, `${name}.mjs`);
  await build({
    entryPoints: [join(here, `${name}.ts`)],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    logLevel: "warning",
  });
  const run = spawnSync(process.execPath, ["--no-warnings", outfile, ...process.argv.slice(3)], {
    stdio: "inherit",
  });
  process.exitCode = run.status ?? 1;
} finally {
  rmSync(out, { recursive: true, force: true });
}
