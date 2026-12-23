import assert from "node:assert/strict";
import { test } from "node:test";
import { cancelInstallation, installPackage, pendingTransaction, resumeInstallation } from "../dist/app/transaction.js";
import { Cancelled, cancelledKey } from "../dist/app/store.js";
import { setTraceSink, setVerbose } from "../dist/app/trace.js";
import { countingRoot, edgetxCard, fieldCardFiles, localRelease, luaFiles, MovingCard, zipFiles } from "./fixtures.mjs";

// The Cancel button: the action stops after the current file or step. Before the journal is written
// nothing is left on the card; after it, the journal stays and Resume finishes the installation.
const packageFiles = { ...luaFiles };
for (let i = 0; i < 6; i++) packageFiles["SCRIPTS/GR/MSP/module" + i + ".lua"] = "module " + i;
const suite = zipFiles(packageFiles), release = localRelease("lua-scripts", suite);

/** A listener that presses Cancel when `when(progress)` first holds; returns the phases seen after. */
function cancelWhen(when) {
  const controller = new AbortController();
  const after = [];
  const listener = (progress) => {
    if (controller.signal.aborted) after.push(progress.phase + " " + progress.done);
    else if (when(progress)) controller.abort();
  };
  return { listener, signal: controller.signal, after };
}

test("cancelled while the card is checked: nothing is read further and nothing is written", async () => {
  const card = await edgetxCard(MovingCard);
  const controller = new AbortController(); controller.abort();
  const error = await installPackage(card, release, suite, () => {}, { signal: controller.signal }).catch((reason) => reason);
  assert(error instanceof Cancelled);
  assert.equal(error.phase, "Checking the card");
  assert.equal(error.written, false);
  assert.deepEqual(card.operations, []);
});

test("cancelled while comparing with the card, before staging: nothing is left on the card", async () => {
  const card = await edgetxCard(MovingCard);
  const { listener, signal } = cancelWhen((progress) => progress.phase === "Comparing with the card" && progress.done === 2);
  const error = await installPackage(card, release, suite, listener, { signal }).catch((reason) => reason);
  assert(error instanceof Cancelled);
  assert.equal(error.phase, "Comparing with the card");
  assert.equal(error.written, false);
  assert.deepEqual(card.operations, []);
  assert.equal(await card.kind("GRUPDATE"), null);
});

test("cancelled during staging: it stops after the current file, the journal stays and Resume finishes", async () => {
  const card = await edgetxCard(MovingCard);
  const { listener, signal, after } = cancelWhen((progress) => progress.phase === "Staging package" && progress.done === 2);
  const error = await installPackage(card, release, suite, listener, { signal }).catch((reason) => reason);
  assert(error instanceof Cancelled);
  assert.equal(error.phase, "Staging package");
  assert.equal(error.written, true);
  // The other workers finish the file they hold; no new phase starts.
  assert(after.every((line) => line.startsWith("Staging package")), after.join());
  const staged = card.operations.filter(([op, path]) => op === "write" && path.startsWith("GRUPDATE/staging/")).length;
  assert(staged >= 2 && staged < Object.keys(packageFiles).length, "staged " + staged);
  assert.equal((await pendingTransaction(card)).phase, "staging");
  await resumeInstallation(card, suite);
  assert.equal(await card.text("SCRIPTS/GR/MSP/test.lua"), "new code");
  assert.equal(await card.kind("GRUPDATE"), null);
});

test("cancelled while the journal goes to applying: no entry file is removed any more", async () => {
  const card = await edgetxCard(MovingCard), controller = new AbortController(), write = card.write.bind(card);
  const entry = await card.text("SCRIPTS/TOOLS/gr.lua");
  card.write = async (path, bytes) => {
    await write(path, bytes);
    if (path === "GRUPDATE/transaction.json" && new TextDecoder().decode(bytes).includes('"phase":"applying"')) controller.abort();
  };
  const error = await installPackage(card, release, suite, () => {}, { signal: controller.signal }).catch((reason) => reason);
  assert(error instanceof Cancelled);
  assert.equal(await card.text("SCRIPTS/TOOLS/gr.lua"), entry, "the old version still starts");
  assert.equal(await card.text("WIDGETS/GrTool/main.luac"), "old widget bytecode");
  card.write = write;
  assert.equal((await pendingTransaction(card)).phase, "applying");
  await resumeInstallation(card);
  assert.equal(await card.text("SCRIPTS/TOOLS/gr.lua"), packageFiles["SCRIPTS/TOOLS/gr.lua"]);
  assert.equal(await pendingTransaction(card), null);
});

