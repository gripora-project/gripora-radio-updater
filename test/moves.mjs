import assert from "node:assert/strict";
import { test } from "node:test";
import { installPackage, resumeInstallation, cancelInstallation, pendingTransaction } from "../dist/app/transaction.js";
import { setTraceSink } from "../dist/app/trace.js";
import { MemoryCard, MovingCard, zipFiles, localRelease, luaFiles, edgetxCard } from "./fixtures.mjs";

// Staged files are moved into place where the store can rename, files the card already holds are
// left alone, and the temporary files are removed with progress; every interruption still resumes
// or cancels as before. The other tests in test/central.mjs run on a card without move (copying).
const files = { ...luaFiles };
for (let i = 0; i < 8; i++) files["SCRIPTS/GR/MSP/module" + i + ".lua"] = "module " + i;
const zip = zipFiles(files), release = localRelease("lua-scripts", zip);
const ENTRIES = ["SCRIPTS/TOOLS/gr.lua", "SCRIPTS/FUNCTIONS/grbg.lua", "WIDGETS/GrStats/main.lua", "WIDGETS/GrTool/main.lua"];
const PROTECTED = "SCRIPTS/GR/settings.lua";
const code = Object.keys(files).filter((path) => !ENTRIES.includes(path) && path !== PROTECTED);
const STAGING = "GRUPDATE/staging/";

async function assertInstalled(card) {
  for (const path of [...code, ...ENTRIES]) assert.equal(await card.text(path), files[path], path);
  assert.equal(await card.text(PROTECTED), "pilot settings");
  assert.equal(await pendingTransaction(card), null);
  assert.equal(await card.kind("GRUPDATE"), null);
}
// Package content written to the card: not the journal, the space probe, nor the 1-byte check whether moving works.
const contentWrites = (card) => card.operations.filter(([op, path]) => op === "write" && !path.startsWith("GRUPDATE/transaction.json") &&
  path !== "GRUPDATE/reserve.bin" && !path.startsWith("GRUPDATE/native-writes/move-check/"));

test("code is renamed from staging, entry files are copied, staging goes with progress", async () => {
  const card = await edgetxCard(MovingCard);
  const events = [];
  await installPackage(card, release, zip, (event) => events.push(event));
  await assertInstalled(card);
  const moved = card.operations.filter(([op, path]) => op === "move" && !path.includes("move-check")).map(([, path]) => path);
  assert.deepEqual(moved.sort(), [...code].sort());
  assert.deepEqual(contentWrites(card).filter(([, path]) => !path.startsWith(STAGING)).map(([, path]) => path).sort(), [...ENTRIES].sort());
  // Moving needs no space, but the entry files are copied: only their space is probed.
  assert.equal(card.probed, ENTRIES.reduce((sum, path) => sum + Buffer.byteLength(files[path]), 0), "the probe covers the entry copies");
  const phases = [...new Set(events.map((event) => event.phase))];
  assert(phases.indexOf("Verifying installation") < phases.indexOf("Removing temporary files"), "every file is still verified in place");
  const removal = events.filter((event) => event.phase === "Removing temporary files");
  assert.equal(removal.at(-1).done, removal.at(-1).total);
  assert.equal(removal.at(-1).total, ENTRIES.length + 1, "after the moves only the staged entry copies (and the move check) are left to remove");
});

test("the entry copies are probed before the first removal, on a resume too", async () => {
  const card = await edgetxCard(MovingCard);
  await interruptAfter(card, 3);
  card.operations = []; card.probed = null;
  await resumeInstallation(card);
  await assertInstalled(card);
  const probe = card.operations.findIndex(([op, path]) => op === "write" && path === "GRUPDATE/reserve.bin");
  const firstRemoval = card.operations.findIndex(([op, path]) => op === "remove" && !path.startsWith("GRUPDATE/"));
  assert(probe >= 0 && probe < firstRemoval);
  assert.equal(card.probed, ENTRIES.reduce((sum, path) => sum + Buffer.byteLength(files[path]), 0));
});

