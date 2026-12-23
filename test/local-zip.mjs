// Install from a local ZIP: the package is detected from the ZIP, the SHA-256 is optional, the
// version comes from the package itself.
// The same rule as the desktop app (standalone/test_local_zip.py).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { examineLocalZip, LocalZipError, packageVersion } from "../dist/app/local.js";
import { detectPackages } from "../dist/app/policies.js";
import { readZip } from "../dist/app/zip.js";
import { UNKNOWN_VERSION, validateRelease } from "../dist/app/catalog.js";
import { recognise } from "../dist/app/recognise.js";
import { installPackage } from "../dist/app/transaction.js";
import { edgetxCard, ethosFiles, luaFiles, publishedEthosFiles, zipFiles } from "./fixtures.mjs";

const dist = new URL("../dist/", import.meta.url);
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
// A published release of the Lua Scripts as the catalogue would list it, with its ZIP, so these
// checks need no downloaded package.
const publishedBytes = zipFiles({ ...luaFiles, "SCRIPTS/GR/gr.lua": 'luaVersion = "9.8.7"' });
const published = validateRelease({ packageId: "lua-scripts", tag: "release/9.8.7", version: "9.8.7", language: "all", channel: "release",
  asset: "gripora-lua-edgetx-9.8.7.zip", file: "packages/lua-scripts/gripora-lua-edgetx-9.8.7.zip",
  size: publishedBytes.length, sha256: digest(publishedBytes) });
// The catalogue is not read: `test:central` runs before any catalogue sync.
const releases = [published];
// Named real releases, read when a catalogue sync has downloaded them (not before `test:central` in CI).
const real = [
  { id: "ethos-suite", file: "packages/ethos-suite/gripora-lua-ethos-suite-0.0.5-en.zip", version: "0.0.5" }
].filter((entry) => existsSync(new URL(entry.file, dist)));
const refusal = (key, values) => (error) => error instanceof LocalZipError && error.key === key &&
  (!values || JSON.stringify(error.values) === JSON.stringify(values));
const ethosZip = (root = "") => zipFiles(Object.fromEntries(Object.entries(ethosFiles).map(([path, text]) => [root + path, text])));

test("the version is read from each package type as on a card", async () => {
  assert.equal(await packageVersion("lua-scripts", zipFiles({ ...luaFiles, "SCRIPTS/GR/gr.lua": 'luaVersion = "0.1.0-RC3"' })), "0.1.0-RC3");
  // The Lua Scripts name the 2.3.0 they inherited from Rotorflight: no Gripora version.
  assert.equal(await packageVersion("lua-scripts", zipFiles({ ...luaFiles, "SCRIPTS/GR/gr.lua": 'luaVersion = "2.3.0"' })), null);
  assert.equal(await packageVersion("lua-scripts", zipFiles({ ...luaFiles, "SCRIPTS/GR/gr.lua": 'luaVersion = "2.3.0.1"' })), "2.3.0.1");
  // The published layout: the manifest at the ZIP root, the version in main.lua's suffix.
  assert.equal(await packageVersion("ethos-suite", zipFiles(publishedEthosFiles)), "1.0.0");
  for (const root of ["", "grsuite/", "scripts/grsuite/"]) {
    const files = Object.fromEntries(Object.entries(ethosFiles).map(([path, text]) => [root + path, text]));
    files[root + "main.lua"] = 'local version = {major = 2, minor = 3, revision = 1, suffix = "20260908"}';
    assert.equal(await packageVersion("ethos-suite", zipFiles(files)), "2.3.1-20260908", root || "ZIP root");
  }
  // The published Ethos releases name the whole version in the suffix, beside revision 0.
  assert.equal(await packageVersion("ethos-suite", zipFiles({ ...ethosFiles,
    "main.lua": 'version = {major = 2, minor = 3, revision = 0, suffix = "2.3.1-20260908"}' })), "2.3.1-20260908");
});

test("the real releases name their own version", { skip: real.length ? false : "no release ZIP downloaded" }, async () => {
  for (const { id, file, version } of real) assert.equal(await packageVersion(id, new Uint8Array(readFileSync(new URL(file, dist)))), version, file);
});

test("a package that names no readable version gives none", async () => {
  assert.equal(await packageVersion("lua-scripts", zipFiles({ ...luaFiles, "SCRIPTS/GR/gr.lua": "no version" })), null);
  assert.equal(await packageVersion("ethos-suite", zipFiles({ ...ethosFiles, "main.lua": "return {}" })), null);
  assert.equal(await packageVersion("lua-scripts", new TextEncoder().encode("not a zip at all, long enough to be read")), null);
  assert.equal(await packageVersion("lua-scripts", zipFiles({ ...luaFiles, "SCRIPTS/GR/gr.lua": 'luaVersion = "../x"' })), null,
    "a name the record cannot hold is no version");
});

