import assert from "node:assert/strict";
import { test } from "node:test";
import { BrowserCardStore, setRetryPauses } from "../dist/app/browser-store.js";
import { recognise } from "../dist/app/recognise.js";
import { UpdaterService } from "../dist/app/service.js";
import { Cancelled } from "../dist/app/store.js";
import { installPackage } from "../dist/app/transaction.js";
import { countingCard, countingRoot, fieldCardFiles, fieldEthosFiles, localRelease, zipFiles } from "./fixtures.mjs";

// How many calls a recognition and an installation make to the card. On a radio's USB storage, and
// through Android's storage access above all, each call costs (a tester's run on an Android tablet:
// opening SCRIPTS took 11 s each time, a lookup of SCRIPTS as a file 100 s before it failed with
// TypeMismatchError, a listing of the card root 14 ms). The numbers before are those of 0.1.5 on the
// same cards, measured with these fixtures; the tests hold the new numbers, never a timing.

const fieldScripts = Object.fromEntries(Object.entries(fieldCardFiles).filter(([path]) =>
  /^(SCRIPTS\/GR\/|SCRIPTS\/TOOLS\/gr\.lua$|SCRIPTS\/FUNCTIONS\/grbg\.lua$|WIDGETS\/Gr(Stats|Tool)\/)/.test(path)));

test("an EdgeTX card is recognised from two listings and two reads, with no Ethos marker probed", async () => {
  const card = await countingCard(fieldCardFiles);
  const info = await recognise(card);
  assert.equal(info.system, "EdgeTX");
  assert.equal(info.board, "tx15");
  assert.equal(info.firmware, "2.12.6");
  assert.deepEqual(info.packages, [{ id: "lua-scripts", version: "0.0.46", language: "all", build: null }]);
  assert.deepEqual(info.leftovers, []);
  assert.equal(info.storage, null);
  assert.deepEqual(card.calls, { kind: 0, list: 2, read: 2, size: 0 });
});

test("an Ethos card is recognised from three listings and one read (0.1.5: 19 calls)", async () => {
  const card = await countingCard(fieldEthosFiles);
  const info = await recognise(card);
  assert.equal(info.system, "Ethos");
  assert.equal(info.storage, "sdcard");
  assert.deepEqual(info.packages, [{ id: "ethos-suite", layout: "scripts/grsuite", version: "2.3.0", language: "en", build: null }]);
  assert.deepEqual(card.calls, { kind: 0, list: 3, read: 1, size: 0 });
});

const { "SCRIPTS/GR/gr.lua": _named, ...withoutScripts } = fieldCardFiles;

test("the Lua Scripts' version is read from gr.lua; a SCRIPTS/GR without one is left over", async () => {
  for (const [text, version] of [['luaVersion = "0.0.47"', "0.0.47"], ['luaVersion = "2.3.0"', null], ["gr = {}", null], ["", null]]) {
    const card = await countingCard({ ...fieldCardFiles, "SCRIPTS/GR/gr.lua": text });
    const info = await recognise(card);
    assert.deepEqual(info.packages, [{ id: "lua-scripts", version, language: "all", build: null }], text);
    assert.deepEqual(info.leftovers, []);
    assert.deepEqual(card.calls, { kind: 0, list: 2, read: 2, size: 0 });
  }
  const info = await recognise(await countingCard(withoutScripts));
  assert.equal(info.packages.some((entry) => entry.id === "lua-scripts"), false);
  assert.deepEqual(info.leftovers, ["SCRIPTS/GR"], "a folder without gr.lua is no installation");
});

test("Ethos 2.1 names its version as config.Version, read from the same file", async () => {
  const card = await countingCard({ ...fieldEthosFiles, "scripts/grsuite/main.lua": 'config.Version = "2.1.0-RC2"   -- version number' });
  assert.equal((await recognise(card)).packages[0].version, "2.1.0-RC2");
  assert.deepEqual(card.calls, { kind: 0, list: 3, read: 1, size: 0 });
});