test("a missing file is recovered from the original ZIP when one can be had", async () => {
  const card = await edgetxCard(MovingCard);
  await interruptAfter(card, 3);
  const moved = [];
  for (const path of code) if (!await card.kind(STAGING + path)) moved.push(path);
  await card.remove(moved[0]);
  await assert.rejects(resumeInstallation(card), /File verification failed/);
  let asked = 0;
  await resumeInstallation(card, undefined, () => {}, async () => { asked++; return zip; });
  assert.equal(asked, 1);
  await assertInstalled(card);
});

test("a recovered ZIP must match the journal, and is not asked for when nothing is missing", async () => {
  const card = await edgetxCard(MovingCard);
  await interruptAfter(card, 3);
  const moved = [];
  for (const path of code) if (!await card.kind(STAGING + path)) moved.push(path);
  await card.remove(moved[0]);
  await assert.rejects(resumeInstallation(card, undefined, () => {}, async () => zipFiles({ ...files, [code[0]]: "other" })), /SHA-256/);
  assert.equal((await pendingTransaction(card)).phase, "applying");
  const other = await edgetxCard(MovingCard);
  await interruptAfter(other, 3);
  await resumeInstallation(other, undefined, () => {}, async () => { throw new Error("the ZIP is not needed"); });
  await assertInstalled(other);
});

test("moved files are verified before the entries return", async () => {
  const card = await edgetxCard(MovingCard);
  const move = card.move.bind(card);
  card.move = async (from, to) => { await move(from, to); if (to === code[0]) await MemoryCard.prototype.write.call(card, to, new TextEncoder().encode("damaged")); };
  const events = [];
  await assert.rejects(installPackage(card, release, zip, (event) => events.push(event)), /File verification failed/);
  const phases = [ ...new Set(events.map((event) => event.phase)) ];
  assert(phases.includes("Verifying code and resources") && !phases.includes("Restoring entry files"));
  assert(!card.operations.some(([op, path]) => op === "write" && ENTRIES.includes(path)), "no entry restored over unverified code");
});

async function interruptAfter(card, moves, unchanged = 0) {
  // The card goes away during a move: that move and everything after it fails.
  let count = 0, removed = false;
  card.fault = (op, path) => {
    if (removed || (op === "move" && !path.includes("move-check") && ++count > moves)) { removed = true; throw new Error("Card removed during move"); }
  };
  await assert.rejects(installPackage(card, release, zip), /Card removed during move/);
  card.fault = null;
  assert.equal((await pendingTransaction(card)).phase, "applying");
  const staged = await Promise.all(code.map((path) => card.kind(STAGING + path)));
  assert.equal(staged.filter((kind) => kind === null).length, moves + unchanged, "some files in place, the rest still staged");
}

test("an interrupted move resumes without the ZIP and cannot be cancelled", async () => {
  const card = await edgetxCard(MovingCard);
  await interruptAfter(card, 3);
  await assert.rejects(cancelInstallation(card), /Resume/);
  await resumeInstallation(card);
  await assertInstalled(card);
});

test("repairing an interrupted move with the ZIP writes nothing to staging again", async () => {
  const card = await edgetxCard(MovingCard);
  await interruptAfter(card, 4);
  card.operations = [];
  await resumeInstallation(card, zip);
  await assertInstalled(card);
  assert.deepEqual(contentWrites(card).filter(([, path]) => path.startsWith(STAGING)), []);
});

test("a file damaged after its move stops the resume until the ZIP repairs it", async () => {
  const card = await edgetxCard(MovingCard);
  await interruptAfter(card, 2);
  const moved = [];
  for (const path of code) if (!await card.kind(STAGING + path)) moved.push(path);
  await card.put(moved[0], "damaged");
  await assert.rejects(resumeInstallation(card), /File verification failed/);
  await resumeInstallation(card, zip);
  await assertInstalled(card);
});