test("cancelled while applying: the journal says applying and Resume finishes without the ZIP", async () => {
  const card = await edgetxCard(MovingCard);
  const { listener, signal } = cancelWhen((progress) => progress.phase === "Installing code and resources" && progress.done === 1);
  const error = await installPackage(card, release, suite, listener, { signal }).catch((reason) => reason);
  assert(error instanceof Cancelled);
  assert.equal(error.phase, "Installing code and resources");
  assert.equal(error.written, true);
  assert.equal((await pendingTransaction(card)).phase, "applying");
  await resumeInstallation(card);
  assert.equal(await card.text("SCRIPTS/GR/MSP/test.lua"), "new code");
  assert.equal(await card.text("SCRIPTS/TOOLS/gr.lua"), packageFiles["SCRIPTS/TOOLS/gr.lua"]);
  assert.equal(await card.text("SCRIPTS/GR/settings.lua"), "pilot settings");
  assert.equal(await pendingTransaction(card), null);
});

test("Cancel pressed as the last step ends does not call a finished installation unfinished", async () => {
  const card = await edgetxCard(MovingCard);
  const controller = new AbortController();
  await installPackage(card, release, suite, (progress) => { if (progress.phase === "Installation complete") controller.abort(); }, { signal: controller.signal });
  assert.equal(await pendingTransaction(card), null);
});

test("a discard that has begun to remove files runs to its end", async () => {
  const card = await edgetxCard(MovingCard);
  const first = cancelWhen((progress) => progress.phase === "Staging package" && progress.done === 3);
  await assert.rejects(installPackage(card, release, suite, first.listener, { signal: first.signal }), Cancelled);
  const second = cancelWhen((progress) => progress.phase === "Removing temporary files" && progress.done === 1);
  await cancelInstallation(card, second.listener, { signal: second.signal });
  assert(second.signal.aborted);
  assert.equal(await card.kind("GRUPDATE"), null);
});

test("the text of a stop names the packages installed before it, and Resume where it is needed", () => {
  assert.equal(cancelledKey(false, 0), "action.cancelledNothing");
  assert.equal(cancelledKey(true, 0), "action.cancelledResume");
  assert.equal(cancelledKey(false, 1), "action.cancelledPartly");
  assert.equal(cancelledKey(true, 1), "action.cancelledPartlyResume");
});

test("Cancel in the last read of a recognition stops before the journal, and in the journal before the card is taken", async () => {
  globalThis.window = {};
  const { UpdaterService } = await import("../dist/app/service.js");
  const { BrowserCardStore } = await import("../dist/app/browser-store.js");
  const lines = [];
  try {
    for (const last of ["gr.lua", "transaction.json"]) {
      const controller = new AbortController();
      let armed = false;
      const { root } = countingRoot(fieldCardFiles, { onRead: (name) => { if (armed && name === last) controller.abort(); } });
      // A card with an unfinished installation, so there is a journal to read.
      const staging = cancelWhen((progress) => progress.phase === "Staging package" && progress.done === 2);
      await assert.rejects(installPackage(new BrowserCardStore(root), release, suite, staging.listener, { signal: staging.signal }), Cancelled);
      armed = true; lines.length = 0;
      setTraceSink((line) => lines.push(line)); setVerbose(true);
      globalThis.window.showDirectoryPicker = async () => root;
      const service = new UpdaterService();
      await assert.rejects(service.select(controller.signal), Cancelled, last);
      assert.equal(lines.some((line) => line.includes("transaction.json")), last === "transaction.json", "the journal is read only before a later stop");
      await assert.rejects(service.inspect(), /Choose a radio card first/, "the card is not taken");
    }
  } finally { setTraceSink(null); setVerbose(false); delete globalThis.window; }
});

test("a resume can be cancelled too and resumed again", async () => {
  const card = await edgetxCard(MovingCard);
  const first = cancelWhen((progress) => progress.phase === "Installing code and resources" && progress.done === 1);
  await assert.rejects(installPackage(card, release, suite, first.listener, { signal: first.signal }), Cancelled);
  const second = cancelWhen((progress) => progress.phase === "Verifying staging" && progress.done === 1);
  const error = await resumeInstallation(card, undefined, second.listener, undefined, { signal: second.signal }).catch((reason) => reason);
  assert(error instanceof Cancelled);
  assert.equal(error.written, true);
  assert.equal((await pendingTransaction(card)).phase, "applying");
  await resumeInstallation(card);
  assert.equal(await card.text("SCRIPTS/GR/MSP/test.lua"), "new code");
});