// What describes a package must not stop the recognition: after it comes the search for an unfinished
// installation. A file that is there and cannot be read still says that the package is there; a folder
// of that name says nothing.
const described = [
  // [files, path, what the card is taken for when it cannot be read, and when it is a folder]: package, version, language, build
  [fieldCardFiles, "SCRIPTS/GR/gr.lua", ["lua-scripts", null, "all", null], null],
  [fieldEthosFiles, "scripts/grsuite/main.lua", ["ethos-suite", null, "en", null], null]
];
const leftover = { "lua-scripts": "SCRIPTS/GR", "ethos-suite": "scripts/grsuite" };
const taken = (info, id) => { const found = info.packages.find((entry) => entry.id === id); return found ? [found.id, found.version, found.language, found.build, ...(found.uncertain ? ["uncertain"] : [])] : null; };

for (const [files, path, unreadable, folder, id = unreadable[0]] of described) test("recognition goes on without " + path, async () => {
  const card = await countingCard(files), plain = card.read.bind(card), lookup = card.kind.bind(card);
  card.read = async (name) => { if (name === path) throw new DOMException("not readable", "NotReadableError"); return plain(name); };
  assert.deepEqual(taken(await recognise(card), id), unreadable, "there, but not readable");
  // The card is pulled out during that read: from then on nothing is found on it, or no lookup works.
  for (const lost of [() => null, () => { throw new DOMException("gone", "NotReadableError"); }]) {
    let gone = false;
    card.read = async (name) => { if (name === path) { gone = true; throw new DOMException("gone", "NotReadableError"); } return gone ? lost() : plain(name); };
    card.kind = async (name) => gone ? lost() : lookup(name);
    await assert.rejects(recognise(card), { name: "NotReadableError" });
  }
  card.kind = lookup;
  card.read = async (name) => { if (name === path) throw new Cancelled("Checking the card", false); return plain(name); };
  await assert.rejects(recognise(card), Cancelled, "Cancel stops there");
  // A folder of that name, through the browser's own store.
  const { [path]: _file, ...others } = files;
  const info = await recognise(new BrowserCardStore(countingRoot({ ...others, [path + "/own.txt"]: "the pilot's" }).root));
  assert.deepEqual(taken(info, id), folder, "a folder of that name");
  if (!folder) assert(info.leftovers.includes(leftover[id]), "named as left over, not as installed");
});

test("whether a file is still there is asked of the card, not of the folder handle opened before", async () => {
  const entry = "SCRIPTS/GR/gr.lua", { "RADIO/radio.yml": _radio, [entry]: text, ...others } = fieldCardFiles;
  const read = async (files, pulled) => {
    let folder;
    const { root } = countingRoot(files, { onRead: (name) => {
      if (name !== "gr.lua") return;
      if (pulled) void folder.removeEntry(name);
      throw new DOMException("not readable", "NotReadableError");
    } });
    folder = await (await root.getDirectoryHandle("SCRIPTS")).getDirectoryHandle("GR");
    return recognise(new BrowserCardStore(root));
  };
  // A card known by its folders alone, without RADIO/radio.yml: gr.lua cannot be read, the rest is.
  assert.deepEqual(taken(await read({ ...others, [entry]: text }, false), "lua-scripts"), ["lua-scripts", null, "all", null]);
  await assert.rejects(read({ ...others, [entry]: text }, true), { name: "NotReadableError" });
});

test("an Ethos suite whose audio folder cannot be listed has an uncertain language", async () => {
  const card = await countingCard(fieldEthosFiles), plain = card.list.bind(card);
  card.list = async (path) => { if (path === "scripts/grsuite/audio") throw new DOMException("not readable", "NotReadableError"); return plain(path); };
  assert.deepEqual(taken(await recognise(card), "ethos-suite"), ["ethos-suite", "2.3.0", null, null, "uncertain"]);
});

test("an Ethos suite whose audio folder is a file names no language", async () => {
  const { "scripts/grsuite/audio/en/beep.wav": _beep, ...others } = fieldEthosFiles;
  const info = await recognise(new BrowserCardStore(countingRoot({ ...others, "scripts/grsuite/audio": "a file" }).root));
  assert.deepEqual(taken(info, "ethos-suite"), ["ethos-suite", "2.3.0", null, null]);
});

