import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { preparePackage } from "../dist/app/prepare.js";
import { installPackage, resumeInstallation, cancelInstallation, pendingTransaction } from "../dist/app/transaction.js";
import { recognise } from "../dist/app/recognise.js";
import { matchAsset, channelForTag, validateCatalog } from "../dist/app/catalog.js";
import { policies } from "../dist/app/policies.js";
import { MemoryCard, zipFiles, localRelease, luaFiles, scriptsFiles, ethosFiles, publishedEthosFiles, edgetxCard, ethosCard } from "./fixtures.mjs";

const ethos = zipFiles(ethosFiles), ethosRelease = localRelease("ethos-suite", ethos);
const lua = zipFiles(scriptsFiles), luaRelease = localRelease("lua-scripts", lua);
const other = zipFiles(luaFiles);

const text = (store, path) => store.text(path);
/** An EdgeTX card with an older Lua Scripts installed. */
async function scriptsCard() {
  const card = await edgetxCard();
  await card.put("SCRIPTS/GR/gr.lua", 'luaVersion = "0.9.10"'); // another size than the new one
  card.operations = [];
  return card;
}
async function verifyScripts(card) {
  assert.equal(await text(card, "SCRIPTS/GR/MSP/feature.lua"), "new code");
  assert.equal(await text(card, "SCRIPTS/TOOLS/gr.lua"), scriptsFiles["SCRIPTS/TOOLS/gr.lua"]);
  assert.equal(await text(card, "WIDGETS/GrTool/main.luac"), null);
  assert.equal(await text(card, "SCRIPTS/GR/old.lua"), null);
  assert.equal(await text(card, "SCRIPTS/GR/settings.lua"), "pilot settings");
  assert.equal(await text(card, "MODELS/model.yml"), "pilot model");
  assert.equal(await text(card, "SCRIPTS/TOOLS/other.lua"), "other tool");
  assert.equal(await text(card, "SOUNDS/custom.wav"), "custom sound");
  assert.equal(await pendingTransaction(card), null);
  assert.equal(await card.kind("GRUPDATE"), null);
}

test("catalogue maps only official assets to their release channel", () => {
  assert.deepEqual(matchAsset("ethos-suite", "snapshot/0.0.46", "gripora-lua-ethos-suite-0.0.46-pt-br.zip"), { version: "0.0.46", language: "pt-br" });
  assert.deepEqual(matchAsset("ethos-suite", "release/0.1.0", "gripora-lua-ethos-suite-0.1.0-de.zip"), { version: "0.1.0", language: "de" });
  assert.equal(channelForTag("release/2.3.0-RC3"), "candidate");
  assert.equal(matchAsset("ethos-suite", "release/2.3.0", "grsuite-updater-windows.zip"), null);
  assert.equal(matchAsset("ethos-suite", "release/0.1.0", "gripora-lua-ethos-suite-lite-0.1.0-en.zip"), null);
  assert.equal(matchAsset("ethos-suite", "release/0.1.0", "rotorflight-lua-ethos-suite-0.1.0-en.zip"), null);
  assert.deepEqual(matchAsset("lua-scripts", "snapshot/0.0.46", "gripora-lua-edgetx-snapshot-0.0.46.zip"), { version: "0.0.46", language: "all" });
  assert.deepEqual(matchAsset("lua-scripts", "release/0.1.0", "gripora-lua-edgetx-0.1.0.zip"), { version: "0.1.0", language: "all" });
  assert.equal(matchAsset("lua-scripts", "release/0.1.0", "gripora-lua-edgetx-snapshot-0.1.0.zip"), null);
  assert.equal(matchAsset("lua-scripts", "snapshot/0.0.46", "gripora-lua-edgetx-0.0.46.zip"), null);
});

test("catalogue carries the reviewed ownership policy and rejects a modified one", () => {
  const catalogue = { format: 1, generatedAt: "2026-01-01T00:00:00Z", packages: structuredClone(Object.values(policies)), releases: [] };
  assert.equal(validateCatalog(catalogue).packages.length, 2);
  catalogue.packages[0].protectedPaths = [];
  assert.throws(() => validateCatalog(catalogue), /ownership differs/);
});