test("a damaged staged entry stops the resume before anything is removed", async () => {
  const card = await edgetxCard(MovingCard);
  // Interrupted after the entries were restored: the last journal write ("complete") fails.
  card.fault = async (op, path) => {
    if (op === "write" && path === "GRUPDATE/transaction.json" && await card.text(STAGING + ENTRIES[0]) !== null &&
        await card.text(ENTRIES[0]) === files[ENTRIES[0]] && (await card.text(path)).includes('"phase":"applying"')) {
      throw new Error("Card removed before the last journal write");
    }
  };
  await assert.rejects(installPackage(card, release, zip), /last journal write/);
  card.fault = null;
  assert.equal((await pendingTransaction(card)).phase, "applying");
  await card.put(STAGING + ENTRIES[0], "damaged");
  await assert.rejects(resumeInstallation(card), /File verification failed/);
  assert.equal(await card.text(ENTRIES[0]), files[ENTRIES[0]], "the entry in place, the only good copy, is kept");
  await resumeInstallation(card, zip);
  await assertInstalled(card);
});

test("a resume that has to copy checks the space first", async () => {
  const card = await edgetxCard(MovingCard);
  await interruptAfter(card, 3);
  card.move = async () => { throw new Error("NotSupportedError"); };
  card.operations = [];
  await resumeInstallation(card);
  await assertInstalled(card);
  const probe = card.operations.findIndex(([op, path]) => op === "write" && path === "GRUPDATE/reserve.bin");
  const firstCopy = card.operations.findIndex(([op, path]) => op === "write" && !path.startsWith("GRUPDATE/"));
  assert(probe >= 0 && probe < firstCopy, "the probe is written before the first copy");
});

test("an interrupted entry copy resumes from the staged entry", async () => {
  const card = await edgetxCard(MovingCard);
  card.fault = (op, path) => { if (op === "write" && path === ENTRIES[1]) throw new Error("Entry interruption"); };
  await assert.rejects(installPackage(card, release, zip), /Entry interruption/);
  card.fault = null;
  assert.equal(await card.text(STAGING + ENTRIES[1]), files[ENTRIES[1]]);
  await resumeInstallation(card);
  await assertInstalled(card);
});

test("a card where moving fails is found out before applying: copied, with the space probed first", async () => {
  const card = await edgetxCard(MovingCard);
  let attempts = 0;
  card.move = async () => { attempts++; throw new Error("NotSupportedError"); };
  await installPackage(card, release, zip);
  await assertInstalled(card);
  assert.equal(attempts, 1, "tried once, on the check file");
  const probe = card.operations.findIndex(([op, path]) => op === "write" && path === "GRUPDATE/reserve.bin");
  const firstRemoval = card.operations.findIndex(([op, path]) => op === "remove" && !path.startsWith("GRUPDATE/"));
  assert(probe >= 0 && probe < firstRemoval, "the probe is written before anything installed is removed");
});

test("a move that fails while applying falls back to copying, once", async () => {
  const card = await edgetxCard(MovingCard);
  const move = card.move.bind(card);
  let attempts = 0;
  card.move = async (from, to) => { if (!from.includes("move-check")) { attempts++; throw new Error("NotSupportedError"); } return move(from, to); };
  await installPackage(card, release, zip);
  await assertInstalled(card);
  assert(attempts <= 4, "not retried for every file (at most once per parallel worker): " + attempts);
});

test("a store that cannot move copies and keeps the probe", async () => {
  const card = await edgetxCard(MovingCard);
  card.canMove = () => false;
  await installPackage(card, release, zip);
  await assertInstalled(card);
  assert(!card.operations.some(([op]) => op === "move"));
  assert(card.operations.some(([op, path]) => op === "write" && path === "GRUPDATE/reserve.bin"));
});

