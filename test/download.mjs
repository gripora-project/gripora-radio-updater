import assert from "node:assert/strict";
import { test } from "node:test";
import { downloadRelease, keptArchive } from "../dist/app/catalog.js";
import { sha256 } from "../dist/app/hash.js";
import { ZipCache } from "../dist/app/zip-cache.js";
import { luaFiles, zipFiles } from "./fixtures.mjs";

const bytes = zipFiles(luaFiles), base = new URL("https://updater.example/");
const release = { packageId: "lua-scripts", tag: "release/2.3.0", version: "2.3.0", language: "all", channel: "release",
  asset: "gripora-lua-edgetx-2.3.0.zip", file: "packages/lua-scripts/gripora-lua-edgetx-2.3.0.zip", size: bytes.length, sha256: await sha256(bytes) };
const next = { ...release, tag: "release/2.4.0", version: "2.4.0", asset: "gripora-lua-edgetx-2.4.0.zip", file: "packages/lua-scripts/gripora-lua-edgetx-2.4.0.zip" };

/** Answers each request with the next of `answers` (the last one again); a function is called. */
async function served(answers, work) {
  const real = globalThis.fetch; let calls = 0;
  globalThis.fetch = async () => answers[Math.min(calls++, answers.length - 1)]();
  try { return { value: await work().catch((error) => error), calls }; } finally { globalThis.fetch = real; }
}
/** The Cache API as far as the updater uses it. */
function storage() {
  const boxes = new Map();
  return { boxes, async open(name) {
    if (!boxes.has(name)) boxes.set(name, new Map());
    const box = boxes.get(name);
    return { async match(url) { const kept = box.get(String(url)); return kept && new Response(kept); },
      async put(url, response) { box.set(String(url), await response.arrayBuffer()); },
      async keys() { return [...box.keys()].map((url) => ({ url })); },
      async delete(request) { return box.delete(request.url ?? String(request)); } };
  }, async delete(name) { return boxes.delete(name); } };
}
const whole = () => new Response(bytes);
const dropped = () => { throw new TypeError("Failed to fetch"); };
const cut = () => new Response(new ReadableStream({ start(controller) { controller.enqueue(bytes.slice(0, 20)); controller.error(new TypeError("network error")); } }));
const options = { pauses: [1, 1] };

test("a lost connection is tried again, up to three tries, before and in the middle of the ZIP", async () => {
  const said = [];
  const retrying = (_error, attempt, tries) => said.push(attempt + "/" + tries);
  let run = await served([dropped, cut, whole], () => downloadRelease(release, base, { ...options, retrying }));
  assert.deepEqual(run.value.bytes, bytes);
  assert.equal(run.calls, 3);
  assert.deepEqual(said, ["2/3", "3/3"]);
  run = await served([dropped], () => downloadRelease(release, base, options));
  assert(run.value instanceof TypeError);
  assert.equal(run.calls, 3);
});

test("an HTTP answer, a wrong SHA-256 and a ZIP too large are never tried again", async () => {
  const other = bytes.slice(); other[40] ^= 1;
  for (const answer of [() => new Response("", { status: 503 }), () => new Response("", { status: 404 }), () => new Response(other),
    () => new Response(new Uint8Array(bytes.length + 1)), () => new Response(bytes.slice(0, 20))]) {
    const run = await served([answer, whole], () => downloadRelease(release, base, options));
    assert(run.value instanceof Error);
    assert.equal(run.calls, 1);
  }
});

test("Cancel ends a download before its next try", async () => {
  const run = await served([dropped, whole], () => downloadRelease(release, base, { ...options, retrying: () => { throw new Error("stopped"); } }));
  assert.equal(run.value.message, "stopped");
  assert.equal(run.calls, 1);
  const late = await served([dropped, whole], () => downloadRelease(release, base, { ...options, resuming: () => { throw new Error("stopped in the pause"); } }));
  assert.equal(late.value.message, "stopped in the pause");
  assert.equal(late.calls, 1);
});

test("a kept ZIP is used only while its SHA-256 matches; the last one per package stays", async () => {
  const box = storage(), cache = new ZipCache(box); let kept = 0;
  const get = (which) => downloadRelease(which, base, { ...options, cache, kept: () => kept++ });
  let run = await served([whole], () => get(release));
  assert.deepEqual([run.calls, kept], [1, 0]);
  run = await served([dropped], () => get(release));
  assert.deepEqual(run.value.bytes, bytes);
  assert.deepEqual([run.calls, kept], [0, 1]);
  // Damaged where it is kept: dropped and downloaded again.
  const zips = box.boxes.get("gripora-updater-zips"), [address] = zips.keys();
  zips.set(address, bytes.slice(0, 30).buffer);
  run = await served([whole], () => get(release));
  assert.deepEqual(run.value.bytes, bytes);
  assert.deepEqual([run.calls, kept], [1, 1]);
  // Another version of the package takes its place (here with bytes of its own).
  const newer = zipFiles({ ...luaFiles, "SCRIPTS/GR/extra.lua": "new" });
  const second = { ...next, size: newer.length, sha256: await sha256(newer) };
  await served([() => new Response(newer)], () => get(second));
  assert.equal(zips.size, 1);
  assert.equal(await keptArchive(release, cache), null);
  assert.deepEqual(await keptArchive(second, cache), newer);
  await cache.clear();
  assert.equal(await keptArchive(second, cache), null);
});

test("two pages that keep different versions of a package at once leave one of them", async () => {
  const box = storage(), newer = zipFiles({ ...luaFiles, "SCRIPTS/GR/extra.lua": "new" });
  const second = { ...next, size: newer.length, sha256: await sha256(newer) };
  await Promise.all([new ZipCache(box).put(release, bytes), new ZipCache(box).put(second, newer)]);
  const cache = new ZipCache(box), kept = [await keptArchive(release, cache), await keptArchive(second, cache)];
  assert.equal(kept.filter(Boolean).length, 1);
  assert.equal(box.boxes.get("gripora-updater-zips").size, 1);
});

test("a ZIP that cannot be kept leaves the one before", async () => {
  const box = storage(), cache = new ZipCache(box);
  await cache.put(release, bytes);
  const open = box.open;
  box.open = async (name) => ({ ...await open(name), async put() { throw new DOMException("full", "QuotaExceededError"); } });
  await cache.put(next, bytes.slice(1));
  assert.deepEqual(await keptArchive(release, cache), bytes);
});

test("a browser without room or without the storage still downloads", async () => {
  const full = { async open() { return { async match() {}, async keys() { return []; }, async put() { throw new DOMException("full", "QuotaExceededError"); } }; } };
  for (const box of [full, undefined, { async open() { throw new DOMException("blocked", "SecurityError"); } }]) {
    const run = await served([whole], () => downloadRelease(release, base, { ...options, cache: new ZipCache(box) }));
    assert.deepEqual(run.value.bytes, bytes);
  }
});