test("the Lua Scripts update keeps the settings, remove stale bytecode and write entries last", async () => {
  const card = await scriptsCard();
  assert.equal((await recognise(card)).packages.find((p) => p.id === "lua-scripts").version, "0.9.10");
  await installPackage(card, luaRelease, lua);
  await verifyScripts(card);
  assert.equal((await recognise(card)).packages.find((p) => p.id === "lua-scripts").version, "1.0.0");
  const actualWrites = card.operations.filter(([op, path]) => op === "write" && !path.startsWith("GRUPDATE/"));
  const firstEntry = actualWrites.findIndex(([, path]) => path === "SCRIPTS/TOOLS/gr.lua");
  assert(firstEntry > actualWrites.findIndex(([, path]) => path.endsWith("feature.lua")));
  assert(!actualWrites.some(([, path]) => path === "SCRIPTS/GR/settings.lua"));
});

test("Lua Scripts that still name the 2.3.0 they inherited from Rotorflight have no version", async () => {
  const card = await edgetxCard();
  await card.put("SCRIPTS/GR/gr.lua", 'luaVersion = "2.3.0"');
  assert.deepEqual((await recognise(card)).packages.find((p) => p.id === "lua-scripts"),
    { id: "lua-scripts", version: null, language: "all", build: null });
  await card.put("SCRIPTS/GR/gr.lua", 'luaVersion = "0.0.47"');
  assert.equal((await recognise(card)).packages.find((p) => p.id === "lua-scripts").version, "0.0.47");
});

test("a SCRIPTS/GR without gr.lua is named as left over, not as the Lua Scripts", async () => {
  const info = await recognise(await edgetxCard());
  assert.equal(info.packages.length, 0);
  assert.deepEqual(info.leftovers, ["SCRIPTS/GR"]);
});

test("Ethos installs flat manifest package only into scripts/grsuite", async () => {
  const card = await ethosCard();
  await installPackage(card, ethosRelease, ethos);
  assert.equal(await text(card, "scripts/grsuite/lib/code.lua"), "new code");
  assert.equal(await text(card, "scripts/grsuite/main.luac"), null);
  assert.equal(await text(card, "scripts/grsuite/lib/obsolete.lua"), null);
  assert.equal(await text(card, "scripts/other/main.lua"), "other script");
  assert.equal(await text(card, "models/model.bin"), "pilot model");
  assert.equal((await recognise(card)).packages[0].language, "en");
  await assert.rejects(installPackage(card, luaRelease, lua), /EdgeTX/);
});

test("Ethos installs the published layout: the manifest at the ZIP root beside grsuite/ is not installed", async () => {
  const zip = zipFiles(publishedEthosFiles), release = localRelease("ethos-suite", zip);
  const prepared = await preparePackage(release, zip);
  assert.deepEqual(prepared.files.map((file) => file.path).sort(),
    ["scripts/grsuite/audio/en/beep.wav", "scripts/grsuite/lib/code.lua", "scripts/grsuite/main.lua"]);
  const card = await ethosCard();
  await installPackage(card, release, zip);
  assert.equal(await text(card, "scripts/grsuite/lib/code.lua"), "new code");
  assert.equal(await card.kind("scripts/grsuite/ethos_lua_manifest.json"), null);
  assert.equal(await card.kind("ethos_lua_manifest.json"), null);
  assert.equal((await recognise(card)).packages[0].version, "1.0.0");
});