test("the same version again writes only the entry files and names the unchanged ones", async () => {
  for (const Card of [MovingCard, MemoryCard]) {
    const card = await edgetxCard(Card);
    await installPackage(card, release, zip);
    card.operations = [];
    const events = [];
    await installPackage(card, release, zip, (event) => events.push(event));
    await assertInstalled(card);
    const written = contentWrites(card).map(([, path]) => path).filter((path) => path !== "GRUPDATE/reserve.bin");
    assert.deepEqual(written.sort(), [...ENTRIES, ...ENTRIES.map((path) => STAGING + path)].sort(), Card.name);
    assert.deepEqual(events.filter((event) => event.phase === "Unchanged files").map(({ done, total }) => [done, total]),
      [ [code.length, code.length + ENTRIES.length] ]);
  }
});

test("unchanged files are in the journal, are not staged, and a later change is repaired from the ZIP", async () => {
  const card = await edgetxCard(MovingCard);
  for (const path of code.slice(0, 3)) await card.put(path, files[path]);
  card.fault = (op, path) => { if (op === "write" && path === STAGING + code[5]) throw new Error("Stage interruption"); };
  await assert.rejects(installPackage(card, release, zip), /Stage interruption/);
  card.fault = null;
  const journal = await pendingTransaction(card);
  assert.deepEqual([...journal.unchanged].sort(), code.slice(0, 3).sort());
  assert.equal(await card.kind(STAGING + code[0]), null);
  await card.put(code[0], "edited meanwhile");
  await resumeInstallation(card, zip);
  await assertInstalled(card);
});

/** How often each path was read since `card.reads` was last cleared. */
function countReads(card) {
  const read = card.read.bind(card);
  card.reads = new Map();
  card.read = async (path) => { card.reads.set(path, (card.reads.get(path) ?? 0) + 1); return read(path); };
  return (path) => card.reads.get(path) ?? 0;
}

test("in one run an unchanged file is read once, in the final check (0.1.6: six times, 0.1.7: twice)", async () => {
  for (const Card of [MovingCard, MemoryCard]) {
    const card = await edgetxCard(Card);
    const same = code.slice(0, 5), fresh = code.slice(5);
    for (const path of same) await card.put(path, files[path]);
    const reads = countReads(card);
    await installPackage(card, release, zip);
    assert.deepEqual(same.map(reads), same.map(() => 1), Card.name);
    // Written and read back in staging, then read at its place after the last write there.
    for (const path of fresh) assert(reads(STAGING + path) >= 1 && reads(path) >= 1, path);
    if (Card === MovingCard) for (const path of fresh) assert.deepEqual([reads(STAGING + path), reads(path)], [1, 1], path);
    card.read = Object.getPrototypeOf(card).read;
    await assertInstalled(card);
  }
});

test("a resume reads every file again, whatever the interrupted run had verified", async () => {
  const card = await edgetxCard(MovingCard);
  await card.put(code[0], files[code[0]]);
  await interruptAfter(card, 3, 1);
  const reads = countReads(card);
  const phases = [];
  await resumeInstallation(card, undefined, ({ phase }) => { if (!phases.includes(phase)) phases.push(phase); });
  assert(phases.indexOf("Verifying staging") < phases.indexOf("Removing obsolete package files"), "all files are located before a removal");
  for (const path of code) assert(reads(path) >= 1, path);
  assert.equal(reads(code[0]), 2, "located, and checked at the end");
});

test("a file of the same size with other contents is replaced by the final check, before the entries return", async () => {
  for (const Card of [MovingCard, MemoryCard]) {
    const card = await edgetxCard(Card);
    await card.put(code[0], files[code[0]]);
    await card.put(code[1], files[code[1]].replace(/./g, "#"));
    const lines = [];
    card.operations = [];
    setTraceSink((line) => lines.push(line));
    try { await installPackage(card, release, zip); } finally { setTraceSink(null); }
    await assertInstalled(card);
    const writes = contentWrites(card).map(([, path]) => path);
    assert(!writes.includes(STAGING + code[1]) && !writes.includes(code[0]));
    assert(writes.indexOf(code[1]) >= 0 && writes.indexOf(code[1]) < writes.indexOf(ENTRIES[0]), "written before the entries");
    assert(lines.includes("Replaced after the check: 1 files of the same size with other contents"));
  }
});