test("an unfinished installation is found on a card whose gr.lua cannot be read", async () => {
  const files = { ...fieldCardFiles };
  const { root } = countingRoot(files, { onRead: (name) => { if (unreadable && name === "gr.lua") throw new DOMException("not readable", "NotReadableError"); } });
  let unreadable = false;
  const zip = zipFiles(fieldScripts), stop = new Error("interrupted");
  await assert.rejects(installPackage(new BrowserCardStore(root), localRelease("lua-scripts", zip, "0.0.46"), zip,
    ({ journal }) => { if (journal === "staging") throw stop; }), stop);
  unreadable = true;
  const before = globalThis.window;
  globalThis.window = { showDirectoryPicker: async () => root };
  try {
    const session = await new UpdaterService().select();
    assert.equal(session.pending?.phase, "staging");
    assert.equal(session.card.packages.find((entry) => entry.id === "lua-scripts").version, null);
  } finally { if (before === undefined) delete globalThis.window; else globalThis.window = before; }
});

test("through the browser, recognition opens 3 folders on EdgeTX, 3 on Ethos, and never a folder as a file", async () => {
  for (const [files, opened] of [ [fieldCardFiles, 3], [fieldEthosFiles, 3] ]) {
    const { root, counts } = countingRoot(files);
    await recognise(new BrowserCardStore(root));
    assert.equal(counts.getDirectoryHandle, opened, "folders opened");
    assert.equal(counts.mismatch, 0);
  }
});

test("an installation opens each folder once per walk it needs, and nothing as the wrong kind", async () => {
  const zip = zipFiles(fieldScripts), release = localRelease("lua-scripts", zip, "0.0.46");
  const { root, counts } = countingRoot(fieldCardFiles);
  let phase = "", compared = 0, before = 0;
  await installPackage(new BrowserCardStore(root), release, zip, (progress) => {
    if (progress.phase === phase) return;
    if (phase === "Comparing with the card") compared = counts.getDirectoryHandle - before;
    phase = progress.phase; before = counts.getDirectoryHandle;
  });
  // The numbers of this package on this card: a change that opens more folders shows here.
  assert.equal(compared, 2);
  assert.equal(counts.getDirectoryHandle, 36);
  assert.equal(counts.mismatch, 0);
});

test("before an installation the card is checked once, from the root listing and RADIO/radio.yml alone", async () => {
  const card = await countingCard(fieldCardFiles);
  const zip = zipFiles(fieldScripts), release = localRelease("lua-scripts", zip, "0.0.46");
  const phases = [];
  let checked = null;
  await installPackage(card, release, zip, ({ phase, done }) => {
    if (phase === "Checking the card") { phases.push(done); if (done === 1) checked = { ...card.calls }; }
  });
  assert.deepEqual(checked, { kind: 0, list: 1, read: 1, size: 0 });
  assert.deepEqual(phases, [0, 1], "not checked again after staging");
});

test("a written file is read back through the handle that wrote it; its next read asks the card by name", async () => {
  const { root, counts } = countingRoot({ "SCRIPTS/a.lua": "old" });
  const store = new BrowserCardStore(root), bytes = new TextEncoder().encode("new");
  const text = async (path) => new TextDecoder().decode(await store.read(path));
  await store.operation(async () => {
    await store.write("SCRIPTS/a.lua", bytes);
    const opened = counts.getFileHandle;
    assert.equal(await text("SCRIPTS/a.lua"), "new");
    assert.equal(counts.getFileHandle, opened, "read back without a lookup");
    assert.equal(await text("SCRIPTS/a.lua"), "new");
    assert.equal(counts.getFileHandle, opened + 1, "looked up by its name");
    await store.write("GRUPDATE/staging/SCRIPTS/b.lua", bytes);
    const staged = counts.getFileHandle;
    await store.read("GRUPDATE/staging/SCRIPTS/b.lua");
    await store.move("GRUPDATE/staging/SCRIPTS/b.lua", "SCRIPTS/b.lua");
    assert(counts.getFileHandle <= staged + 1, "a staged file is moved through the same handle");
    assert.equal(await text("SCRIPTS/b.lua"), "new");
    assert.equal(await store.read("GRUPDATE/staging/SCRIPTS/b.lua"), null);
  });
});

test("a file moved under another casing of its name is not answered from the handle that wrote it", async () => {
  const { root } = countingRoot({ "SCRIPTS/x.lua": "x" });
  const store = new BrowserCardStore(root);
  await store.operation(async () => {
    await store.write("GRUPDATE/staging/a.lua", new TextEncoder().encode("new"));
    await store.move("grupdate/STAGING/A.lua", "SCRIPTS/a.lua");
    assert.equal(await store.kind("GRUPDATE/staging/a.lua"), null);
    assert.equal(await store.size("GRUPDATE/staging/a.lua"), null);
    assert.equal(await store.kind("SCRIPTS/a.lua"), "file");
  });
});