test("an empty SHA-256 and a published release is that release", async () => {
  const found = await examineLocalZip("EdgeTX", "renamed.zip", publishedBytes, "", releases);
  assert.equal(found.check, "official");
  assert.deepEqual(found.release, published);
  assert.equal(found.release.unverified, undefined);
  // With its SHA-256 entered it is that release just the same.
  assert.equal((await examineLocalZip("EdgeTX", "renamed.zip", publishedBytes, published.sha256, releases)).check, "official");
});

test("the package of a published release is taken from the catalogue, whatever its layout", async () => {
  // A published release is that release even where the layout alone would name another package:
  // the former Package select would have taken it as whatever the pilot picked there.
  const bytes = ethosZip();
  const listed = validateRelease({ ...published, packageId: "lua-scripts", tag: "release/9.9.0", version: "9.9.0",
    asset: "gripora-lua-edgetx-9.9.0.zip", file: "packages/lua-scripts/gripora-lua-edgetx-9.9.0.zip", size: bytes.length, sha256: digest(bytes) });
  assert.deepEqual(detectPackages(readZip(bytes).map((entry) => entry.name)), ["ethos-suite"]);
  const found = await examineLocalZip("EdgeTX", "chosen.zip", bytes, "", [listed]);
  assert.equal(found.check, "official");
  assert.equal(found.release.packageId, "lua-scripts");
  // A published Ethos release on the EdgeTX tab is refused with the tab it belongs to.
  const ethosBytes = ethosZip("scripts/grsuite/");
  const ethosRelease = validateRelease({ packageId: "ethos-suite", tag: "release/2.3.1", version: "2.3.1", language: "en", channel: "release",
    asset: "gripora-lua-ethos-suite-2.3.1-en.zip", file: "packages/ethos-suite/gripora-lua-ethos-suite-2.3.1-en.zip", size: ethosBytes.length, sha256: digest(ethosBytes) });
  await assert.rejects(examineLocalZip("EdgeTX", "chosen.zip", ethosBytes, "", [ethosRelease]),
    refusal("error.localOtherTab", { name: "Gripora Suite for Ethos", system: "Ethos" }));
});

test("the package is detected from the layout of a ZIP that is no published release", async () => {
  const lua = await examineLocalZip("EdgeTX", "gripora-lua-edgetx-2.3.0.1.zip", zipFiles({ ...luaFiles, "SCRIPTS/GR/gr.lua": 'luaVersion = "2.3.0.1"' }), "", releases);
  assert.deepEqual([lua.release.packageId, lua.release.version, lua.check], ["lua-scripts", "2.3.0.1", "unverified"]);
  const rootManifest = await examineLocalZip("Ethos", "gripora-lua-ethos-suite-1.0.0-en.zip", zipFiles(publishedEthosFiles), "", releases);
  assert.deepEqual([rootManifest.release.packageId, rootManifest.release.version], ["ethos-suite", "1.0.0"]);
  for (const root of ["", "grsuite/", "scripts/grsuite/"]) {
    const ethos = await examineLocalZip("Ethos", "ethos.zip", ethosZip(root), "", releases);
    assert.deepEqual([ethos.release.packageId, ethos.release.version], ["ethos-suite", "1.0.0"], root || "ZIP root");
  }
  // The detected package is installed through the installer's own layout check.
  const card = await edgetxCard();
  await installPackage(card, lua.release, zipFiles({ ...luaFiles, "SCRIPTS/GR/gr.lua": 'luaVersion = "2.3.0.1"' }));
  assert.equal((await recognise(card)).packages.find((entry) => entry.id === "lua-scripts").version, "2.3.0.1");
});

test("a package of the other system is refused with the tab it belongs to", async () => {
  await assert.rejects(examineLocalZip("EdgeTX", "ethos.zip", ethosZip(), "", releases),
    refusal("error.localOtherTab", { name: "Gripora Suite for Ethos", system: "Ethos" }));
  await assert.rejects(examineLocalZip("Ethos", "lua.zip", zipFiles(luaFiles), "", releases),
    refusal("error.localOtherTab", { name: "Gripora Lua Scripts", system: "EdgeTX" }));
  // The entered SHA-256 is checked first, as before.
  await assert.rejects(examineLocalZip("EdgeTX", "ethos.zip", ethosZip(), "0".repeat(64), releases), refusal("error.hashMismatch"));
});

