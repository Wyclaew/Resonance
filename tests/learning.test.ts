import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import * as core from "../src/lib/learning";
import { firstDifference, runCase, type FixtureFile } from "./fixtures/learning/run";

declare const __ROOT__: string;
const dir = join(__ROOT__, "tests/fixtures/learning");

for (const file of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
  const data = JSON.parse(readFileSync(join(dir, file), "utf8")) as FixtureFile;
  test(`ortak öğrenme örnekleri: ${file}`, () => {
    assert.equal(data.learningVersion, core.LEARNING_VERSION);
    for (const c of data.cases) assert.equal(firstDifference(runCase(core, c), c.expected), null, c.name);
  });
}

test("girdi sırası sonucu değiştirmez", () => {
  const file = JSON.parse(readFileSync(join(dir, "rank.json"), "utf8")) as FixtureFile;
  const { history } = file.cases[0].input;
  const a = core.buildGeneralSignals(history);
  const b = core.buildGeneralSignals({ ...history, plays: [...history.plays].reverse(), votes: [...history.votes].reverse() });
  for (const [k, v] of a.affinity) assert.ok(Math.abs(v - b.affinity.get(k)!) < 1e-12, k);
});