test("a move to another name leaves the kept listing right, and a listed file is removed without opening it", async () => {
  const { root, counts } = countingRoot({ "SCRIPTS/a.lua": "a", "SCRIPTS/x.luac": "x" });
  const store = new BrowserCardStore(root);
  await store.operation(async () => {
    await store.list("SCRIPTS");
    await store.move("SCRIPTS/a.lua", "SCRIPTS/b.lua");
    assert.equal(await store.kind("SCRIPTS/a.lua"), null);
    assert.equal(await store.kind("SCRIPTS/b.lua"), "file");
    const opened = counts.getFileHandle;
    await store.remove("SCRIPTS/x.luac");
    assert.equal(counts.getFileHandle, opened);
    assert.deepEqual((await store.list("SCRIPTS")).map((entry) => entry.name), ["b.lua"]);
  });
});

test("removing files leaves the folder's listing usable: it is read from the card once", async () => {
  const { root, counts } = countingRoot({ "SCRIPTS/a.luac": "a", "SCRIPTS/b.luac": "b", "SCRIPTS/c.lua": "c" });
  const store = new BrowserCardStore(root);
  await store.operation(async () => {
    assert.equal((await store.list("SCRIPTS")).length, 3);
    await store.remove("SCRIPTS/a.luac"); await store.remove("SCRIPTS/b.luac");
    assert.deepEqual((await store.list("SCRIPTS")).map((entry) => entry.name), ["c.lua"]);
    assert.equal(await store.kind("SCRIPTS/a.luac"), null);
  });
  assert.equal(counts.values, 1);
});

test("creating, writing and moving files keeps the folder's listing current: it is read from the card once", async () => {
  const { root, counts } = countingRoot({ "SCRIPTS/a.lua": "a", "GRUPDATE/staging/b.lua": "b", "GRUPDATE/staging/a.lua": "newer" });
  const store = new BrowserCardStore(root), bytes = new TextEncoder().encode("x");
  await store.operation(async () => {
    assert.equal((await store.list("SCRIPTS")).length, 1);
    assert.equal((await store.list("GRUPDATE/staging")).length, 2);
    for (let i = 0; i < 20; i++) await store.write("SCRIPTS/new" + i + ".lua", bytes);
    await store.write("SCRIPTS/sub/c.lua", bytes);
    await store.move("GRUPDATE/staging/b.lua", "SCRIPTS/b.lua");
    await store.move("GRUPDATE/staging/a.lua", "SCRIPTS/a.lua");
    const kept = (await store.list("SCRIPTS")).map((entry) => entry.kind + " " + entry.name).sort();
    assert.deepEqual(await store.list("GRUPDATE/staging"), []);
    const before = counts.values;
    const card = (await new BrowserCardStore(root).list("SCRIPTS")).map((entry) => entry.kind + " " + entry.name).sort();
    assert.deepEqual(kept, card, "the kept listing is what the card holds");
    assert(before <= 3, "SCRIPTS and staging once each, and the new folder: " + before);
  });
});

test("after a failed move both folders are read from the card again", async () => {
  const { root } = countingRoot({ "SCRIPTS/a.lua": "a", "GRUPDATE/staging/b.lua": "b" });
  const store = new BrowserCardStore({ ...root, async getDirectoryHandle(name, options) {
    const dir = await root.getDirectoryHandle(name, options);
    if (name !== "GRUPDATE") return dir;
    return { ...dir, async getDirectoryHandle(inner, more) {
      const staging = await dir.getDirectoryHandle(inner, more);
      return { ...staging, async getFileHandle(file, opts) {
        // The rename takes effect and then reports a failure, as a card can.
        const handle = await staging.getFileHandle(file, opts), move = handle.move.bind(handle);
        return { ...handle, name: file, async move(target, to) { await move(target, to); throw new Error("reported as failed"); } };
      } };
    } };
  } });
  await store.operation(async () => {
    await store.list("SCRIPTS"); await store.list("GRUPDATE/staging");
    await assert.rejects(store.move("GRUPDATE/staging/b.lua", "SCRIPTS/b.lua"), /reported as failed/);
    assert.equal(await store.kind("SCRIPTS/b.lua"), "file");
    assert.equal(await store.kind("GRUPDATE/staging/b.lua"), null);
  });
});