test("an Ethos manifest must name the Gripora package: its key and grsuite", async () => {
  const manifest = JSON.parse(publishedEthosFiles["ethos_lua_manifest.json"]);
  const withManifest = (changes, files = publishedEthosFiles, name = "ethos_lua_manifest.json") => {
    const zip = zipFiles({ ...files, [name]: JSON.stringify({ ...manifest, ...changes }) });
    return preparePackage(localRelease("ethos-suite", zip), zip);
  };
  for (const changes of [{ key: "org.rotorflight.ethos-suite" }, { key: "org.wingflight.ethos-suite" }, { folder: "rfsuite" }, { files: ["**"] }, { files: ["rfsuite/**"] }, { manifestVersion: 2 }]) {
    await assert.rejects(withManifest(changes), /Unsupported Ethos package manifest/, JSON.stringify(changes));
  }
  // Inside the package root the manifest names its files as "**".
  await withManifest({ files: ["**"] }, ethosFiles);
  await assert.rejects(withManifest({ files: ["grsuite/**"] }, ethosFiles), /Unsupported Ethos package manifest/);
  // A manifest at the ZIP root of a flat package is a file outside the package root.
  const flat = zipFiles({ ...Object.fromEntries(Object.entries(publishedEthosFiles).map(([path, content]) => [path.replace(/^grsuite\//, ""), content])) });
  await assert.rejects(preparePackage(localRelease("ethos-suite", flat), flat), /Unsupported Ethos package manifest/);
});

test("unknown card, wrong ZIP digest, unsafe paths and foreign transaction are refused before writes", async () => {
  const unknown = new MemoryCard();
  await assert.rejects(installPackage(unknown, luaRelease, lua), /card/);
  assert.equal(unknown.operations.length, 0);
  const card = await scriptsCard();
  const bad = zipFiles({ ...scriptsFiles, "../MODELS/model.yml": "bad" });
  await assert.rejects(installPackage(card, localRelease("lua-scripts", bad), bad), /Invalid card path/);
  await assert.rejects(installPackage(card, luaRelease, other), /SHA-256/);
  const outside = zipFiles({ ...scriptsFiles, "MODELS/model.yml": "bad" });
  await assert.rejects(installPackage(card, localRelease("lua-scripts", outside), outside), /permitted package layout/);
  assert.equal(card.operations.length, 0);
  await card.put("GRUPDATE/foreign.txt", "keep");
  await assert.rejects(installPackage(card, luaRelease, lua), /Unrecognised GRUPDATE/);
  assert.equal(await text(card, "GRUPDATE/foreign.txt"), "keep");
});

test("stage failure leaves old entries and can resume only with original ZIP", async () => {
  const card = await scriptsCard();
  card.fault = (operation, path) => { if (operation === "write" && path.includes("GRUPDATE/staging") && path.endsWith("feature.lua")) throw new Error("Injected stage failure"); };
  await assert.rejects(installPackage(card, luaRelease, lua), /Injected stage/);
  assert.equal((await pendingTransaction(card)).phase, "staging");
  assert.equal(await text(card, "SCRIPTS/TOOLS/gr.lua"), "old tool");
  card.fault = null;
  await assert.rejects(resumeInstallation(card, other), /SHA-256/);
  await assert.rejects(resumeInstallation(card), /original ZIP/);
  await resumeInstallation(card, lua);
  await verifyScripts(card);
});

test("allocation failure keeps old scripts and permits cancelling", async () => {
  const card = await scriptsCard();
  card.fault = (op, path) => { if (op === "write" && path === "GRUPDATE/reserve.bin") throw new Error("No space"); };
  await assert.rejects(installPackage(card, luaRelease, lua), /No space/);
  assert.equal((await pendingTransaction(card)).phase, "ready");
  assert.equal(await text(card, "SCRIPTS/TOOLS/gr.lua"), "old tool");
  card.fault = null;
  await cancelInstallation(card);
  assert.equal(await pendingTransaction(card), null);
  assert.equal(await text(card, "SCRIPTS/GR/old.lua"), "obsolete");
});

test("an unreadable owned tree or entry-directory conflict stops before existing entries are removed", async () => {
  const card = await scriptsCard();
  await card.put("SCRIPTS/FUNCTIONS/grbg.lua/foreign.txt", "keep");
  await assert.rejects(installPackage(card, luaRelease, lua), /blocks an entry file/);
  assert.equal((await pendingTransaction(card)).phase, "ready");
  assert.equal(await text(card, "SCRIPTS/TOOLS/gr.lua"), "old tool");
  await cancelInstallation(card);
  assert.equal(await text(card, "SCRIPTS/FUNCTIONS/grbg.lua/foreign.txt"), "keep");
  await card.remove("SCRIPTS/FUNCTIONS/grbg.lua", true);
  const original = card.list.bind(card);
  card.list = async (path) => {
    if (path === "SCRIPTS/GR") throw new Error("Cannot read old code");
    return original(path);
  };
  await assert.rejects(installPackage(card, luaRelease, lua), /Cannot read old code/);
  assert.equal((await pendingTransaction(card)).phase, "ready");
  assert.equal(await text(card, "SCRIPTS/TOOLS/gr.lua"), "old tool");
  card.list = original;
  await cancelInstallation(card);
});

test("apply failure leaves staged data and survives a restart without another download", async () => {
  const card = await scriptsCard();
  card.fault = (op, path) => { if (op === "write" && path === "SCRIPTS/GR/MSP/feature.lua") throw new Error("Card disconnected"); };
  await assert.rejects(installPackage(card, luaRelease, lua), /Card disconnected/);
  assert.equal((await pendingTransaction(card)).phase, "applying");
  assert.equal(await text(card, "SCRIPTS/TOOLS/gr.lua"), null);
  assert.equal(await text(card, "GRUPDATE/staging/SCRIPTS/GR/MSP/feature.lua"), "new code");
  await assert.rejects(cancelInstallation(card), /Resume/);
  card.fault = null;
  await resumeInstallation(card);
  await verifyScripts(card);
});

test("entry write failure and partial cleanup both recover", async () => {
  const card = await scriptsCard();
  card.fault = (op, path) => { if (op === "write" && path === "SCRIPTS/FUNCTIONS/grbg.lua") throw new Error("Entry interruption"); };
  await assert.rejects(installPackage(card, luaRelease, lua), /Entry interruption/);
  assert.equal((await pendingTransaction(card)).phase, "applying");
  card.fault = (op, path) => { if (op === "remove" && path === "GRUPDATE/staging") throw new Error("Cleanup interrupted"); };
  await assert.rejects(resumeInstallation(card), /Cleanup interrupted/);
  assert.equal((await pendingTransaction(card)).phase, "complete");
  const before = await text(card, "SCRIPTS/TOOLS/gr.lua");
  card.fault = null;
  await card.remove("GRUPDATE/staging", true); // Simulate staging already removed at disconnect.
  await resumeInstallation(card);
  assert.equal(await text(card, "SCRIPTS/TOOLS/gr.lua"), before);
  await verifyScripts(card);
});

test("staging corruption is refused before further card writes", async () => {
  const card = await scriptsCard();
  card.fault = (op, path) => { if (op === "write" && path === "SCRIPTS/GR/MSP/feature.lua") throw new Error("Interrupted"); };
  await assert.rejects(installPackage(card, luaRelease, lua), /Interrupted/);
  card.fault = null;
  await card.put("GRUPDATE/staging/SCRIPTS/GR/MSP/feature.lua", "broken");
  card.operations = [];
  await assert.rejects(resumeInstallation(card), /File verification failed/);
  assert.equal(card.operations.length, 0);
  await resumeInstallation(card, lua);
  await verifyScripts(card);
});

if (process.env.REAL_PACKAGES === "1") {
  for (const [id, file, version, lang] of [
    ["ethos-suite", "gripora-lua-ethos-suite-0.0.5-en.zip", "0.0.5", "en"]
  ]) test("real release " + id + " validates and installs", async () => {
    const bytes = await readFile(new URL("../packages/" + file, import.meta.url));
    const release = localRelease(id, bytes, version ?? "0.0.5", lang);
    const prepared = await preparePackage(release, bytes);
    const card = id === "ethos-suite" ? await ethosCard() : await edgetxCard();
    await installPackage(card, release, bytes);
    assert.equal(await pendingTransaction(card), null);
    assert.equal((await recognise(card)).packages.find((p) => p.id === id)?.version ?? null, version);
    console.log(id, prepared.files.length, prepared.files.reduce((sum, f) => sum + f.size, 0));
  });
}
