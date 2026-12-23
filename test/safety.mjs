import assert from "node:assert/strict";
import { test } from "node:test";
import { installPackage, pendingTransaction } from "../dist/app/transaction.js";
import { zipFiles, localRelease, scriptsFiles, edgetxCard } from "./fixtures.mjs";

const scripts = zipFiles(scriptsFiles), scriptsRelease = localRelease("lua-scripts", scripts);

for (const [name, conflict] of [
  ["a file where a directory must go", "SCRIPTS/FUNCTIONS"],
  ["a directory where a file must go", "SCRIPTS/FUNCTIONS/grbg.lua/pilot.txt"]
]) test("preflight refuses " + name + " before entry files are removed", async () => {
  const card = await edgetxCard();
  await card.put(conflict, "pilot data");
  await assert.rejects(installPackage(card, scriptsRelease, scripts), /blocks/);
  assert.equal((await pendingTransaction(card)).phase, "ready");
  assert.equal(await card.text("SCRIPTS/TOOLS/gr.lua"), "old tool");
  assert.equal(await card.text(conflict), "pilot data");
});

test("a file where the new layout needs a directory is replaced when it is pruned anyway", async () => {
  const card = await edgetxCard();
  await card.put("SCRIPTS/GR/MSP", "old file");
  await installPackage(card, scriptsRelease, scripts);
  assert.equal(await card.text("SCRIPTS/GR/MSP/feature.lua"), "new code");
});

test("an orphan scratch folder without a transaction record does not block the next start", async () => {
  const card = await edgetxCard();
  await card.put("GRUPDATE/native-writes/tmp1234", "partial journal");
  assert.equal(await pendingTransaction(card), null);
  await installPackage(card, scriptsRelease, scripts);
  assert.equal(await card.kind("GRUPDATE"), null);
});