test("a name removed in another casing while its folder is being listed is gone from the kept listing", async () => {
  const { root } = countingRoot({ "SCRIPTS/Main.luac": "a", "SCRIPTS/c.lua": "c" });
  // As in Chrome on a card that ignores casing: a handle opened by name carries the asked-for name.
  const asked = { ...root, async getDirectoryHandle(name, options) {
    const dir = await root.getDirectoryHandle(name, options);
    return { ...dir, async getFileHandle(file, more) {
      const handle = { ...await dir.getFileHandle(file, more), name: file };
      await store.list("SCRIPTS"); // another worker lists the folder between this lookup and the removal
      return handle;
    } };
  } };
  const store = new BrowserCardStore(asked);
  await store.operation(async () => {
    await store.remove("SCRIPTS/main.luac");
    assert.equal(await store.kind("SCRIPTS/main.luac"), null);
    assert.deepEqual((await store.list("SCRIPTS")).map((entry) => entry.name), ["c.lua"]);
  });
});

test("a refused call drops what is known below its own root folder only", async () => {
  setRetryPauses([0]);
  try {
    const { root, counts } = countingRoot(fieldCardFiles);
    let refused = false;
    const refusing = { ...root, async getDirectoryHandle(name, options) {
      const handle = await root.getDirectoryHandle(name, options);
      return name !== "SOUNDS" ? handle : { ...handle, async getDirectoryHandle(inner, more) {
        if (!refused) { refused = true; throw new DOMException("changed", "InvalidStateError"); }
        return handle.getDirectoryHandle(inner, more);
      } };
    } };
    const store = new BrowserCardStore(refusing);
    await store.operation(async () => {
      await store.read("SCRIPTS/TOOLS/gr.lua");
      const before = counts.getDirectoryHandle;
      await store.read("SOUNDS/gr/warn.wav");
      assert(refused);
      const after = counts.getDirectoryHandle;
      await store.read("SCRIPTS/TOOLS/gr.lua");
      assert(after > before);
      assert.equal(counts.getDirectoryHandle, after, "SCRIPTS and SCRIPTS/TOOLS are still known");
    });
  } finally { setRetryPauses([100, 300, 1000]); }
});

test("parallel workers that need the same folder wait for one walk", async () => {
  const { root, counts } = countingRoot(fieldCardFiles);
  const store = new BrowserCardStore(root);
  await store.operation(async () => {
    const files = ["multibeep.wav", "warn.wav", "beep.wav"].map((name) => "SOUNDS/gr/" + name);
    await Promise.all(files.map((path) => store.read(path)));
    await Promise.all(files.map((path) => store.size(path)));
  });
  assert.equal(counts.getDirectoryHandle, 2); // SOUNDS, SOUNDS/gr
});

test("outside an operation nothing is kept: each call walks from the card root, as before", async () => {
  const { root, counts } = countingRoot(fieldCardFiles);
  const store = new BrowserCardStore(root);
  await store.read("SOUNDS/gr/warn.wav"); await store.read("SOUNDS/gr/beep.wav");
  assert.equal(counts.getDirectoryHandle, 4);
});

test("within an operation a name at the card root is answered from one listing of it", async () => {
  const { root, counts } = countingRoot(fieldCardFiles);
  const store = new BrowserCardStore(root);
  await store.operation(async () => {
    assert.equal(await store.kind("SCRIPTS"), "directory");
    assert.equal(await store.kind("GRUPDATE", "directory"), null);
    assert.equal(await store.kind("fonts.txt"), "file");
  });
  assert.deepEqual({ ...counts }, { getDirectoryHandle: 0, getFileHandle: 0, values: 1, mismatch: 0 });
});

test("a folder the caller expects is opened as a folder first", async () => {
  const { root, counts } = countingRoot(fieldCardFiles);
  assert.equal(await new BrowserCardStore(root).kind("SCRIPTS/TOOLS", "directory"), "directory");
  assert.equal(counts.mismatch, 0);
  assert.equal(await new BrowserCardStore(root).kind("SCRIPTS/TOOLS"), "directory");
  assert.equal(counts.mismatch, 1); // without the hint a name is tried as a file first, as before
});

