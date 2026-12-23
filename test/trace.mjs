import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { BrowserCardStore, setRetryPauses } from "../dist/app/browser-store.js";
import { setSlowThresholds, setTraceSink, setVerbose, traced } from "../dist/app/trace.js";

const lines = [];
afterEach(() => { lines.length = 0; setTraceSink(null); setVerbose(false); setSlowThresholds(5_000, 10_000); });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("a step that does not return is named while it is still running", async () => {
  // The step ends only once it has been named twice, so a slow event loop cannot make this flaky.
  let release;
  const work = new Promise((resolve) => { release = resolve; });
  const fallback = setTimeout(() => release(), 5_000);
  setTraceSink((line) => { lines.push(line); if (lines.filter((l) => l.startsWith("Still waiting: read RADIO/radio.yml")).length >= 2) release(); });
  setSlowThresholds(20, 30);
  await traced("read RADIO/radio.yml", () => work);
  clearTimeout(fallback);
  const waiting = lines.filter((line) => line.startsWith("Still waiting: read RADIO/radio.yml"));
  assert.ok(waiting.length >= 2, lines.join("\n"));
});

test("a quick step writes nothing unless the debug log is on", async () => {
  setTraceSink((line) => lines.push(line));
  await traced("open file SCRIPTS", async () => 1);
  assert.deepEqual(lines, []);
  setVerbose(true);
  await traced("open file SCRIPTS", async () => 1);
  assert.match(lines[0], /^open file SCRIPTS \| \d+ ms$/);
});

test("a failed step keeps its error and names it in the debug log", async () => {
  setTraceSink((line) => lines.push(line)); setVerbose(true);
  await assert.rejects(traced("open file x", async () => { throw new DOMException("gone", "NotFoundError"); }), { name: "NotFoundError" });
  assert.match(lines[0], /^open file x \| not there after \d+ ms$/);
  await assert.rejects(traced("write x", async () => { throw new DOMException("denied", "NotAllowedError"); }), { name: "NotAllowedError" });
  assert.match(lines[1], /failed after \d+ ms: NotAllowedError/);
});

// A card folder whose answers to one name never come back, as a stalled storage access would.
class Folder {
  constructor(stall) { this.kind = "directory"; this.name = "card"; this.stall = stall; }
  async getFileHandle(name) {
    if (name === this.stall) await new Promise(() => {});
    throw new DOMException("missing", "NotFoundError");
  }
  async getDirectoryHandle() { throw new DOMException("missing", "NotFoundError"); }
  async *values() {}
}

test("the card store names the path it is waiting on", async () => {
  setTraceSink((line) => lines.push(line)); setSlowThresholds(20, 1_000);
  assert.equal(await new BrowserCardStore(new Folder("none")).kind("sdcard.cpuid"), null);
  void new BrowserCardStore(new Folder("sdcard.cpuid")).kind("sdcard.cpuid");
  await sleep(60);
  assert.ok(lines.some((line) => line.startsWith("Still waiting: open file sdcard.cpuid")), lines.join("\n"));
});

// A card file whose first read is refused with InvalidStateError, as Chrome refused a file on a FAT
// card under Windows a moment after it was written.
class StaleOnce {
  constructor(error = "InvalidStateError") { this.kind = "directory"; this.name = "card"; this.reads = 0; this.error = error; }
  async getFileHandle(name) {
    const folder = this;
    return { kind: "file", name, async getFile() {
      const attempt = ++folder.reads;
      return { size: 3, async arrayBuffer() {
        if (attempt === 1) throw new DOMException("changed", folder.error);
        return new Uint8Array([1, 2, 3]).buffer;
      } };
    } };
  }
  async getDirectoryHandle() { throw new DOMException("missing", "NotFoundError"); }
  async *values() {}
}

test("a file read refused with InvalidStateError is read again, with a fresh handle", async () => {
  setTraceSink((line) => lines.push(line)); setRetryPauses([0, 0, 0]);
  const folder = new StaleOnce();
  try { assert.deepEqual([...await new BrowserCardStore(folder).read("radio.yml")], [1, 2, 3]); }
  finally { setRetryPauses([100, 300, 1000]); }
  assert.equal(folder.reads, 2);
  assert.ok(lines.includes("Retrying read radio.yml: Chrome refused it with InvalidStateError (attempt 1 of 3)"), lines.join("\n"));
});

test("other read errors are not retried", async () => {
  const folder = new StaleOnce("NotAllowedError");
  await assert.rejects(new BrowserCardStore(folder).read("radio.yml"), { name: "NotAllowedError" });
  assert.equal(folder.reads, 1);
});

test("with the debug log on, an installation names every step with its file or count", async () => {
  const { installPackage } = await import("../dist/app/transaction.js");
  const { edgetxCard, localRelease, luaFiles, zipFiles } = await import("./fixtures.mjs");
  const card = await edgetxCard();
  const bytes = zipFiles(luaFiles);
  setTraceSink((line) => lines.push(line)); setVerbose(true);
  await installPackage(card, localRelease("lua-scripts", bytes), bytes);
  const log = lines.join("\n");
  for (const pattern of [/^Install lua-scripts 1\.0\.0 \(fixture\.zip, \d+ bytes\)$/m, /^checking the card \| \d+ ms$/m,
    /^Unpacked \d+ files; package layout checked \(lua-scripts\)$/m, /^Archive: \d+ files, 1 protected left out; SHA-256 and size match$/m,
    /^Unchanged: \d+ of \d+ files$/m, /^Journal: phase staging \(\d+ files\)$/m, /^stage SCRIPTS\/GR\/gr\.lua: written \(\d+ bytes\)$/m,
    /^Staging package: \d+ files \| \d+ ms$/m, /^Space check: \d+ bytes needed/m,
    /^Journal: phase applying/m, /^remove obsolete SCRIPTS\/GR\/old\.lua$/m, /^place SCRIPTS\/GR\/gr\.lua: copied$/m,
    /^restore entry SCRIPTS\/TOOLS\/gr\.lua: copied$/m, /^Verifying installation: \d+ files \| \d+ ms$/m, /^Journal: phase complete/m,
    /^Cleanup: \d+ temporary files$/m]) assert.match(log, pattern);
  assert.doesNotMatch(log, /new code|pilot settings/, "no file contents");
});