test("the space to replace files of the same size is probed before the entry files are removed", async () => {
  const card = await edgetxCard(MovingCard);
  // Six files taken for unchanged, one with other contents: the four largest can be written at once.
  const same = code.slice(0, 6), size = (path) => Buffer.byteLength(files[path]);
  for (const path of same) await card.put(path, files[path]);
  await card.put(same[0], files[same[0]].replace(/./g, "#"));
  const entries = {};
  for (const path of ENTRIES) entries[path] = await card.text(path);
  const needed = ENTRIES.reduce((sum, path) => sum + size(path), 0) + same.map(size).sort((a, b) => b - a).slice(0, 4).reduce((sum, bytes) => sum + bytes, 0);
  card.fault = (op, path, bytes) => { if (op === "write" && path === "GRUPDATE/reserve.bin" && bytes.length >= needed) throw new Error("Card full"); };
  await assert.rejects(installPackage(card, release, zip), /Card full/);
  card.fault = null;
  for (const path of ENTRIES) assert.equal(await card.text(path), entries[path], "the installed version still starts: " + path);
  assert.equal((await pendingTransaction(card)).phase, "ready");
  await cancelInstallation(card);
  await installPackage(card, release, zip);
  await assertInstalled(card);
  assert.equal(card.probed, needed);
});

test("an unchanged file damaged during the run is written again from the package", async () => {
  const card = await edgetxCard(MovingCard);
  await card.put(code[0], files[code[0]]);
  card.fault = async (op, path) => {
    if (op === "write" && path === "GRUPDATE/transaction.json" && (await card.text(path) ?? "").includes('"phase":"ready"')) await card.put(code[0], "edited meanwhile");
  };
  await installPackage(card, release, zip);
  card.fault = null;
  await assertInstalled(card);
});

test("an interruption before the final check: Resume finds the file of the same size and asks for the ZIP", async () => {
  const card = await edgetxCard(MovingCard);
  await card.put(code[0], files[code[0]].replace(/./g, "#"));
  await interruptAfter(card, 2, 1);
  await assert.rejects(resumeInstallation(card), /File verification failed/);
  await resumeInstallation(card, undefined, () => {}, async () => zip);
  await assertInstalled(card);
});

/** An EdgeTX card without this package; a file of a folder the package only adds to is there. */
async function emptyCard(Card) {
  const card = new Card();
  await card.put("RADIO/radio.yml", "semver: 2.12.6\nboard: tx16s\n");
  await card.put("MODELS/model.yml", "pilot model");
  await card.put("SCRIPTS/TOOLS/other.lua", "other tool");
  card.operations = [];
  return card;
}

test("on a card without the package every file is written straight to its place, the entries last", async () => {
  for (const Card of [MovingCard, MemoryCard]) {
    const card = await emptyCard(Card), phases = [];
    const reads = countReads(card);
    await installPackage(card, release, zip, ({ phase }) => { if (!phases.includes(phase)) phases.push(phase); });
    card.read = Object.getPrototypeOf(card).read;
    for (const path of [...code, ...ENTRIES]) assert.equal(await card.text(path), files[path], path);
    assert.equal(await card.kind("GRUPDATE"), null);
    const writes = contentWrites(card).map(([, path]) => path);
    assert(!writes.some((path) => path.startsWith("GRUPDATE/")), "nothing goes through staging");
    assert(!card.operations.some(([op]) => op === "move"));
    assert.deepEqual([...writes].sort(), [...code, ...ENTRIES].sort(), "each file is written once");
    assert.deepEqual(writes.slice(-ENTRIES.length).sort(), [...ENTRIES].sort());
    for (const path of code) assert.equal(reads(path), 2, "read back at once and in the final check: " + path);
    assert(phases.indexOf("Verifying code and resources") < phases.indexOf("Restoring entry files"));
    // The entry files twice: a Resume stages them before it copies them into place.
    if (Card === MovingCard) assert.equal(card.probed, [...code, ...ENTRIES, ...ENTRIES].reduce((sum, path) => sum + Buffer.byteLength(files[path]), 0), "the space for all of it is probed first");
  }
});