test("our own removal of a folder drops its handles: writing there again creates it afresh", async () => {
  const { root } = countingRoot(fieldCardFiles);
  const store = new BrowserCardStore(root);
  const bytes = new TextEncoder().encode("x");
  await store.operation(async () => {
    await store.write("GRUPDATE/staging/SCRIPTS/a.lua", bytes);
    assert.equal(await store.kind("GRUPDATE/staging/SCRIPTS", "directory"), "directory");
    let removed = 0;
    await store.removeTree("GRUPDATE/staging", () => removed++);
    assert.equal(removed, 1);
    assert.equal(await store.kind("GRUPDATE/staging", "directory"), null);
    assert.deepEqual(await store.list("GRUPDATE"), []);
    await store.write("GRUPDATE/staging/SCRIPTS/a.lua", bytes);
    assert.equal(await store.kind("GRUPDATE/staging/SCRIPTS/a.lua"), "file");
    await store.remove("GRUPDATE/staging/SCRIPTS/a.lua");
    assert.deepEqual(await store.list("GRUPDATE/staging/SCRIPTS"), []);
  });
});

test("on a case-sensitive card two folders that differ in casing are never taken for each other", async () => {
  const { root } = countingRoot({ "SCRIPTS/x.lua": "upper", "scripts/x.lua": "lower", "scripts/y.lua": "only lower" }, { sensitive: true });
  const store = new BrowserCardStore(root);
  const text = async (path) => new TextDecoder().decode(await store.read(path));
  await store.operation(async () => {
    assert.equal(await text("SCRIPTS/x.lua"), "upper");
    assert.equal(await text("scripts/x.lua"), "lower");
    assert.equal((await store.list("SCRIPTS")).length, 1);
    assert.equal((await store.list("scripts")).length, 2);
    assert.equal(await store.kind("SCRIPTS/y.lua"), null);
    await store.remove("scripts/x.lua");
    assert.equal(await text("SCRIPTS/x.lua"), "upper");
    assert.equal(await store.kind("scripts/x.lua"), null);
  });
});

test("a change through one casing drops the listing kept under another", async () => {
  const { root } = countingRoot({ "SCRIPTS/x.lua": "x" });
  const store = new BrowserCardStore(root);
  await store.operation(async () => {
    assert.equal((await store.list("scripts")).length, 1);
    await store.write("SCRIPTS/new.lua", new TextEncoder().encode("n"));
    assert.equal((await store.list("scripts")).length, 2);
    await store.remove("SCRIPTS/new.lua");
    assert.equal((await store.list("scripts")).length, 1);
  });
});

test("a kept folder handle the card no longer knows is walked again once from the card root", async () => {
  const { root, removeBehind } = countingRoot(fieldCardFiles);
  const store = new BrowserCardStore(root);
  await store.operation(async () => {
    assert.equal((await store.list("SOUNDS/gr")).length, 4);
    removeBehind("SOUNDS/gr");
    // Listing it again uses the kept listing; writing into it walks again and creates the folder.
    await store.write("SOUNDS/gr/new.wav", new TextEncoder().encode("new"));
    assert.equal(await store.kind("SOUNDS/gr/new.wav"), "file");
    assert.deepEqual((await store.list("SOUNDS/gr")).map((entry) => entry.name), ["new.wav"]);
  });
});

test("a retry after InvalidStateError walks from the card root again", async () => {
  setRetryPauses([0]);
  try {
    const { root, counts } = countingRoot(fieldCardFiles);
    // The first file lookup in SOUNDS/gr is refused once, as Chrome refuses a call on a FAT card.
    let refused = false;
    const refusing = (handle, path) => ({ ...handle,
      async getDirectoryHandle(name, options) { return refusing(await handle.getDirectoryHandle(name, options), path ? path + "/" + name : name); },
      async getFileHandle(name, options) {
        if (path === "SOUNDS/gr" && !refused) { refused = true; throw new DOMException("changed", "InvalidStateError"); }
        return handle.getFileHandle(name, options);
      } });
    const store = new BrowserCardStore(refusing(root, ""));
    await store.operation(async () => {
      assert.equal(new TextDecoder().decode(await store.read("SOUNDS/gr/warn.wav")), "warn");
    });
    assert(refused);
    assert.equal(counts.getDirectoryHandle, 4, "SOUNDS and SOUNDS/gr opened by the first attempt and again by the retry");
  } finally { setRetryPauses([100, 300, 1000]); }
});
