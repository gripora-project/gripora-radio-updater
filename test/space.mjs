import assert from "node:assert/strict";
import { test } from "node:test";
import { SpaceError } from "../dist/app/store.js";
import { installPackage, pendingTransaction, resumeInstallation, spaceNeeded } from "../dist/app/transaction.js";
import { edgetxCard, localRelease, MovingCard, scriptsFiles, zipFiles } from "./fixtures.mjs";

const suite = zipFiles(scriptsFiles), release = localRelease("lua-scripts", suite);

/** Chrome's answer to a write on a full card (its FILE_ERROR_NO_SPACE). */
class FullCard extends MovingCard {
  full = null;
  async write(path, bytes) {
    if (this.full?.(path)) throw new DOMException("The operation failed because it would cause the application to exceed its storage quota.", "QuotaExceededError");
    await super.write(path, bytes);
  }
}

test("a full card names the space the whole installation needs, wherever the write failed", async () => {
  for (const [where, phase] of Object.entries({ "GRUPDATE/staging/": "staging", "GRUPDATE/reserve.bin": "ready" })) {
    const card = await edgetxCard(FullCard);
    card.full = (path) => path.startsWith(where);
    const error = await installPackage(card, release, suite).catch((reason) => reason);
    assert(error instanceof SpaceError, where + ": " + error);
    assert(Number.isInteger(error.needed) && error.needed >= 1);
    const tx = await pendingTransaction(card);
    assert.equal(tx.phase, phase);
    assert.equal(error.needed, spaceNeeded(tx));
    assert.notEqual(await card.text("SCRIPTS/TOOLS/gr.lua"), null, "the old version is still complete");
    const again = await resumeInstallation(card, suite).catch((reason) => reason);
    assert(again instanceof SpaceError, "a Resume says the same: " + again);
    card.full = null;
    await resumeInstallation(card, suite);
    assert.equal(await pendingTransaction(card), null);
  }
});

test("the space counts whole clusters, the entry files twice and unchanged files only as far as they may be replaced", () => {
  const file = (path, size) => ({ path, size, sha256: "0".repeat(64) });
  const tx = { release, files: [file("SCRIPTS/TOOLS/gr.lua", 1), ...Array.from({ length: 62 }, (_, i) => file("SCRIPTS/GR/" + i, 1))] };
  assert.equal(spaceNeeded(tx), 2); // 64 clusters of 32 KiB
  tx.unchanged = tx.files.slice(1).map((record) => record.path);
  assert.equal(spaceNeeded(tx), 1);
  delete tx.unchanged;
  assert.equal(spaceNeeded(tx, true), 4, "63 + 1 + 62 clusters");
});

test("where the browser copies instead of moving, the second copy is counted", async () => {
  // Large enough for the second copy to show in MB.
  const big = zipFiles({ ...scriptsFiles, ...Object.fromEntries(Array.from({ length: 64 }, (_, i) => ["SCRIPTS/GR/many/" + i + ".lua", "file " + i])) });
  const bigRelease = localRelease("lua-scripts", big);
  const noMove = (card) => { card.canMove = () => false; };
  const moveFails = (card) => { card.move = async () => { throw new Error("NotSupportedError"); }; };
  for (const { where, prepare } of [{ where: "GRUPDATE/staging/", prepare: noMove }, { where: "GRUPDATE/reserve.bin", prepare: noMove },
    { where: "GRUPDATE/staging/", prepare: moveFails }, { where: "GRUPDATE/reserve.bin", prepare: moveFails },
    // Staging runs before moving was tried on this card, so nothing is known about it yet.
    { where: "GRUPDATE/staging/", prepare: () => {} }]) {
    const card = await edgetxCard(FullCard); prepare(card);
    card.full = (path) => path.startsWith(where);
    const error = await installPackage(card, bigRelease, big).catch((reason) => reason);
    assert(error instanceof SpaceError, where + ": " + error);
    const tx = await pendingTransaction(card);
    assert.equal(error.needed, spaceNeeded(tx, true));
    assert(error.needed > spaceNeeded(tx));
    const again = await resumeInstallation(card, big).catch((reason) => reason);
    assert.equal(again.needed, error.needed, "a Resume says the same");
  }
  // Moving was tried and works: no second copy.
  const moves = await edgetxCard(FullCard);
  moves.full = (path) => path === "GRUPDATE/reserve.bin";
  const probed = await installPackage(moves, bigRelease, big).catch((reason) => reason);
  assert.equal(probed.needed, spaceNeeded(await pendingTransaction(moves)));
  // A card without the package is written straight: no second copy.
  const card = new FullCard(); await card.put("RADIO/radio.yml", "board: tx16smk3\nsemver: 2.12.6\n"); noMove(card);
  card.full = (path) => path.startsWith("SCRIPTS/GR/");
  const error = await installPackage(card, bigRelease, big).catch((reason) => reason);
  assert.equal(error.needed, spaceNeeded(await pendingTransaction(card)));
});

test("any other failed write keeps its own error", async () => {
  const card = await edgetxCard(MovingCard), write = card.write.bind(card);
  card.write = async (path, bytes) => { if (path.startsWith("GRUPDATE/staging/")) throw new DOMException("gone", "NotFoundError"); await write(path, bytes); };
  assert.equal((await installPackage(card, release, suite).catch((reason) => reason)).name, "NotFoundError");
});