test("a direct installation that is interrupted is finished with the ZIP, and keeps what is in place", async () => {
  const card = await emptyCard(MovingCard);
  let written = 0;
  card.fault = (op, path) => { if (op === "write" && code.includes(path) && ++written > 4) throw new Error("Card removed"); };
  await assert.rejects(installPackage(card, release, zip), /Card removed/);
  card.fault = null;
  assert.equal((await pendingTransaction(card)).phase, "applying");
  for (const path of ENTRIES) assert.equal(await card.kind(path), null, "nothing starts the incomplete package");
  await assert.rejects(cancelInstallation(card), /Resume/);
  await assert.rejects(resumeInstallation(card), /File verification failed/);
  const placed = [];
  for (const path of code) if (await card.kind(path)) placed.push(path);
  assert(placed.length > 0);
  card.operations = [];
  await resumeInstallation(card, undefined, () => {}, async () => zip);
  for (const path of [...code, ...ENTRIES]) assert.equal(await card.text(path), files[path], path);
  assert.equal(await card.kind("GRUPDATE"), null);
  const writes = contentWrites(card).map(([, path]) => path);
  assert(!placed.some((path) => writes.includes(path) || writes.includes(STAGING + path)), "files in place are not written again");
});

test("a space check left behind by an interruption is removed before Resume writes", async () => {
  const card = await emptyCard(MovingCard);
  card.fault = (op, path) => { if (op === "remove" && path === "GRUPDATE/reserve.bin") throw new Error("Card removed"); };
  await assert.rejects(installPackage(card, release, zip), /Card removed/);
  card.fault = null;
  assert.equal((await pendingTransaction(card)).phase, "staging");
  assert.equal(await card.kind("GRUPDATE/reserve.bin"), "file");
  card.operations = [];
  await resumeInstallation(card, zip);
  const gone = card.operations.findIndex(([op, path]) => op === "remove" && path === "GRUPDATE/reserve.bin");
  const first = card.operations.findIndex(([op, path]) => op === "write" && path.startsWith(STAGING));
  assert(gone >= 0 && gone < first);
  assert.equal(await card.text(ENTRIES[0]), files[ENTRIES[0]]);
});

test("anything of the package on the card keeps the way through staging", async () => {
  for (const path of [ENTRIES[0], ENTRIES[0] + "c", "SCRIPTS/GR/left.lua", "SCRIPTS/GR/MSP/test.lua/"]) {
    const card = await emptyCard(MovingCard);
    // The last one: an empty folder named like a file of the package.
    if (path.endsWith("/")) { await card.put(path + "x", ""); await card.remove(path + "x"); card.operations = []; }
    else await card.put(path, "left over");
    await installPackage(card, release, zip);
    assert(contentWrites(card).some(([, written]) => written.startsWith(STAGING)), path);
  }
});

test("an interrupted cleanup resumes", async () => {
  const card = await edgetxCard(MovingCard);
  let once = true;
  card.fault = (op, path) => { if (op === "remove" && path.startsWith(STAGING) && once) { once = false; throw new Error("Cleanup interrupted"); } };
  await assert.rejects(installPackage(card, release, zip), /Cleanup interrupted/);
  card.fault = null;
  assert.equal((await pendingTransaction(card)).phase, "complete");
  await resumeInstallation(card);
  await assertInstalled(card);
});

test("the journal refuses unchanged entry files and foreign paths", async () => {
  for (const unchanged of [ [ENTRIES[0] ], ["MODELS/model.yml"], [code[0], code[0] ], "text"]) {
    const card = await edgetxCard(MovingCard);
    const tx = { format: 1, phase: "ready", release, protectedCount: 1, unchanged,
      files: [...code, ...ENTRIES].map((path) => ({ path, size: files[path].length, sha256: "0".repeat(64) })) };
    await card.put("GRUPDATE/transaction.json", JSON.stringify(tx));
    await assert.rejects(pendingTransaction(card), /Invalid updater file record|Cannot read/);
  }
});