test("a ZIP that is no known package, or more than one, is refused naming what was found", async () => {
  await assert.rejects(examineLocalZip("EdgeTX", "other.zip", zipFiles({ "README.md": "x", "SCRIPTS/TOOLS/other.lua": "y" }), "", releases),
    refusal("error.localUnknown", { packages: "Gripora Lua Scripts, Gripora Suite for Ethos", found: "README.md, SCRIPTS" }));
  // Half of the Lua Scripts' required files is not the Lua Scripts.
  await assert.rejects(examineLocalZip("EdgeTX", "half.zip", zipFiles({ "SCRIPTS/TOOLS/gr.lua": "tool" }), "", releases),
    refusal("error.localUnknown"));
  // Two Ethos package roots name no one root.
  await assert.rejects(examineLocalZip("Ethos", "two.zip", zipFiles({ "main.lua": "a", "grsuite/main.lua": "b" }), "", releases),
    refusal("error.localUnknown"));
  await assert.rejects(examineLocalZip("EdgeTX", "both.zip", zipFiles({ ...ethosFiles, ...luaFiles }), "", releases),
    refusal("error.localAmbiguous", { packages: "Gripora Lua Scripts, Gripora Suite for Ethos" }));
  await assert.rejects(examineLocalZip("EdgeTX", "text.zip", new TextEncoder().encode("not a zip at all, long enough to be read"), "", releases),
    refusal("error.localUnreadable"));
});

test("the real releases are detected as their own package", { skip: real.length ? false : "no release ZIP downloaded" }, async () => {
  for (const { id, file } of real) assert.deepEqual(detectPackages(readZip(new Uint8Array(readFileSync(new URL(file, dist)))).map((entry) => entry.name)), [id], file);
});

test("an empty SHA-256 and no match is recorded as unverified", async () => {
  const bytes = zipFiles({ ...luaFiles, "SCRIPTS/GR/gr.lua": 'luaVersion = "9.9.9"' });
  const found = await examineLocalZip("EdgeTX", "mine.zip", bytes, "  ", releases);
  assert.equal(found.check, "unverified");
  assert.equal(found.release.unverified, true);
  assert.deepEqual([found.release.channel, found.release.version, found.release.language, found.release.sha256], ["local", "9.9.9", "all", digest(bytes)]);
  // The journal keeps the mark: the installer records the release as it was given.
  const card = await edgetxCard();
  let journal = null;
  const write = card.write.bind(card);
  card.write = async (path, data) => {
    if (path === "GRUPDATE/transaction.json" && !journal) journal = JSON.parse(new TextDecoder().decode(data));
    await write(path, data);
  };
  await installPackage(card, found.release, bytes);
  assert.equal(journal.release.unverified, true);
  assert.equal((await recognise(card)).packages.find((entry) => entry.id === "lua-scripts").version, "9.9.9");
});

test("an entered SHA-256 must match exactly", async () => {
  const bytes = zipFiles(luaFiles);
  await assert.rejects(examineLocalZip("EdgeTX", "mine.zip", bytes, "0".repeat(64), releases), refusal("error.hashMismatch"));
  await assert.rejects(examineLocalZip("EdgeTX", "mine.zip", bytes, "xyz", releases), refusal("error.hashFormat"));
  const found = await examineLocalZip("EdgeTX", "mine.zip", bytes, " " + digest(bytes).toUpperCase() + " ", releases);
  assert.equal(found.check, "checksum");
  assert.equal(found.release.unverified, undefined);
  assert.equal(found.release.version, "1.0.0");
});

test("a SHA-256 copied from GitHub with its sha256: prefix is read as the bare checksum", async () => {
  const bytes = zipFiles(luaFiles);
  for (const entered of ["sha256:" + digest(bytes), " SHA256: " + digest(bytes).toUpperCase(), "sha256:" + digest(bytes).slice(0, 32) + " " + digest(bytes).slice(32)]) {
    assert.equal((await examineLocalZip("EdgeTX", "mine.zip", bytes, entered, releases)).check, "checksum", entered);
  }
  await assert.rejects(examineLocalZip("EdgeTX", "mine.zip", bytes, "sha256:" + "0".repeat(64), releases), refusal("error.hashMismatch"));
  await assert.rejects(examineLocalZip("EdgeTX", "mine.zip", bytes, "sha256:" + digest(bytes).slice(0, 57), releases), refusal("error.hashFormat"));
});

test("an unreadable version is recorded as unknown", async () => {
  const found = await examineLocalZip("Ethos", "mine.zip", zipFiles({ ...ethosFiles, "main.lua": "return {}" }), "", releases);
  assert.equal(found.release.version, UNKNOWN_VERSION);
  assert.doesNotThrow(() => validateRelease(found.release));
});

test("the unverified mark and the unknown version belong to local ZIPs only", () => {
  assert.throws(() => validateRelease({ ...published, unverified: true }));
  assert.throws(() => validateRelease({ ...published, version: UNKNOWN_VERSION }));
  assert.throws(() => validateRelease({ ...published, channel: "local", tag: "local", file: "", unverified: false }));
});
