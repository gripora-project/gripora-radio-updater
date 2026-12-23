import assert from "node:assert/strict";
import { test } from "node:test";
import { BrowserCardStore } from "../dist/app/browser-store.js";
import { installPackage } from "../dist/app/transaction.js";
import { recognise } from "../dist/app/recognise.js";
import { localRelease, luaFiles, zipFiles } from "./fixtures.mjs";

// A folder as Windows shows a FAT card to the browser: names are case-insensitive, and a
// handle carries the name it was asked for.
class Folder {
  constructor(name = "card") { this.kind = "directory"; this.name = name; this.entries = new Map(); }
  view(name) { const v = Object.create(this); v.name = name; return v; }
  find(name) { return this.entries.get(name.toLowerCase()); }
  async getDirectoryHandle(name, { create = false } = {}) {
    let hit = this.find(name);
    if (!hit && create) { hit = new Folder(name); this.entries.set(name.toLowerCase(), hit); }
    if (!hit) throw new DOMException("missing", "NotFoundError");
    if (hit.kind !== "directory") throw new DOMException("mismatch", "TypeMismatchError");
    return hit.view(name);
  }
  async getFileHandle(name, { create = false } = {}) {
    let hit = this.find(name);
    if (!hit && create) { hit = new File(name); this.entries.set(name.toLowerCase(), hit); }
    if (!hit) throw new DOMException("missing", "NotFoundError");
    if (hit.kind !== "file") throw new DOMException("mismatch", "TypeMismatchError");
    return hit.view(name);
  }
  async removeEntry(name) { if (!this.entries.delete(name.toLowerCase())) throw new DOMException("missing", "NotFoundError"); }
  async *values() { for (const entry of this.entries.values()) yield entry; }
}
class File {
  constructor(name, data = new Uint8Array()) { this.kind = "file"; this.name = name; this.data = data; }
  view(name) { const v = Object.create(this); v.name = name; return v; }
  async getFile() { const data = this.data; return { size: data.length, arrayBuffer: async () => data.slice().buffer }; }
  async createWritable() {
    const target = Object.getPrototypeOf(this) === File.prototype ? this : Object.getPrototypeOf(this);
    let buffer;
    return { write: async (chunk) => { buffer = new Uint8Array(chunk); }, close: async () => { target.data = buffer; }, abort: async () => {} };
  }
}

async function put(root, path, text) {
  const parts = path.split("/"); let dir = root;
  for (const part of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part, { create: true });
  const file = await dir.getFileHandle(parts.at(-1), { create: true });
  const writer = await file.createWritable(); await writer.write(new TextEncoder().encode(text)); await writer.close();
}

test("an install onto a card whose folders use other casing (as Windows shows them) completes", async () => {
  const root = new Folder("RADIO");
  // EdgeTX folders in lower case, as some cards have them.
  await put(root, "RADIO/radio.yml", "board: tx16s\nsemver: 2.12.6\n");
  await put(root, "models/model.yml", "pilot model");
  await put(root, "scripts/tools/other.lua", "other tool");
  await put(root, "widgets/Other/main.lua", "other widget");
  await put(root, "sounds/en/hello.wav", "x");
  const store = new BrowserCardStore(root);
  assert.equal((await recognise(store)).system, "EdgeTX");
  const zip = zipFiles(luaFiles);
  await installPackage(store, localRelease("lua-scripts", zip), zip);
  assert.equal(new TextDecoder().decode(await store.read("SCRIPTS/GR/gr.lua")), 'luaVersion = "1.0.0"');
  assert.equal(new TextDecoder().decode(await store.read("MODELS/model.yml")), "pilot model");
  assert.equal(new TextDecoder().decode(await store.read("SCRIPTS/TOOLS/other.lua")), "other tool");
});
