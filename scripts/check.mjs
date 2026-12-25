// Tek denetim komutu: `npm run check`. Adımlar paralel koşar; düşen adımın
// çıktısı sonda tam basılır, biri bile düşerse çıkış kodu 1 olur.
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const tauri = join(root, "src-tauri");
const python = process.platform === "win32" ? "python" : "python3";

/** [ad, komut, argümanlar, klasör] */
const steps = [
  ["tsc", process.execPath, ["node_modules/typescript/bin/tsc", "--noEmit"], root],
  ["npm test", process.execPath, ["tests/run.mjs"], root],
  ["şema denetimi", python, ["scripts/sync-schema-check.py"], root],
  ["SQL denetimi", python, ["scripts/sql-check.py"], root],
];
// İkisi aynı derleme klasörünü kilitler: paralel koşturmak bir şey kazandırmaz.
const cargoSteps = [
  ["cargo check", "cargo", ["check", "--locked"], tauri],
  ["cargo test --lib", "cargo", ["test", "--lib", "--locked"], tauri],
];

function run([name, command, args, cwd]) {
  const started = Date.now();
  return new Promise((resolve) => {
    const chunks = [];
    const finish = (ok) => {
      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      console.log(`${ok ? "✓" : "✗"} ${name} (${seconds} sn)`);
      resolve({ name, ok, output: Buffer.concat(chunks).toString() });
    };
    const child = spawn(command, args, { cwd });
    child.stdout.on("data", (d) => chunks.push(d));
    child.stderr.on("data", (d) => chunks.push(d));
    child.on("error", (e) => {
      chunks.push(Buffer.from(`başlatılamadı: ${e.message}`));
      finish(false);
    });
    child.on("close", (code) => finish(code === 0));
  });
}

async function runInOrder(list) {
  const results = [];
  for (const step of list) results.push(await run(step));
  return results;
}

const results = (await Promise.all([...steps.map(run), runInOrder(cargoSteps)])).flat();
const failed = results.filter((r) => !r.ok);
for (const { name, output } of failed) {
  console.log(`\n──── ${name} ────\n${output.trimEnd()}`);
}
if (failed.length > 0) {
  console.log(`\nDÜŞEN ADIMLAR: ${failed.map((r) => r.name).join(", ")}`);
  process.exitCode = 1;
} else {
  console.log("\nTüm denetimler geçti.");
}
