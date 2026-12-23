import assert from "node:assert/strict";
import { test } from "node:test";
import { BrowserCardStore, setRetryPauses } from "../dist/app/browser-store.js";
import { setTraceSink, setVerbose } from "../dist/app/trace.js";

// A folder handle that behaves like a case-insensitive card on Windows: a lookup in any casing
// succeeds and the returned handle carries the name that was asked for.
function folder(entries, sensitive = false) {
  const find = (name) => entries.filter((e) => sensitive ? e.name === name : e.name.toLowerCase() === name.toLowerCase());
  const handle = (entry, asked) => ({ kind: entry.kind, name: sensitive ? entry.name : asked,
    ...(entry.kind === "directory" ? folder(entry.children ?? [], sensitive) : {}) });
  const notFound = () => Object.assign(new Error("missing"), { name: "NotFoundError" });
  const get = (kind) => async (name) => {
    const hit = find(name);
    if (!hit.length) throw new DOMException("missing", "NotFoundError");
    if (hit[0].kind !== kind) throw new DOMException("mismatch", "TypeMismatchError");
    return handle(hit[0], name);
  };
  return {
    kind: "directory", name: "card",
    getFileHandle: get("file"), getDirectoryHandle: get("directory"),
    async *values() { for (const e of entries) yield { kind: e.kind, name: e.name }; }
  };
}

test("a folder in other casing on a case-insensitive card is found, not refused", async () => {
  const store = new BrowserCardStore(folder([{ name: "logs", kind: "directory" }, { name: "radio.cpuid", kind: "file" }]));
  assert.equal(await store.kind("LOGS"), "directory");
  assert.equal(await store.kind("RADIO.CPUID"), "file");
});

test("without an exact hit, two entries that differ only in casing are refused", async () => {
  const store = new BrowserCardStore(folder([{ name: "test.lua", kind: "file" }, { name: "TEST.lua", kind: "file" }], true));
  await assert.rejects(store.kind("Test.lua"), /Ambiguous casing/);
});

test("an exact hit does not list the folder", async () => {
  const root = folder([{ name: "logs", kind: "directory" }]);
  let listed = 0;
  const values = root.values;
  root.values = function () { listed++; return values.call(this); };
  assert.equal(await new BrowserCardStore(root).kind("LOGS"), "directory");
  assert.equal(listed, 0);
});

// A writable folder tree whose file handles can move(), as Chromium's do. `moveFault` decides
// how a move fails: "before" rejects without renaming, "after" renames and then rejects (as a
// card that goes away after the rename took effect can make it look).
// `unsettled` makes the card refuse the first N accesses to a file after it was written, with the
// DOMException Chromium raises for a failed file call (InvalidStateError, or `unsettledError`),
// at `unsettledOn`: "getFile" (default), "getFileHandle", "move" or "removeEntry"; `only` limits it to
// matching file names. `closeFailures` refuses that many write() closes. `failures` counts every refusal.
function card() {
  const state = { moveFault: null, unsettled: 0, unsettledOn: "getFile", unsettledError: "InvalidStateError", failures: 0, only: null, closeFailures: 0 };
  const dir = (name) => ({ kind: "directory", name, entries: new Map() });
  const root = dir("card");
  const refuse = (where, entry) => {
    if (state.unsettledOn !== where || !entry?.unsettled || (state.only && !state.only.test(entry.name))) return;
    entry.unsettled--; state.failures++;
    throw new DOMException("An operation that depends on state cached in an interface object was made but the state had changed since it was read from disk.", state.unsettledError);
  };
  const fileHandle = (parentDir, entry) => ({
    kind: "file", get name() { return entry.name; },
    async getFile() { refuse("getFile", entry); return { size: entry.data.length, arrayBuffer: async () => entry.data.slice().buffer }; },
    async createWritable() {
      let data = new Uint8Array(0);
      return { async write(buffer) { data = new Uint8Array(buffer); },
        async close() {
          if (state.closeFailures > 0) { state.closeFailures--; state.failures++; throw new DOMException("failed", "InvalidStateError"); }
          entry.data = data; entry.unsettled = state.unsettled;
        }, async abort() {} };
    },
    async move(target, name) {
      refuse("move", entry);
      if (state.moveFault === "before") throw new DOMException("refused", "NotAllowedError");
      if (parentDir.entries.get(entry.name.toLowerCase()) !== entry) throw new DOMException("gone", "NotFoundError");
      parentDir.entries.delete(entry.name.toLowerCase());
      entry.name = name;
      target.raw.entries.set(name.toLowerCase(), entry);
      parentDir = target.raw;
      if (state.moveFault === "after") throw new DOMException("the card went away", "InvalidStateError");
    }
  });
  const handle = (raw) => ({
    kind: "directory", name: raw.name, raw,
    async getFileHandle(name, options = {}) {
      let entry = raw.entries.get(name.toLowerCase());
      if (!entry && options.create) raw.entries.set(name.toLowerCase(), entry = { kind: "file", name, data: new Uint8Array(0) });
      if (!entry) throw new DOMException("missing", "NotFoundError");
      if (entry.kind !== "file") throw new DOMException("mismatch", "TypeMismatchError");
      refuse("getFileHandle", entry);
      return fileHandle(raw, entry);
    },
    async getDirectoryHandle(name, options = {}) {
      let entry = raw.entries.get(name.toLowerCase());
      if (!entry && options.create) raw.entries.set(name.toLowerCase(), entry = dir(name));
      if (!entry) throw new DOMException("missing", "NotFoundError");
      if (entry.kind !== "directory") throw new DOMException("mismatch", "TypeMismatchError");
      return handle(entry);
    },
    async removeEntry(name) { refuse("removeEntry", raw.entries.get(name.toLowerCase())); raw.entries.delete(name.toLowerCase()); },
    async *values() { for (const entry of raw.entries.values()) yield entry.kind === "file" ? fileHandle(raw, entry) : handle(entry); }
  });
  return { root: handle(root), state };
}
const bytes = (text) => new TextEncoder().encode(text);
const text = async (store, path) => { const data = await store.read(path); return data && new TextDecoder().decode(data); };

test("move() renames a file into place and replaces the file there", async () => {
  const { root } = card();
  const store = new BrowserCardStore(root);
  await store.write("GRUPDATE/staging/SCRIPTS/a.lua", bytes("new"));
  await store.write("SCRIPTS/a.lua", bytes("old"));
  await store.move("GRUPDATE/staging/SCRIPTS/a.lua", "SCRIPTS/a.lua");
  assert.equal(await text(store, "SCRIPTS/a.lua"), "new");
  assert.equal(await store.kind("GRUPDATE/staging/SCRIPTS/a.lua"), null);
});

test("a move that took effect before it failed does not remove the moved file", async () => {
  const { root, state } = card();
  const store = new BrowserCardStore(root);
  await store.write("GRUPDATE/staging/SCRIPTS/a.lua", bytes("new"));
  await store.write("SCRIPTS/a.lua", bytes("old"));
  state.moveFault = "after";
  await store.move("GRUPDATE/staging/SCRIPTS/a.lua", "SCRIPTS/a.lua").catch(() => {});
  assert.equal(await text(store, "SCRIPTS/a.lua"), "new", "the only copy is kept");
});

test("a move that did not take place keeps the staged copy", async () => {
  const { root, state } = card();
  const store = new BrowserCardStore(root);
  await store.write("GRUPDATE/staging/SCRIPTS/a.lua", bytes("new"));
  await store.write("SCRIPTS/a.lua", bytes("old"));
  state.moveFault = "before";
  await assert.rejects(store.move("GRUPDATE/staging/SCRIPTS/a.lua", "SCRIPTS/a.lua"));
  assert.equal(await text(store, "GRUPDATE/staging/SCRIPTS/a.lua"), "new");
});

// A FAT card refusing a file call with InvalidStateError for a moment after the file was written:
// the store tries again up to three times, from a fresh lookup each time, and says so.
const notes = [];
const quick = () => { notes.length = 0; setRetryPauses([0, 0, 0]); setTraceSink((line) => notes.push(line)); };
const retries = () => notes.filter((line) => line.startsWith("Retrying "));
test.afterEach(() => { setRetryPauses([100, 300, 1000]); setTraceSink(null); setVerbose(false); });

for (const [count, outcome] of [ [1, "read"], [3, "read"], [4, "fails"] ]) {
  test("a file refused " + count + " time(s) after it was written: " + (outcome === "read" ? "read on a retry" : "the error stands after three retries"), async () => {
    quick();
    const { root, state } = card();
    const store = new BrowserCardStore(root);
    state.unsettled = count;
    await store.write("SCRIPTS/a.lua", bytes("new"));
    if (outcome === "read") assert.equal(await text(store, "SCRIPTS/a.lua"), "new");
    else await assert.rejects(store.read("SCRIPTS/a.lua"), { name: "InvalidStateError", message: /state cached in an interface object/ });
    assert.equal(state.failures, Math.min(count, 4));
    assert.deepEqual(retries(), Array.from({ length: Math.min(count, 3) }, (_, i) =>
      "Retrying read SCRIPTS/a.lua: Chrome refused it with InvalidStateError (attempt " + (i + 1) + " of 3)"));
  });
}

test("the retries wait 100, 300 and 1000 ms and the debug log names each with its timing", async () => {
  notes.length = 0; setTraceSink((line) => notes.push(line)); setVerbose(true);
  const { root, state } = card();
  const store = new BrowserCardStore(root);
  state.unsettled = 3;
  await store.write("SCRIPTS/a.lua", bytes("new"));
  const start = performance.now();
  assert.equal(await text(store, "SCRIPTS/a.lua"), "new");
  assert.ok(performance.now() - start >= 1350, "paused " + Math.round(performance.now() - start) + " ms");
  const timed = notes.filter((line) => line.startsWith("retry read SCRIPTS/a.lua: "));
  assert.deepEqual(timed.map((line) => line.replace(/after \d+ ms/, "after N ms")), [100, 300, 1000].map((ms) =>
    "retry read SCRIPTS/a.lua: InvalidStateError after N ms, next attempt in " + ms + " ms"));
  assert.ok(notes.some((line) => /^read SCRIPTS\/a\.lua \| failed after \d+ ms: InvalidStateError$/.test(line)), notes.join("\n"));
});

test("the size, the lookup, a move and a removal refused after a write are tried again", async () => {
  for (const on of ["getFile", "getFileHandle", "move", "removeEntry"]) {
    quick();
    const { root, state } = card();
    const store = new BrowserCardStore(root);
    state.unsettledOn = on; state.unsettled = 2;
    await store.write("GRUPDATE/staging/SCRIPTS/a.lua", bytes("new"));
    if (on === "getFile") assert.equal(await store.size("GRUPDATE/staging/SCRIPTS/a.lua"), 3);
    if (on === "getFileHandle") assert.equal(await store.kind("GRUPDATE/staging/SCRIPTS/a.lua"), "file");
    if (on === "move") {
      await store.move("GRUPDATE/staging/SCRIPTS/a.lua", "SCRIPTS/a.lua");
      assert.equal(await text(store, "SCRIPTS/a.lua"), "new");
    }
    if (on === "removeEntry") {
      await store.remove("GRUPDATE/staging/SCRIPTS/a.lua");
      assert.equal(await store.kind("GRUPDATE/staging/SCRIPTS/a.lua"), null);
    }
    assert.equal(state.failures, 2, on);
    assert.equal(retries().length, 2, on + ": " + notes.join("\n"));
  }
});

test("a write whose close is refused is written again; after three retries a new file is not left behind", async () => {
  quick();
  const { root, state } = card();
  const store = new BrowserCardStore(root);
  state.closeFailures = 3;
  await store.write("SCRIPTS/a.lua", bytes("new"));
  assert.equal(await text(store, "SCRIPTS/a.lua"), "new");
  assert.equal(retries().length, 3);
  state.closeFailures = 4;
  await assert.rejects(store.write("SCRIPTS/b.lua", bytes("new")), { name: "InvalidStateError" });
  assert.equal(await store.kind("SCRIPTS/b.lua"), null);
});

test("a move whose staged file the card refuses to look up is tried again", async () => {
  quick();
  const { root, state } = card();
  const store = new BrowserCardStore(root);
  state.unsettledOn = "getFileHandle"; state.unsettled = 2;
  await store.write("GRUPDATE/staging/SCRIPTS/a.lua", bytes("new"));
  await store.move("GRUPDATE/staging/SCRIPTS/a.lua", "SCRIPTS/a.lua");
  assert.equal(state.failures, 2, "the move's lookup and the check before the retry");
  assert.equal(retries().length, 1);
  assert.equal(await text(store, "SCRIPTS/a.lua"), "new");
});

test("a move that took effect before it was refused is not repeated", async () => {
  quick();
  const { root, state } = card();
  const store = new BrowserCardStore(root);
  await store.write("GRUPDATE/staging/SCRIPTS/a.lua", bytes("new"));
  state.moveFault = "after";
  await assert.rejects(store.move("GRUPDATE/staging/SCRIPTS/a.lua", "SCRIPTS/a.lua"), { name: "InvalidStateError" });
  assert.equal(retries().length, 0);
  assert.equal(await text(store, "SCRIPTS/a.lua"), "new");
});

test("no other DOMException is retried", async () => {
  for (const name of ["NotReadableError", "NotAllowedError", "NoModificationAllowedError", "AbortError"]) {
    quick();
    const { root, state } = card();
    const store = new BrowserCardStore(root);
    state.unsettled = 1; state.unsettledError = name;
    await store.write("SCRIPTS/a.lua", bytes("new"));
    await assert.rejects(store.read("SCRIPTS/a.lua"), { name });
    assert.equal(state.failures, 1, name);
    assert.equal(retries().length, 0, name);
  }
});

// The whole installation on such a card: every file refused once after each write (staging write,
// read-back, move, verify in place) completes; refused four times, it stops and Resume finishes it.
class SettlingCard extends BrowserCardStore {
  constructor() { const { root, state } = card(); super(root); this.state = state; }
  put(path, content) { return this.write(path, bytes(content)); }
}
test("an installation on a card that refuses each file once after it was written completes", async () => {
  const { installPackage } = await import("../dist/app/transaction.js");
  const { edgetxCard, localRelease, scriptsFiles, zipFiles } = await import("./fixtures.mjs");
  quick();
  const store = await edgetxCard(SettlingCard);
  const archive = zipFiles(scriptsFiles);
  store.state.unsettled = 1;
  await installPackage(store, localRelease("lua-scripts", archive), archive);
  assert.equal(await text(store, "SCRIPTS/GR/MSP/feature.lua"), "new code");
  assert.equal(await store.kind("GRUPDATE"), null);
  assert.ok(store.state.failures > 0 && retries().length === store.state.failures, notes.join("\n"));
});

test("a file refused four times stops the installation; Resume finishes it", async () => {
  const { installPackage, resumeInstallation, pendingTransaction } = await import("../dist/app/transaction.js");
  const { edgetxCard, localRelease, scriptsFiles, zipFiles } = await import("./fixtures.mjs");
  quick();
  const store = await edgetxCard(SettlingCard);
  const archive = zipFiles(scriptsFiles);
  store.state.unsettled = 4; store.state.only = /^plane\.png$/i;
  const files = { ...scriptsFiles, "SCRIPTS/GR/LCD/gfx/plane.png": "image" };
  const zip = zipFiles(files);
  await assert.rejects(installPackage(store, localRelease("lua-scripts", zip), zip), { name: "InvalidStateError" });
  assert.ok(await pendingTransaction(store), "the journal is kept");
  store.state.unsettled = 0;
  await resumeInstallation(store, zip);
  assert.equal(await text(store, "SCRIPTS/GR/LCD/gfx/plane.png"), "image");
  assert.equal(await store.kind("GRUPDATE"), null);
  void archive;
});
