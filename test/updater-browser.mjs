import assert from "node:assert/strict";
import { appendFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { serveSite } from "../tools/serve-site.mjs";
import { sha256 } from "../dist/app/hash.js";
import { compareVersions } from "../dist/app/selection.js";
import { readZip } from "../dist/app/zip.js";
import { ethosFiles, luaFiles, localRelease, zipFiles } from "./fixtures.mjs";

const channel = process.argv[2] ?? "chrome";
const quick = process.argv.includes("--quick");
// The published catalogue, as the build holds it.
const published = JSON.parse(await readFile(new URL("../dist/catalog.json", import.meta.url), "utf8"));
// Gripora has published only test versions so far, and the catalogue keeps one snapshot of each
// package: two made-up releases of the Lua Scripts stand in for the releases that the checks of what a
// row offers and preselects need. They are listed only, never downloaded. The page is served from a
// copy of the build that carries them.
// gripora-lua-edgetx has published nothing yet: a package built here stands in for its snapshot. It is
// served from the copy of the build like a published one and installed by the checks below; its gr.lua
// names the 2.3.0 the scripts inherited from Rotorflight, as their package build still writes it.
let standIn = null;
if (!published.releases.some((release) => release.packageId === "lua-scripts")) {
  const { "SCRIPTS/GR/settings.lua": _settings, ...files } = luaFiles;
  const bytes = zipFiles({ ...files, "SCRIPTS/GR/gr.lua": 'gr = {\n    luaVersion = "2.3.0",\n}\n',
    "SCRIPTS/GR/PAGES/settings.lua": "return {}", "SCRIPTS/GR/MSP/mspApiVersion.lua": "return 0" });
  const asset = "gripora-lua-edgetx-snapshot-0.0.5.zip";
  standIn = { bytes, release: { packageId: "lua-scripts", tag: "snapshot/0.0.5", version: "0.0.5", language: "all", channel: "snapshot",
    asset, file: "packages/lua-scripts/" + asset, size: bytes.length, published: "2026-11-22T09:15:16Z", sha256: await sha256(bytes) } };
  published.releases.push(standIn.release);
}
const scriptsSample = published.releases.find((release) => release.packageId === "lua-scripts");
assert(scriptsSample, "the catalogue lists the Lua Scripts");
const madeUp = ["0.0.30", "0.0.31"].map((version, i) => {
  const { githubAssetId: _id, ...release } = scriptsSample;
  return { ...release, tag: "release/" + version, version, channel: "release", asset: "gripora-lua-edgetx-" + version + ".zip",
    file: "packages/lua-scripts/gripora-lua-edgetx-" + version + ".zip", published: new Date(Date.UTC(2026, 0, 1 + i)).toISOString() };
});
const catalog = { ...published, releases: [...published.releases, ...madeUp] };
const siteCopy = await mkdtemp(path.join(tmpdir(), "updater-site-"));
await cp(fileURLToPath(new URL("../dist/", import.meta.url)), siteCopy, { recursive: true });
await writeFile(path.join(siteCopy, "catalog.json"), JSON.stringify(catalog));
if (standIn) {
  await mkdir(path.join(siteCopy, "packages", "lua-scripts"), { recursive: true });
  await writeFile(path.join(siteCopy, standIn.release.file), standIn.bytes);
}
const de = JSON.parse(await readFile(new URL("../i18n/de.json", import.meta.url), "utf8"));
const EN = JSON.parse(await readFile(new URL("../i18n/en.json", import.meta.url), "utf8"));
const server = await serveSite(0, siteCopy);
const url = "http://127.0.0.1:" + server.address().port + "/";
const browser = await chromium.launch({ channel });
let checks = 0;
const check = (condition, name) => { assert(condition, name); checks++; console.log("ok", name); };
const channelRank = { release: 0, candidate: 1, snapshot: 2 };
// The newest published package (never a made-up one), as the installations below choose it.
const byId = (id) => published.releases.filter((r) => r.packageId === id && (r.language === "en" || r.language === "all"))
  .sort((a, b) => channelRank[a.channel] - channelRank[b.channel] || Date.parse(b.published ?? "1970-01-01") - Date.parse(a.published ?? "1970-01-01"))[0];

async function newContext(support = true) {
  const context = await browser.newContext({ acceptDownloads: true, locale: "en-US" });
  await context.addInitScript((enabled) => {
    Object.defineProperty(window, "showDirectoryPicker", { configurable: true, value: enabled ? async () => navigator.storage.getDirectory() : undefined });
    Object.defineProperty(navigator, "hid", { configurable: true, value: {
      async requestDevice({ filters }) {
        window.hidFilter = filters;
        return [{ vendorId: 0x0483, productId: 0x5750, opened: false,
          async open() { this.opened = true; }, async close() { this.opened = false; },
          async sendReport(id, data) { window.hidReport = [id, ...data]; }
        }];
      },
      async getDevices() { return window.hidKnown ?? []; },
      addEventListener(type, listener) { (window.hidListeners ??= {})[type] = listener; }
    } });
    window.fireHid = (type) => window.hidListeners?.[type]?.({ device: { vendorId: 0x0483, productId: 0x5750 } });
    // The Screen Wake Lock API, counted: headless Chrome need not grant it.
    window.wakeLocks = { held: 0, released: 0 };
    Object.defineProperty(navigator, "wakeLock", { configurable: true, value: {
      async request(type) { if (type !== "screen") throw new TypeError(type); await new Promise((resolve) => setTimeout(resolve, window.wakeDelay ?? 0)); window.wakeLocks.held++; return { async release() { window.wakeLocks.released++; } }; }
    } });
  }, support);
  await context.route("https://api.github.com/**", async (route) => {
    if (route.request().url().includes("/repos/gripora-project/gripora-radio-updater/releases")) {
      const asset = (t) => ({ name: "gripora-updater-0.1.1-" + t + ".zip", size: 1, browser_download_url: "https://github.com/gripora-project/gripora-radio-updater/releases/download/release/0.1.1/gripora-updater-0.1.1-" + t + ".zip" });
      return route.fulfill({ status: 200, headers: { "Access-Control-Allow-Origin": "*", "Content-Type": "application/json" }, body: JSON.stringify([
        { tag_name: "release/0.1.1", name: "Gripora Updater 0.1.1", prerelease: false, draft: false, html_url: "https://github.com/gripora-project/gripora-radio-updater/releases/tag/release/0.1.1",
          assets: ["windows-x64", "macos-arm64", "macos-x64", "linux-x64"].map(asset) }]) });
    }
    // Master and the branches of the Lua scripts; the other packages answer 404, as a refused
    // GitHub request would, so both the branch entries and the single fallback line are seen.
    const json = (body) => route.fulfill({ status: 200, headers: { "Access-Control-Allow-Origin": "*", "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const scripts = "https://api.github.com/repos/gripora-project/gripora-lua-edgetx";
    const address = route.request().url();
    if (address === scripts) return json({ default_branch: "master" });
    if (address.startsWith(scripts + "/branches?")) return json([{ name: "RF-1.0.x", commit: { sha: "b".repeat(40) } }, { name: "master", commit: { sha: "a".repeat(40) } }]);
    if (address === scripts + "/commits/" + "a".repeat(40)) return json({ commit: { committer: { date: "2026-12-01T10:00:00Z" } } });
    const id = Number(route.request().url().split("/").at(-1));
    const release = catalog.releases.find((item) => item.githubAssetId === id);
    if (!release) return route.fulfill({ status: 404, headers: { "Access-Control-Allow-Origin": "*" }, body: "{}" });
    return route.fulfill({ status: 200, headers: { "Access-Control-Allow-Origin": "*", "Content-Type": "application/json" },
      body: JSON.stringify({ name: release.asset, size: release.size, digest: "sha256:" + release.sha256 }) });
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  // Every dialog is accepted unless a check sets page.answerDialog (and reads page.dialogs).
  page.dialogs = [];
  page.on("dialog", (dialog) => { page.dialogs.push(dialog.message()); return (page.answerDialog ?? ((d) => d.accept()))(dialog); });
  await page.goto(url);
  await page.waitForFunction(() => !document.querySelector("#catalog-state").textContent.includes("Loading"));
  assert.notEqual(await page.locator("#catalog-state").textContent(), "Catalogue unavailable");
  check(errors.length === 0, "page loaded without JavaScript errors");
  check(/^\d+\.\d+\.\d+(-snapshot|\+([0-9a-f]{7}|unknown))?$/.test(await page.locator("#updater-version").textContent()), "page shows the updater version");
  check(await page.evaluate(() => navigator.serviceWorker.ready.then((registration) => !!registration.active)), "the service worker is active (installable, opens offline)");
  return { context, page, errors };
}

async function seed(page, files) {
  await page.evaluate(async (source) => {
    const { BrowserCardStore } = await import("/app/browser-store.js");
    const store = new BrowserCardStore(await navigator.storage.getDirectory());
    for (const [path, content] of Object.entries(source)) await store.write(path, new TextEncoder().encode(content));
  }, files);
}
async function read(page, path) {
  return page.evaluate(async (path) => {
    const { BrowserCardStore } = await import("/app/browser-store.js");
    const store = new BrowserCardStore(await navigator.storage.getDirectory());
    const bytes = await store.read(path);
    return bytes ? new TextDecoder().decode(bytes) : null;
  }, path);
}
async function waitOperation(page) {
  await page.waitForFunction(() => !document.querySelector("#choose-card").disabled, undefined, { timeout: 240_000 });
  const message = await page.locator("#result").textContent();
  if (await page.locator("#result").evaluate((element) => element.classList.contains("error"))) {
    throw new Error("Updater UI operation failed: " + message);
  }
  return message;
}
async function choose(page, id) {
  const row = page.locator('[data-package="' + id + '"]');
  const release = byId(id);
  assert(release);
  // Ticking the box re-renders every row, so it is set before any row is chosen and never cleared here.
  if (release.channel !== "release") await page.locator("#include-test").check();
  await row.locator("select[data-field=version]").selectOption(release.tag);
  await row.locator("select[data-field=language]").selectOption(release.language);
  await row.locator("input[type=checkbox]").check();
}
async function cardSelected(page, name) {
  await page.locator("#choose-card").click();
  await page.waitForFunction((name) => document.querySelector("#card-name").textContent.includes(name) &&
    !document.querySelector("#choose-card").disabled, name);
}

try {
  const fallback = await newContext(false);
  check(await fallback.page.locator("#choose-card").isDisabled(), "unsupported-browser folder access is disabled");
  await fallback.page.waitForSelector("#desktop-panel:not([hidden])");
  check((await fallback.page.locator("#desktop-builds a.primary-link").textContent()).startsWith("Download for") &&
    await fallback.page.locator("#desktop-builds a").count() === 5 &&
    await fallback.page.locator("#desktop-panel").evaluate((p) => p.classList.contains("highlight")),
    "the desktop app is offered for this computer first, highlighted where the page cannot write");
  check(await fallback.page.locator("#capabilities").evaluate((d) => d.open) &&
    await fallback.page.locator('[data-capability="cardAccess"]').getAttribute("data-available") === "false",
    "the capability box opens by itself and says the card cannot be written in this browser");
  const scriptsRow = fallback.page.locator('[data-package="lua-scripts"]');
  const versionNames = () => scriptsRow.locator("select[data-field=version] option").allTextContents();
  check(!(await fallback.page.locator("#include-test").isChecked()), "test versions are off by default");
  check((await versionNames()).every((name) => !/\((release candidate|snapshot)\)/.test(name)), "without the box only releases are offered");
  // One tab per radio system: the first visit shows EdgeTX, as the first in alphabetical order.
  const tab = (page, system) => page.locator("#tab-" + system.toLowerCase());
  const selected = async (page) => (await page.locator("#system-tabs [aria-selected=true]").allTextContents()).join();
  const rows = (page) => page.locator("[data-package]").evaluateAll((items) => items.map((item) => item.dataset.package));
  check(await selected(fallback.page) === "EdgeTX" && JSON.stringify(await rows(fallback.page)) === '["lua-scripts"]' &&
    await fallback.page.locator("#switch-ethos").isHidden(), "the EdgeTX tab shows the EdgeTX packages only and no Ethos step");
  const tabBoxes = await fallback.page.locator("#system-tabs [role=tab]").evaluateAll((items) => items.map((item) => [item.textContent, Math.round(item.getBoundingClientRect().width)]));
  check(tabBoxes.map(([name]) => name).join() === "EdgeTX,Ethos" && tabBoxes[0][1] === tabBoxes[1][1], "the two tabs are alike and in alphabetical order");
  await tab(fallback.page, "Ethos").click();
  check(await selected(fallback.page) === "Ethos" && JSON.stringify(await rows(fallback.page)) === '["ethos-suite"]' &&
    await fallback.page.locator("#local-package").count() === 0, "a click on Ethos shows the Ethos package only; a local ZIP has no package to choose");
  await fallback.page.reload();
  await fallback.page.waitForFunction(() => !document.querySelector("#catalog-state").textContent.includes("Loading"));
  check(await selected(fallback.page) === "Ethos", "the chosen tab is remembered");
  // Keyboard: the open tab is in the Tab order, the arrows move between the tabs, Enter opens one.
  await tab(fallback.page, "Ethos").focus();
  await fallback.page.keyboard.press("ArrowRight");
  const focused = () => fallback.page.evaluate(() => document.activeElement?.textContent);
  check(await focused() === "EdgeTX" && await selected(fallback.page) === "Ethos", "the arrow keys move the focus to the other tab without opening it");
  await fallback.page.keyboard.press("Enter");
  check(await selected(fallback.page) === "EdgeTX", "Enter opens the focused tab");
  await fallback.page.keyboard.press("End");
  const atEnd = await focused();
  await fallback.page.keyboard.press("Home");
  check(atEnd === "Ethos" && await focused() === "EdgeTX", "End and Home move to the last and the first tab");
  await fallback.page.keyboard.press("ArrowLeft");
  await fallback.page.keyboard.press(" ");
  check(await selected(fallback.page) === "Ethos", "Space opens the focused tab");
  // Below them, Download | Local ZIP: the same tab pattern, Download first, kept per system tab.
  const source = (page) => page.locator("#source-tabs [aria-selected=true]").evaluate((item) => item.dataset.source);
  const panels = (page) => page.evaluate(() => [document.querySelector("#source-download").hidden, document.querySelector("#source-local").hidden].join());
  check(JSON.stringify(await fallback.page.locator("#source-tabs [role=tab]").allTextContents()) === '["Download","Local ZIP"]' &&
    await source(fallback.page) === "download" && await panels(fallback.page) === "false,true" &&
    await fallback.page.locator("#local-panel").count() === 0, "Download | Local ZIP below the system tabs, Download open first, the local ZIP no longer folded");
  await fallback.page.locator("#tab-local").click();
  check(await source(fallback.page) === "local" && await panels(fallback.page) === "true,false" &&
    await fallback.page.locator("#local-form").isVisible() && await fallback.page.locator("#install-selected").isHidden(),
    "Local ZIP shows the local-ZIP form only");
  await tab(fallback.page, "EdgeTX").click();
  check(await source(fallback.page) === "download", "the other system tab keeps its own choice");
  await tab(fallback.page, "Ethos").click();
  check(await source(fallback.page) === "local", "and the first one its own");
  await fallback.page.reload();
  await fallback.page.waitForFunction(() => !document.querySelector("#catalog-state").textContent.includes("Loading"));
  check(await selected(fallback.page) === "Ethos" && await source(fallback.page) === "local" && await panels(fallback.page) === "true,false",
    "the chosen source tab is remembered");
  await fallback.page.locator("#tab-local").focus();
  await fallback.page.keyboard.press("ArrowLeft");
  check(await focused() === "Download" && await source(fallback.page) === "local", "the arrow keys move the focus between the source tabs without opening one");
  await fallback.page.keyboard.press("Enter");
  check(await source(fallback.page) === "download" && await selected(fallback.page) === "Ethos", "Enter opens the focused source tab, the system tab stays");
  await fallback.page.keyboard.press("End");
  const sourceEnd = await focused();
  await fallback.page.keyboard.press("Home");
  check(sourceEnd === "Local ZIP" && await focused() === "Download", "End and Home move to the last and the first source tab");
  await fallback.page.keyboard.press("ArrowRight");
  await fallback.page.keyboard.press(" ");
  check(await source(fallback.page) === "local", "Space opens the focused source tab");
  await fallback.page.locator("#tab-download").click();
  // Taken from the catalogue: the check holds whether or not a package has a release yet.
  for (const id of ["lua-scripts", "ethos-suite"]) {
    await tab(fallback.page, id === "ethos-suite" ? "Ethos" : "EdgeTX").click();
    const testOnly = catalog.releases.some((r) => r.packageId === id) && !catalog.releases.some((r) => r.packageId === id && r.channel === "release");
    check((await fallback.page.locator('[data-package="' + id + '"]').textContent()).includes("Only test versions are published yet") === testOnly,
      id + ": the hint appears exactly when only test versions are published");
  }
  await tab(fallback.page, "EdgeTX").click();
  await fallback.page.locator("#include-test").check();
  const withTest = await versionNames();
  const luaChannels = new Set(catalog.releases.filter((r) => r.packageId === "lua-scripts").map((r) => r.channel));
  check(withTest.some((name) => name.includes("(release candidate)")) === luaChannels.has("candidate") &&
    withTest.some((name) => name.includes("(snapshot)")) === luaChannels.has("snapshot"), "the box adds exactly the test versions the catalogue has");
  check(!/\(/.test(withTest[0]), "releases stay first with the box");
  await fallback.page.waitForFunction(() => document.querySelector('[data-package="lua-scripts"] option[data-development]')?.textContent.startsWith("master ("));
  const developmentEntries = (id) => fallback.page.locator('[data-package="' + id + '"] select[data-field=version] option[data-development]')
    .evaluateAll((options) => options.map((option) => [option.textContent, option.disabled]));
  check(JSON.stringify(await developmentEntries("lua-scripts")) === JSON.stringify([ ["master (aaaaaaa, 2026-12-01) | desktop app only", true], ["RF-1.0.x (bbbbbbb) | desktop app only", true] ]) &&
    (await versionNames()).slice(-2)[0].startsWith("master ("),
    "with the box, master and the branches follow the releases, disabled, as entries of the desktop app");
  await tab(fallback.page, "Ethos").click();
  check(JSON.stringify(await developmentEntries("ethos-suite")) === JSON.stringify([ ["master / branches | desktop app only", true] ]),
    "where GitHub does not answer, a single disabled line stands for master and the branches");
  await tab(fallback.page, "EdgeTX").click();
  check((await scriptsRow.locator(".development-note a").getAttribute("href")).length > 0 &&
    (await scriptsRow.locator(".development-note").textContent()).includes("desktop app"), "the row points to the desktop app");
  await fallback.page.reload();
  await fallback.page.waitForFunction(() => document.querySelector('[data-package="lua-scripts"] option[data-development]')?.textContent.startsWith("master ("));
  check(await fallback.page.locator("#include-test").isChecked(), "Include test versions is remembered, and master and the branches are looked up again");
  await fallback.page.locator("#include-test").uncheck();
  check(await fallback.page.locator("option[data-development]").count() === 0 && await fallback.page.locator(".development-note").count() === 0,
    "without the box no development entry is listed");
  check(await fallback.page.locator("h1").textContent() === "Update your radio", "the page starts in the browser's language (English)");
  await fallback.page.locator("#ui-language").selectOption("de");
  await fallback.page.waitForFunction((title) => document.querySelector("h1").textContent === title &&
    !document.querySelector("#catalog-state").textContent.includes("..."), de["intro.title"]);
  check(await fallback.page.locator("h1").textContent() === de["intro.title"] &&
    (await scriptsRow.getByRole("button", { name: de["packages.download"] }).count()) === 1, "switching to German translates the page and the package rows");
  await fallback.page.reload();
  await fallback.page.waitForFunction(() => !document.querySelector("#catalog-state").textContent.includes("..."));
  check(await fallback.page.locator("h1").textContent() === de["intro.title"], "the language choice is kept");
  await fallback.page.locator("#ui-language").selectOption("en");
  await fallback.page.waitForFunction(() => document.querySelector("h1").textContent === "Update your radio" &&
    !document.querySelector("#catalog-state").textContent.includes("..."));
  check(await fallback.page.locator("#install-reason").textContent() === EN["reason.unsupported"], "a browser that cannot write to the card says so beside the button");
  // The activity log is closed until the pilot opens it or an error does.
  check(!(await fallback.page.locator("#activity-log").evaluate((box) => box.open)) && await fallback.page.locator("#activity-text").isHidden(),
    "the activity log starts closed");
  await fallback.page.locator("#activity-log summary").click();
  const log = fallback.page.waitForEvent("download");
  await fallback.page.locator("#save-log").click();
  check((await readFile(await (await log).path(), "utf8")).match(/Hosted catalogue|Gehosteter Katalog/) !== null, "activity log can be saved");

  await fallback.page.locator("#include-test").setChecked(byId("lua-scripts").channel !== "release");
  await scriptsRow.locator("select[data-field=version]").selectOption(byId("lua-scripts").tag);
  const downloaded = fallback.page.waitForEvent("download");
  await scriptsRow.getByRole("button", { name: "Download verified ZIP" }).click();
  const download = await downloaded;
  check(await sha256(await readFile(await download.path())) === byId("lua-scripts").sha256, "unsupported-browser download matches official digest");
  // Kept by the browser: the second time no package is requested, until the cache is cleared.
  const zipRequests = [];
  fallback.page.on("request", (request) => { if (request.url().includes("/packages/")) zipRequests.push(request.url()); });
  const downloadAgain = async () => {
    const saved = fallback.page.waitForEvent("download");
    await scriptsRow.getByRole("button", { name: "Download verified ZIP" }).click();
    const digest = await sha256(await readFile(await (await saved).path()));
    await fallback.page.waitForFunction(() => !document.querySelector("#clear-cache").disabled);
    return digest;
  };
  check(await downloadAgain() === byId("lua-scripts").sha256 && zipRequests.length === 0 &&
    (await fallback.page.locator("#activity-text").textContent()).includes("its SHA-256 still matches"), "a ZIP downloaded before is taken from the browser's cache, checked again");
  await fallback.page.locator("#clear-cache").click();
  await fallback.page.waitForFunction((text) => document.querySelector("#result").textContent === text, EN["status.cacheCleared"]);
  check(await downloadAgain() === byId("lua-scripts").sha256 && zipRequests.length === 1, "Clear cache removes it, and the next download asks the server again");
  await fallback.context.close();

  // One online visit is enough to open offline: a fresh profile, no reload before going offline.
  const fresh = await newContext(false);
  await fresh.page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && (!(await caches.keys()).length || !(await Promise.all((await caches.keys()).map(async (name) => (await caches.open(name)).match(new URL("catalog.json", registration.scope).pathname)))).some(Boolean))) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  });
  await fresh.context.setOffline(true);
  await fresh.page.reload();
  await fresh.page.waitForFunction(() => !document.querySelector("#catalog-state").textContent.includes("..."));
  check((await fresh.page.locator("#catalog-state").textContent()).startsWith("Offline catalogue") &&
    await fresh.page.locator('[data-package="lua-scripts"]').getByRole("button", { name: "Download verified ZIP" }).isDisabled(),
    "after one online visit the page opens offline with its catalogue and offers no downloads");
  await fresh.context.close();

  // A new build deployed while the page is open: its service worker takes over and the page offers
  // to reload, as the desktop app announces a newer updater. The second build is the same files
  // with a changed worker script, which is what a deploy changes for the browser.
  // Served from a copy of the build, so the deploy changes the copy and never the build itself.
  const copy = await mkdtemp(path.join(tmpdir(), "updater-deploy-"));
  try {
    await cp(siteCopy, copy, { recursive: true, filter: (source) => !source.slice(siteCopy.length + 1).startsWith("packages") });
    // This copy's catalogue carries release notes: one body with markup in it, one release that
    // published none. Later it loses the Ethos releases, for the row without releases below.
    const [luaRelease, quietRelease] = catalog.releases.filter((release) => release.packageId === "lua-scripts" && release.channel === "release")
      .sort((a, b) => compareVersions(b.version, a.version));
    const markup = '<img src=x onerror="window.notesRan=1"><script>window.notesRan=2</script>\n## Changes\n- [a link](https://example.org/)';
    // And the Ethos suite's newest release in two languages, whatever languages the build's catalogue holds.
    const suiteRelease = byId("ethos-suite");
    const german = (text) => text.replace(/en\.zip$/, "de.zip");
    const withoutEthos = catalog.releases.filter((release) => release.packageId !== "ethos-suite");
    const trimmed = { ...catalog, releases: [...withoutEthos, suiteRelease,
        { ...suiteRelease, language: "de", asset: german(suiteRelease.asset), file: german(suiteRelease.file) }],
      notes: [ { packageId: "lua-scripts", tag: luaRelease.tag, body: markup }, { packageId: "lua-scripts", tag: quietRelease.tag, body: "" } ] };
    await writeFile(path.join(copy, "catalog.json"), JSON.stringify(trimmed));
    const site = await serveSite(0, copy);
    try {
      const context = await browser.newContext({ locale: "en-US" });
      await context.route("https://api.github.com/**", (route) => route.fulfill({ status: 404, headers: { "Access-Control-Allow-Origin": "*" }, body: "{}" }));
      const page = await context.newPage();
      const address = "http://127.0.0.1:" + site.address().port + "/";
      await page.goto(address);
      await page.evaluate(() => navigator.serviceWorker.ready);
      await page.reload();
      await page.waitForFunction(() => !!navigator.serviceWorker.controller);
      await page.waitForFunction(() => !document.querySelector("#catalog-state").textContent.includes("..."));
      check(await page.locator("#page-update").isHidden(), "no update notice on the build the page started with (nor on the worker's first install)");
      const luaNotes = page.locator('[data-package="lua-scripts"] details.release-notes');
      check(await luaNotes.count() === 1 && !(await luaNotes.evaluate((box) => box.open)) && await luaNotes.evaluate((box) => box.name) === "release-notes",
        "each package shows its release notes, collapsed, one panel open at a time");
      await luaNotes.locator("summary").click();
      const notesText = luaNotes.locator(".notes-text");
      check(await notesText.evaluate((box) => box.children.length) === 0 && (await notesText.textContent()) === markup &&
        await page.evaluate(() => window.notesRan) === undefined,
        "release notes are plain text: markup in the body is shown as written, never parsed or run");
      const notesLinks = await luaNotes.locator(".notes-links a").evaluateAll((links) => links.map((link) => [link.href, link.rel, link.target]));
      const repository = catalog.packages.find((policy) => policy.id === "lua-scripts").repository;
      check(JSON.stringify(notesLinks) === JSON.stringify([ ["https://github.com/" + repository + "/releases/tag/" + luaRelease.tag, "noopener noreferrer", "_blank"],
        ["https://github.com/" + repository + "/blob/master/Releases.md", "noopener noreferrer", "_blank"] ]),
        "the notes link to the release page and the changelog on GitHub, nothing from the body");
      await page.locator('[data-package="lua-scripts"] select[data-field=version]').selectOption(quietRelease.tag);
      check((await page.locator('[data-package="lua-scripts"] .notes-text').textContent()) === "This release has no release notes.",
        "another version shows its own notes; a release without notes says so");
      // The language chosen by hand is remembered for its package.
      await page.locator("#tab-ethos").click();
      await page.locator("#include-test").setChecked(suiteRelease.channel !== "release");
      const suiteLanguage = page.locator('[data-package="ethos-suite"] select[data-field=language]');
      check(await suiteLanguage.inputValue() === "en" && await page.evaluate(() => localStorage.getItem("updater.packageLanguages")) === null,
        "without a choice a package starts in English, and nothing is stored");
      await suiteLanguage.selectOption("de");
      await page.reload();
      await suiteLanguage.waitFor();
      check(await suiteLanguage.inputValue() === "de" && await page.evaluate(() => localStorage.getItem("updater.packageLanguages")) === '{"ethos-suite":"de"}',
        "the language chosen by hand is remembered for its package");
      // Now without any Ethos release (the catalogue is fetched from the network first).
      await writeFile(path.join(copy, "catalog.json"), JSON.stringify({ ...trimmed, releases: withoutEthos }));
      await page.reload();
      await page.waitForFunction(() => !!navigator.serviceWorker.controller && !document.querySelector("#catalog-state").textContent.includes("..."));
      await page.locator("#tab-ethos").click();
      await page.locator("#include-test").check();
      const ethosRow = page.locator('[data-package="ethos-suite"]');
      await page.waitForFunction(() => document.querySelector('[data-package="ethos-suite"] option[data-development]'));
      check(await ethosRow.locator("select[data-field=version]").isDisabled() &&
        await ethosRow.locator("option[data-development]").count() === 1 && await ethosRow.locator(".development-note").count() === 1 &&
        await ethosRow.locator("input[type=checkbox]").isDisabled(),
        "a package without any release still lists master and the branches as desktop-only entries, and cannot be installed");
      await page.locator("#include-test").uncheck();
      await appendFile(path.join(copy, "service-worker.js"), "\n// next build\n");
      await page.evaluate(async () => (await navigator.serviceWorker.ready).update());
      await page.waitForSelector("#page-update:not([hidden])", { timeout: 30_000 });
      check((await page.locator("#page-update").textContent()).includes("A newer version of the updater is available") &&
        await page.locator("#page-reload").isEnabled() && page.url() === address, "a newer build taking over the open page is announced with a Reload button, without reloading by itself");
      await context.close();
    } finally { await new Promise((resolve) => site.close(resolve)); }
  } finally { await rm(copy, { recursive: true, force: true }); }

  // What a row preselects and says about the version on the card, on one card with changing Lua Scripts.
  {
    const { context, page } = await newContext();
    const fill = (key, values = {}, texts = EN) => Object.entries(values).reduce((text, [name, value]) => text.replaceAll("{" + name + "}", value), texts[key]);
    const scripts = catalog.releases.filter((release) => release.packageId === "lua-scripts" && release.channel === "release")
      .sort((a, b) => compareVersions(b.version, a.version)), newest = scripts[0], older = scripts[1];
    const row = page.locator('[data-package="lua-scripts"]'), box = row.locator("input[type=checkbox]");
    const status = row.locator(".installed"), note = row.locator(".standing-note"), version = row.locator("select[data-field=version]");
    const card = async (gr) => { await seed(page, { "RADIO/radio.yml": "board: tx15\nsemver: 2.12.6\n", "SCRIPTS/GR/gr.lua": gr }); await cardSelected(page, "EdgeTX"); };
    const shown = async () => ({ status: await status.textContent(), note: await note.count() ? await note.textContent() : "", chosen: await version.inputValue(), ticked: await box.isChecked() });
    const named = (text) => 'luaVersion = "' + text + '"';
    await card(named(older.version));
    const values = { installed: older.version, version: newest.version };
    check(JSON.stringify(await shown()) === JSON.stringify({ status: fill("packages.updateAvailable", values) + fill("packages.updateSpoken", values), note: "", chosen: newest.tag, ticked: true }),
      "an older version on the card: the newest one is preselected and ticked, and the row names both");
    const heard = await status.ariaSnapshot();
    check(heard.includes(fill("packages.updateSpoken", values)) && !heard.includes("→"), "a screen reader hears the versions in words, without the arrow");
    await page.locator("#ui-language").selectOption("de");
    await page.setViewportSize({ width: 360, height: 740 });
    const place = await status.evaluate((element) => { const own = element.getBoundingClientRect(), row = element.closest(".package"), around = row.getBoundingClientRect(); return { inside: own.left >= around.left && own.right <= around.right && around.right <= innerWidth, fits: row.scrollWidth <= row.clientWidth && element.scrollWidth <= element.clientWidth }; });
    check((await status.textContent()).startsWith(fill("packages.updateAvailable", values, de)) && place.inside && place.fits, "the whole line is readable at 360 px in German, within its row");
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.locator("#ui-language").selectOption("en");
    // Only a choice made by hand outlives a redraw: here the older version, over the box and back.
    await version.selectOption(older.tag);
    await page.locator("#include-test").check(); await page.locator("#include-test").uncheck();
    check(await version.inputValue() === older.tag && (await status.textContent()).startsWith("Update available"), "a version chosen by hand stays, and the row still names the update");
    await card(named(newest.version));
    check(JSON.stringify(await shown()) === JSON.stringify({ status: fill("packages.upToDate", { version: newest.version }), note: "", chosen: newest.tag, ticked: true }),
      "a new card goes back to the rule; the newest version on it is up to date");
    await card(named("999.0.0"));
    check(JSON.stringify(await shown()) === JSON.stringify({ status: fill("packages.installed", { version: "999.0.0" }), note: EN["packages.noteNewer"], chosen: newest.tag, ticked: false }),
      "a version newer than all of them is not ticked for a step back, and the row says why");
    await card(named(newest.version + "-master-0123456789ab"));
    check(JSON.stringify(await shown()) === JSON.stringify({ status: fill("packages.installed", { version: newest.version + "-master-0123456789ab" }), note: EN["packages.noteIncomparable"], chosen: newest.tag, ticked: false }),
      "a development build claims no update and is not ticked");
    // The tick goes with the version it was given for: a test version picked by hand and then hidden does
    // not hand it to an older release.
    const candidate = catalog.releases.find((release) => release.packageId === "lua-scripts" && release.channel !== "release");
    if (candidate) {
      await page.locator("#include-test").check();
      await card(named("999.0.0"));
      await version.selectOption(candidate.tag);
      check(await box.isChecked(), "a test version picked by hand is ticked");
      await page.locator("#include-test").uncheck();
      check(await version.inputValue() === newest.tag && !await box.isChecked(), "hidden again, no older version takes over its tick");
    }
    await card("gr = {}");
    check(JSON.stringify(await shown()) === JSON.stringify({ status: EN["packages.notReadable"], note: "", chosen: newest.tag, ticked: true }), "a version that cannot be read is said so, and stays ticked");
    await context.close();
  }

  const edge = await newContext();
  await edge.page.locator("#activity-log summary").click();
  await seed(edge.page, {
    "RADIO/radio.yml": "board: tx16smk3\nsemver: 2.12.6\n",
    "MODELS/model.yml": "pilot's model",
    "SCRIPTS/GR/gr.lua": 'luaVersion = "0.0.10"',
    "SCRIPTS/GR/settings.lua": "pilot settings",
    "SCRIPTS/TOOLS/gr.lua": "old tool",
    "WIDGETS/GrTool/main.luac": "old bytecode"
  });
  await edge.page.locator("#debug-log").check();
  // A card of the other system than the open tab switches the tab, and the log says so.
  await tab(edge.page, "Ethos").click();
  await cardSelected(edge.page, "EdgeTX");
  check(await selected(edge.page) === "EdgeTX" && (await edge.page.locator("#activity-text").textContent()).includes("switched to the EdgeTX tab"),
    "an EdgeTX card selects the EdgeTX tab by itself");
  const logLines = async (text) => (await edge.page.locator("#activity-text").textContent()).split(text).length - 1;
  await tab(edge.page, "Ethos").click();
  check(await logLines("Switched to the Ethos tab; the selected card is an EdgeTX card") === 1, "a switch by the pilot away from the card's tab is logged once");
  await edge.page.locator("#include-test").check(); await edge.page.locator("#include-test").uncheck();
  check(await logLines("Switched to the Ethos tab; the selected card is an EdgeTX card") === 1, "a re-render logs nothing more");
  await tab(edge.page, "EdgeTX").click();
  const activity = await edge.page.locator("#activity-text").textContent();
  check(/Updater \S+ \| Mozilla/.test(activity) && /Supported: secure=yes, cardAccess=yes/.test(activity), "activity log starts with version, browser and support");
  check(activity.includes("Folder chosen: ") && /Card read: EdgeTX in \d+ ms/.test(activity), "card selection steps are logged");
  check(/read RADIO\/radio\.yml \| \d+ ms/.test(activity) && /list card root \| \d+ ms/.test(activity), "debug log times each card access");
  check(!/open (file|directory) (radio\.bin|radio\.cpuid|sdcard\.cpuid|flash\.cpuid|INFO_UF2\.TXT) /.test(activity) &&
    !/open file (IMAGES|LOGS|MODELS|RADIO|SCREENSHOTS|SOUNDS|TEMPLATES|THEMES|WIDGETS|SCRIPTS) /.test(activity) &&
    activity.split("open directory SCRIPTS |").length - 1 === 1,
    "the card root is read from one listing (no marker, no folder opened as a file) and SCRIPTS is opened once");
  check((await edge.page.locator("label:has(#debug-log)").textContent()).trim() === "Debug log: record every step in detail (for a problem report)",
    "the debug log switch says what it records");
  await edge.page.locator("#debug-log").uncheck();
  check(await edge.page.evaluate(() => localStorage.getItem("updater.debugLog")) === "0", "debug log switch is remembered");
  check(await edge.page.locator("#card-details").textContent().then((text) => text.includes("tx16smk3")), "EdgeTX card and installed software detected");
  check(await edge.page.locator('[data-package="ethos-suite"]').count() === 0, "incompatible software omitted");
  await choose(edge.page, "lua-scripts");
  // A choice survives a round trip through the other tab (an installed package is ticked by
  // default, so a lost choice would come back ticked), and nothing of a hidden tab is installed.
  const scriptsBox = edge.page.locator('[data-package="lua-scripts"] input[type=checkbox]');
  await scriptsBox.uncheck();
  await tab(edge.page, "Ethos").click();
  await tab(edge.page, "EdgeTX").click();
  check(!(await scriptsBox.isChecked()), "an unticked package stays unticked after a round trip through the other tab");
  await scriptsBox.check();
  await tab(edge.page, "Ethos").click();
  check(await edge.page.locator("#install-selected").isDisabled(), "on the other tab the ticked EdgeTX packages are not installable");
  await tab(edge.page, "EdgeTX").click();
  check(await edge.page.locator('[data-package="lua-scripts"] input[type=checkbox]').isChecked() &&
    await edge.page.locator("#install-selected").isEnabled(), "back on the EdgeTX tab the tick is still there");
  // While nothing can be installed the reason stands beside the button; a version chosen by hand ticks
  // its package, a redraw does not.
  const reason = () => edge.page.locator("#install-reason").evaluate((line) => line.hidden ? "" : line.textContent);
  check(await reason() === "", "no reason is shown while the packages can be installed");
  await scriptsBox.uncheck();
  check(await reason() === EN["reason.nothingTicked"] && await edge.page.locator("#install-selected").isDisabled(), "without a tick the page says to tick a package");
  await tab(edge.page, "Ethos").click();
  check(await reason() === EN["reason.otherCard"].replaceAll("{system}", "EdgeTX"), "on the other tab the page says which tab the card belongs to");
  await tab(edge.page, "EdgeTX").click();
  check(!await scriptsBox.isChecked(), "a redraw ticks nothing");
  const scriptsVersion = edge.page.locator('[data-package="lua-scripts"] select[data-field=version]'), kept = await scriptsVersion.inputValue();
  const others = await scriptsVersion.locator("option:not([disabled])").evaluateAll((options) => options.map((option) => option.value));
  await scriptsVersion.selectOption(others.find((value) => value !== kept));
  check(await scriptsBox.isChecked() && await reason() === "" && await edge.page.locator("#install-selected").isEnabled(), "a version chosen by hand ticks its package");
  await scriptsBox.uncheck();
  await tab(edge.page, "Ethos").click(); await tab(edge.page, "EdgeTX").click();
  check(!await scriptsBox.isChecked(), "a tick taken away stays away until the next choice by hand");
  await scriptsVersion.selectOption(kept);
  check(await scriptsBox.isChecked(), "the next choice by hand ticks it again");
  // The status of an action sits right below the tab rows and stays at the top of the window while
  // it runs, with Cancel beside it and the notice to keep the page open.
  await edge.page.evaluate(() => window.scrollTo(0, 0));
  check(await edge.page.locator("#action-bar").isHidden(), "the status bar is not shown while nothing runs");
  // Every text the status line shows during the installation, to see it never reads Ready while busy.
  await edge.page.evaluate(() => {
    window.statusTexts = []; window.stepTexts = [];
    new MutationObserver(() => window.stepTexts.push(document.querySelector("#run-steps [aria-current]")?.dataset.step ?? "")).observe(document.querySelector("#run-steps"), { childList: true });
    new MutationObserver(() => { if (document.querySelector("#action-bar").classList.contains("busy")) window.statusTexts.push(document.querySelector("#progress-label").textContent); })
      .observe(document.querySelector("#progress-label"), { childList: true, characterData: true, subtree: true });
  });
  await edge.page.locator("#install-selected").click();
  const sticky = await (await edge.page.waitForFunction(() => {
    const bar = document.querySelector("#action-bar");
    if (!bar.classList.contains("busy") || bar.hidden) return false;
    window.scrollTo(0, 0);
    const tabs = document.querySelector("#source-tabs").getBoundingClientRect(), panel = document.querySelector("#system-main").getBoundingClientRect();
    const place = bar.getBoundingClientRect();
    const under = place.top >= tabs.bottom && place.top - tabs.bottom < 40 && place.bottom <= panel.top;
    window.scrollTo(0, document.documentElement.scrollHeight);
    return { under, label: document.querySelector("#progress-label").textContent, top: bar.getBoundingClientRect().top, cancel: !document.querySelector("#cancel-action").hidden, keep: !document.querySelector("#keep-open").hidden,
      keepText: document.querySelector("#keep-open").textContent };
  }, undefined, { polling: "raf", timeout: 60_000 })).jsonValue();
  check(!["", "Ready.", "Installation complete."].includes(sticky.label), "the first status of an action is its own, not what was left there");
  check(sticky.under, "while an action runs its status and progress are right below the tab rows, above the panels");
  check(Math.abs(sticky.top) < 2, "while the action runs the status stays at the top of the window when the page is scrolled");
  check(sticky.cancel && sticky.keep && sticky.keepText === EN["action.keepOpen"], "Cancel and the keep-open notice are shown while it runs");
  check(await tab(edge.page, "Ethos").isDisabled() && await tab(edge.page, "EdgeTX").isDisabled() &&
    await edge.page.locator("#tab-download").isDisabled() && await edge.page.locator("#tab-local").isDisabled(), "the tabs and the source tabs are disabled while an action runs");
  const installed = await waitOperation(edge.page);
  const texts = await edge.page.evaluate(() => window.statusTexts);
  check(texts.includes("Checking the card…") && !texts.includes("Ready."), "the status says the card is being checked and never reads Ready while the action runs");
  check(await edge.page.locator("#action-bar").isVisible() && !await edge.page.locator("#action-bar").evaluate((bar) => bar.classList.contains("busy")) &&
    await edge.page.locator("#cancel-action").isHidden() && await edge.page.locator("#keep-open").isHidden(),
    "Cancel and the notice go once the action is over; the steps and the result stay in the status bar");
  const ended = await edge.page.evaluate(() => ({ steps: [...document.querySelectorAll("#run-steps .step")].map((row) => row.className + " " + row.dataset.step),
    title: document.querySelector("#run-title").textContent, time: document.querySelector("#run-time").textContent, outcome: document.querySelector("#run-outcome").textContent }));
  check(ended.steps.length >= 6 && ended.steps.every((row) => row.startsWith("step done ")) && ended.steps[0].endsWith(" download"), "every step is ticked at the end");
  check(/ files new, .* replaced, .* unchanged, .* removed\./.test(ended.outcome) && /^Took \d+:\d\d$/.test(ended.time) && /package \d of \d|\d/.test(ended.title),
    "at the end the summary names the files and the time: " + ended.outcome);
  await edge.page.locator("#ui-language").selectOption("de");
  await edge.page.waitForFunction(() => / ersetzt, /.test(document.querySelector("#run-outcome").textContent) && !document.querySelector("#ui-language").disabled);
  check(await edge.page.locator("#action-bar").isVisible() && await edge.page.locator("#result").isVisible(), "the outcome is still there in another language");
  await edge.page.locator("#ui-language").selectOption("en");
  await edge.page.waitForFunction(() => / files new/.test(document.querySelector("#run-outcome").textContent) && !document.querySelector("#ui-language").disabled);
  const seen = await edge.page.evaluate(() => window.stepTexts);
  check(seen.some((text) => text.includes("prepare") || text.includes("place")) && seen.length > 3, "the steps moved on while the installation ran");
  const locks = await edge.page.evaluate(() => window.wakeLocks);
  check(locks.held >= 1 && locks.released === locks.held, "the screen is kept on while the action runs (Screen Wake Lock) and let go after");
  const installLog = await edge.page.locator("#activity-text").textContent();
  check(installLog.includes("Removing temporary files") && /Verifying installation took \d+\.\d s/.test(installLog) &&
    /files are on the card in the same size/.test(installLog), "the log names each phase with the time it took, the unchanged files and the cleanup");
  check(installed.includes("Installed 1 package"), "the selected actual EdgeTX package installed through the UI");
  check((await read(edge.page, "SCRIPTS/GR/gr.lua")).includes("luaVersion") && await read(edge.page, "SCRIPTS/TOOLS/gr.lua") !== "old tool",
    "Lua scripts release read back");
  check(await read(edge.page, "SCRIPTS/GR/settings.lua") === "pilot settings", "pilot settings preserved");
  check(await read(edge.page, "MODELS/model.yml") === "pilot's model", "model preserved");
  check(await read(edge.page, "WIDGETS/GrTool/main.luac") === null, "stale entry bytecode removed");

  // Cancel through the page: each card read and write is slowed down, so the press lands while the
  // installation runs. Before staging nothing is written; during staging the installation stops
  // after the current file and Resume finishes it.
  // Its test.lua differs from the next fixture's, so that one has it to move again.
  const cancelZip = zipFiles({ ...luaFiles, "SCRIPTS/GR/gr.lua": 'luaVersion = "1.0.7"', "SCRIPTS/GR/MSP/test.lua": "code of the cancelled run",
    "SCRIPTS/GR/MSP/more.lua": "more code ".repeat(50) });
  const cancelAt = async (phaseName, before = async () => {}) => {
    await edge.page.evaluate(() => {
      const proto = FileSystemFileHandle.prototype, folders = FileSystemDirectoryHandle.prototype;
      window.slowCard = { getFile: proto.getFile, createWritable: proto.createWritable, values: folders.values };
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const slow = (original) => async function (...args) { await wait(250); return original.apply(this, args); };
      proto.getFile = slow(proto.getFile); proto.createWritable = slow(proto.createWritable);
      folders.values = async function* () { await wait(250); yield* window.slowCard.values.call(this); };
    });
    edge.page.dialogs = [];
    await edge.page.locator("#tab-local").click();
    await edge.page.locator("#local-sha").fill("");
    await edge.page.locator("#local-file").setInputFiles({ name: "cancel.zip", mimeType: "application/zip",
      buffer: Buffer.from(cancelZip) });
    await edge.page.locator("#install-local").click();
    await edge.page.waitForFunction((name) => document.querySelector("#progress-label").textContent.startsWith(name), phaseName, { polling: "raf", timeout: 60_000 });
    await before();
    await edge.page.locator("#cancel-action").click();
    await edge.page.waitForFunction(() => !document.querySelector("#choose-card").disabled, undefined, { timeout: 120_000 });
    await edge.page.evaluate(() => { const proto = FileSystemFileHandle.prototype; proto.getFile = window.slowCard.getFile; proto.createWritable = window.slowCard.createWritable;
      FileSystemDirectoryHandle.prototype.values = window.slowCard.values; });
    const outcome = { message: await edge.page.locator("#result").textContent(), log: await edge.page.locator("#activity-text").textContent() };
    await edge.page.locator("#local-file").setInputFiles([]); // what was found in it goes with it
    await edge.page.locator("#tab-download").click();
    return outcome;
  };
  let cancelled = await cancelAt("Comparing with the card");
  check(cancelled.message === "Cancelled. Nothing was written to the card." && cancelled.log.includes("Cancelled by the user: Comparing with the card") &&
    await edge.page.locator("#recovery").isHidden() && await read(edge.page, "GRUPDATE/transaction.json") === null, "Cancel before staging stops with nothing written, and the log says where");
  let lockedAgain = false, asked = "";
  check(!(await edge.page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })))), "the page closes without a question once nothing runs");
  cancelled = await cancelAt("Staging package", async () => {
    // A reload while the card is written: the browser asks, and a "stay" leaves the installation running.
    edge.page.answerDialog = (dialog) => { asked = dialog.type(); return dialog.dismiss(); };
    await edge.page.reload({ timeout: 2_000 }).catch(() => {});
    edge.page.answerDialog = undefined;
    // The page goes to the background and comes back, as on a tablet whose app is left for a moment.
    lockedAgain = await edge.page.evaluate(() => {
      const before = window.wakeLocks.held;
      const show = (state) => { Object.defineProperty(document, "visibilityState", { configurable: true, value: state }); document.dispatchEvent(new Event("visibilitychange")); };
      show("hidden"); show("visible");
      delete document.visibilityState;
      return new Promise((resolve) => setTimeout(() => resolve(window.wakeLocks.held === before + 1), 50));
    });
  });
  check(asked === "beforeunload", "the browser asks before the page is reloaded while an installation runs");
  check(lockedAgain && cancelled.log.includes("The page was hidden while the action ran.") && cancelled.log.includes("The page is in view again."),
    "a page hidden while an action runs is logged, and the screen lock is taken again on return");
  check(cancelled.message.startsWith("Cancelled after the current file.") && cancelled.log.includes("Cancelled by the user: Staging package") &&
    await edge.page.locator("#recovery").isVisible(), "Cancel during staging stops after the current file and offers to resume");
  await edge.page.locator("#repair-file").setInputFiles({ name: "cancel.zip", mimeType: "application/zip",
    buffer: Buffer.from(cancelZip) });
  check((await waitOperation(edge.page)).includes("Recovery") && (await read(edge.page, "SCRIPTS/GR/gr.lua")).includes("1.0.7"), "the cancelled installation is finished by Resume with the ZIP");

  // Prepared files of a release that is in no catalogue any more: Resume finds the kept ZIP by itself.
  const keptZip = zipFiles({ ...luaFiles, "SCRIPTS/GR/gr.lua": 'luaVersion = "1.0.8"', "SCRIPTS/GR/MSP/test.lua": "kept code" }), keptRelease = localRelease("lua-scripts", keptZip, "1.0.8");
  await edge.page.evaluate(async ({ release, data }) => {
    const { BrowserCardStore } = await import("/app/browser-store.js");
    const { installPackage } = await import("/app/transaction.js");
    const controller = new AbortController();
    await installPackage(new BrowserCardStore(await navigator.storage.getDirectory()), release, new Uint8Array(data),
      (event) => { if (event.phase === "Staging package") controller.abort(); }, { signal: controller.signal }).catch(() => {});
  }, { release: keptRelease, data: Array.from(keptZip) });
  await cardSelected(edge.page, "EdgeTX");
  check(await edge.page.locator("#resume").isEnabled(), "Resume can be pressed while files are prepared, whatever the catalogue holds");
  await edge.page.locator("#resume").click();
  await assert.rejects(waitOperation(edge.page), /Original ZIP unavailable in the catalogue\. Choose the original file\./);
  await edge.page.evaluate(async ({ release, data }) => {
    const { ZipCache } = await import("/app/zip-cache.js");
    await new ZipCache().put(release, new Uint8Array(data));
  }, { release: keptRelease, data: Array.from(keptZip) });
  await edge.page.locator("#resume").click();
  check((await waitOperation(edge.page)).includes("Recovery") && (await read(edge.page, "SCRIPTS/GR/gr.lua")).includes("1.0.8"),
    "Resume finishes the prepared installation from the kept ZIP");

  // The browser grants the screen lock only after the action is over (the question was declined).
  const lockCount = await edge.page.evaluate(() => { window.wakeDelay = 300; return { ...window.wakeLocks }; });
  await edge.page.locator('[data-package="lua-scripts"] input[type=checkbox]').check();
  edge.page.answerDialog = (dialog) => dialog.dismiss();
  await edge.page.locator("#install-selected").click();
  await edge.page.waitForFunction((count) => window.wakeLocks.held > count.held, lockCount);
  edge.page.answerDialog = undefined;
  await edge.page.waitForFunction((count) => window.wakeLocks.released - count.released === window.wakeLocks.held - count.held, lockCount, { timeout: 5_000 });
  check(true, "a screen lock granted after the action is over is let go at once");
  await edge.page.evaluate(() => { window.wakeDelay = 0; });

  const fixture = zipFiles({ ...luaFiles, "SCRIPTS/GR/gr.lua": 'luaVersion = "1.1.0"' });
  const fixtureRelease = localRelease("lua-scripts", fixture, "1.1.0");
  const moved = await edge.page.evaluate(async ({ release, data }) => {
    const { BrowserCardStore } = await import("/app/browser-store.js");
    const { installPackage } = await import("/app/transaction.js");
    const store = new BrowserCardStore(await navigator.storage.getDirectory());
    // Files are moved into place where the browser can (OPFS can); the card goes away at one of
    // them, so that move and the copy it would fall back to both fail.
    const original = { write: store.write.bind(store), move: store.move.bind(store) };
    let moves = 0;
    const removed = (path) => { if (path === "SCRIPTS/GR/MSP/test.lua") throw new Error("Simulated card removal"); };
    store.write = async (path, bytes) => { removed(path); await original.write(path, bytes); };
    store.move = async (from, to) => { removed(to); await original.move(from, to); moves++; };
    try { await installPackage(store, release, new Uint8Array(data)); }
    catch (error) { if (!String(error).includes("Simulated card removal")) throw error; }
    return moves;
  }, { release: fixtureRelease, data: Array.from(fixture) });
  check(moved > 0, "staged files are moved into place in the browser (FileSystemHandle.move)");
  await cardSelected(edge.page, "EdgeTX");
  check(await edge.page.locator("#recovery").isVisible() && await edge.page.locator("#cancel").isHidden(), "applying transaction displayed as recovery-only");
  // gr.lua names another version in the same size, so the interrupted run had left it to its final
  // check: only the ZIP has the new one, and this ZIP is in no catalogue.
  await edge.page.locator("#resume").click();
  await assert.rejects(waitOperation(edge.page), /Original ZIP unavailable in the catalogue\. Choose the original file\./);
  check(await edge.page.locator("#recovery").isVisible() && !(await read(edge.page, "SCRIPTS/GR/gr.lua")).includes("1.1.0"),
    "Resume without the ZIP asks for it and changes nothing");
  await edge.page.locator("#repair-file").setInputFiles({ name: "fixture.zip", mimeType: "application/zip", buffer: Buffer.from(fixture) });
  check((await waitOperation(edge.page)).includes("Recovery") && await edge.page.locator("#recovery").isHidden(), "UI finishes the interrupted application with the ZIP");
  check((await read(edge.page, "SCRIPTS/GR/gr.lua")).includes("1.1.0"), "recovered package version verified");

  // A FAT card under Windows refused a file call with InvalidStateError for a moment after the file
  // was written. Chrome's own getFile() is made to refuse the first N calls for one file after each
  // write (on this card, real OPFS handles): the store retries up to three times and says so in the
  // page's activity log.
  const settling = async (count, error = "InvalidStateError") => {
    const before = (await edge.page.locator("#activity-text").textContent()).length;
    const outcome = await edge.page.evaluate(async ({ release, data, count, error }) => {
    const { BrowserCardStore, setRetryPauses } = await import("/app/browser-store.js");
    const { installPackage, resumeInstallation, pendingTransaction } = await import("/app/transaction.js");
    setRetryPauses([0, 0, 0]);
    const proto = FileSystemFileHandle.prototype, getFile = proto.getFile, createWritable = proto.createWritable;
    let left = 0, refused = 0;
    proto.createWritable = async function (...args) {
      const stream = await createWritable.apply(this, args), close = stream.close.bind(stream), name = this.name;
      stream.close = async () => { await close(); if (name === "test.lua") left = count; };
      return stream;
    };
    proto.getFile = async function () {
      if (this.name === "test.lua" && left > 0) { left--; refused++; throw new DOMException("An operation that depends on state cached in an interface object was made but the state had changed since it was read from disk.", error); }
      return getFile.call(this);
    };
    const store = new BrowserCardStore(await navigator.storage.getDirectory());
    let failure = null, resumed = false;
    try { await installPackage(store, release, new Uint8Array(data)); }
    catch (reason) { failure = reason.name + ": " + reason.message; }
    finally { proto.getFile = getFile; proto.createWritable = createWritable; setRetryPauses([100, 300, 1000]); }
    if (failure && await pendingTransaction(store)) { await resumeInstallation(store, new Uint8Array(data)); resumed = !await pendingTransaction(store); }
    return { failure, refused, resumed };
    }, { release: localRelease("lua-scripts", settleZip(count, error), "1.1.9"), data: Array.from(settleZip(count, error)), count, error });
    const log = (await edge.page.locator("#activity-text").textContent()).slice(before).split("\n");
    return { ...outcome, retries: log.map((line) => line.replace(/^\[.*?\] /, "")).filter((line) => line.startsWith("Retrying ")) };
  };
  // Each run brings other bytes for the file, so it is written (and refused) again.
  const settleZip = (count, error) => zipFiles({ ...luaFiles, "SCRIPTS/GR/gr.lua": 'luaVersion = "1.1.9"', "SCRIPTS/GR/MSP/test.lua": "settled code " + count + error });
  let settled = await settling(1);
  check(!settled.failure && settled.refused > 0 && settled.retries.length === settled.refused &&
    settled.retries.includes("Retrying read GRUPDATE/staging/SCRIPTS/GR/MSP/test.lua: Chrome refused it with InvalidStateError (attempt 1 of 3)") &&
    await read(edge.page, "SCRIPTS/GR/MSP/test.lua") === "settled code 1InvalidStateError", "a file Chrome refuses once after each write is read on a retry, logged");
  settled = await settling(3);
  check(!settled.failure && settled.retries.some((line) => line.endsWith("(attempt 3 of 3)")), "refused three times after a write, the file is still installed");
  settled = await settling(4);
  check(settled.failure?.startsWith("InvalidStateError: An operation that depends on state cached") && settled.retries.length === 3 && settled.resumed &&
    await read(edge.page, "SCRIPTS/GR/MSP/test.lua") === "settled code 4InvalidStateError", "refused four times, the installation stops with the error and Resume finishes it");
  settled = await settling(1, "NotReadableError");
  check(settled.failure?.startsWith("NotReadableError") && settled.retries.length === 0 && settled.refused === 1, "any other DOMException is not retried");

  const en = JSON.parse(await readFile(new URL("../i18n/en.json", import.meta.url), "utf8"));
  // One local ZIP through the form: the SHA-256 field may stay empty, the version is read from the ZIP.
  const installLocal = async (bytes, sha = "", name = "local.zip") => {
    edge.page.dialogs = [];
    await edge.page.locator("#local-sha").fill(sha);
    await edge.page.locator("#local-file").setInputFiles({ name, mimeType: "application/zip", buffer: Buffer.from(bytes) });
    await edge.page.locator("#install-local").click();
    await edge.page.waitForFunction(() => !document.querySelector("#choose-card").disabled, undefined, { timeout: 240_000 });
    return { message: await edge.page.locator("#result").textContent(), found: await edge.page.locator("#local-found").textContent(),
      warning: await edge.page.locator("#local-found").evaluate((box) => box.classList.contains("warning")),
      error: await edge.page.locator("#result").evaluate((box) => box.classList.contains("error")) };
  };
  // On a 1366x768 laptop screen both install buttons are in view from the top of the page, with
  // the releases listed (test versions off, the default), as on a page just opened: without the outcome
  // of an installation above them.
  const size = edge.page.viewportSize();
  const testShown = await edge.page.locator("#include-test").isChecked();
  await edge.page.locator("#include-test").setChecked(false);
  await edge.page.setViewportSize({ width: 1366, height: 768 });
  await edge.page.evaluate(() => { document.querySelector("#action-bar").hidden = true; });
  await edge.page.evaluate(() => window.scrollTo(0, 0));
  const inView = (id) => edge.page.locator("#" + id).evaluate((item) => { const box = item.getBoundingClientRect(); return box.bottom > box.top && box.bottom <= window.innerHeight; });
  const downloadInView = await inView("install-selected");
  await edge.page.locator("#tab-local").click();
  check(downloadInView && await inView("install-local"), "at 1366x768 the install button of each source tab is in view");
  await edge.page.setViewportSize(size);
  await edge.page.locator("#tab-download").click();
  await edge.page.locator("#include-test").setChecked(testShown);
  await edge.page.locator("#tab-local").click();
  check(await edge.page.locator("#local-version").count() === 0 && await edge.page.locator("#local-language").count() === 0,
    "the local ZIP form has no Version or Language field");
  check(!(await edge.page.locator("#local-sha").evaluate((field) => field.required)) &&
    (await edge.page.locator("#local-sha-hint").textContent()) === en["local.shaHint"], "the SHA-256 field is optional and says so");
  check(await edge.page.locator("#local-sha").evaluate((field) => { field.value = ""; field.focus(); return true; }) &&
    (await (async () => { const v = "sha256:" + "a".repeat(64); await edge.page.locator("#local-sha").fill(v);
      const got = await edge.page.locator("#local-sha").inputValue(); await edge.page.locator("#local-sha").fill(""); return got === v; })()),
    "a SHA-256 pasted with GitHub's sha256: prefix is not cut off by the field");
  const localBytes = zipFiles({ ...luaFiles, "SCRIPTS/GR/gr.lua": 'luaVersion = "1.2.0" -- longer, so it is written' });
  await edge.page.locator("#debug-log").check();
  let local = await installLocal(localBytes, await sha256(localBytes));
  await edge.page.locator("#debug-log").uncheck();
  const steps = await edge.page.locator("#activity-text").textContent();
  check(/Local ZIP local\.zip: \d+ bytes, SHA-256 [0-9a-f]{64}/.test(steps) && steps.includes("Local ZIP: the entered SHA-256 matches") &&
    steps.includes("Install lua-scripts 1.2.0 (local.zip, ") && /reading the archive \| \d+ ms/.test(steps) &&
    steps.includes("Journal: phase staging") && steps.includes("stage SCRIPTS/GR/gr.lua: written") &&
    /place SCRIPTS\/GR\/gr\.lua: (moved|copied)/.test(steps) && /Verifying installation: \d+ files \| \d+ ms/.test(steps) &&
    /Cleanup: \d+ temporary files/.test(steps), "the debug log names every step of an installation with its file or count and duration");
  check(!local.error && local.message.includes("Local ZIP verified"), "local ZIP verifies and installs through form");
  check(local.found === "Package: Gripora Lua Scripts\nVersion: 1.2.0\n" + en["local.checkChecksum"] && edge.page.dialogs[0].includes("Gripora Lua Scripts 1.2.0"),
    "the package detected and the version read from the ZIP are shown before the confirmation and named in it");
  check(steps.includes("Local ZIP: no published release matches") && steps.includes("Local ZIP: layout candidates: lua-scripts") &&
    steps.includes("Local ZIP: package lua-scripts (layout)"), "the debug log names each step of the package detection");
  check(await read(edge.page, "SCRIPTS/GR/settings.lua") === "pilot settings", "settings preserved through recovery and local ZIP");

  local = await installLocal(localBytes, "0".repeat(64));
  check(local.error && local.message === en["error.hashMismatch"] && edge.page.dialogs.length === 0, "a wrong SHA-256 is refused before any question");
  local = await installLocal(localBytes, "not a checksum");
  check(local.error && local.message === en["error.hashFormat"], "a malformed SHA-256 is refused");

  const unknownBytes = zipFiles({ ...luaFiles, "SCRIPTS/GR/gr.lua": 'luaVersion = "9.9.9"' });
  edge.page.answerDialog = (dialog) => dialog.dismiss();
  local = await installLocal(unknownBytes);
  check(edge.page.dialogs.length === 1 && edge.page.dialogs[0].startsWith(en["local.unverified"]) && local.warning &&
    local.found === "Package: Gripora Lua Scripts\nVersion: 9.9.9\n" + en["local.unverified"], "an empty SHA-256 and no published release: the warning, then a confirmation");
  check(local.message === en["local.cancelled"] && (await read(edge.page, "SCRIPTS/GR/gr.lua")).includes("1.2.0") &&
    await read(edge.page, "GRUPDATE/transaction.json") === null, "cancelled there, nothing is installed");
  edge.page.answerDialog = undefined;
  local = await installLocal(unknownBytes);
  const unverifiedLog = await edge.page.locator("#activity-text").textContent();
  check(!local.error && local.message === en["local.doneUnverified"] && (await read(edge.page, "SCRIPTS/GR/gr.lua")).includes("9.9.9") &&
    unverifiedLog.includes(en["local.unverifiedShort"]) && !unverifiedLog.split("\n").at(-2).includes("verified and installed"),
    "confirmed, it installs and neither the result nor the log calls it verified");

  const official = byId("lua-scripts");
  const publishedBytes = new Uint8Array(await (await fetch(url + official.file)).arrayBuffer());
  local = await installLocal(publishedBytes, "", "renamed.zip");
  check(!local.error && local.message.includes("Local ZIP verified") && local.found.includes(en["local.checkOfficial"]) &&
    local.found.startsWith("Package: Gripora Lua Scripts\nVersion: " + official.version) && !edge.page.dialogs[0].includes(en["local.unverified"]),
    "an empty SHA-256 and a published release: treated as that release, without the warning");
  // Its gr.lua, as the ZIP holds it (the 0.0.46 Lua Scripts still name 2.3.0 in it).
  const officialScripts = new TextDecoder().decode(await readZip(publishedBytes).find((entry) => entry.name === "SCRIPTS/GR/gr.lua").data());
  check(await read(edge.page, "SCRIPTS/GR/gr.lua") === officialScripts, "the published release is on the card");
  check(await edge.page.locator("#local-found details.release-notes").count() === 1, "a local ZIP that is a published release shows that release's notes");

  const noVersion = zipFiles({ ...luaFiles, "SCRIPTS/GR/gr.lua": "return {}" });
  edge.page.answerDialog = (dialog) => dialog.dismiss();
  local = await installLocal(noVersion, await sha256(noVersion));
  check(local.found.startsWith("Package: Gripora Lua Scripts\nVersion: unknown") && edge.page.dialogs[0].includes("Gripora Lua Scripts unknown"),
    "a package that names no version is shown as unknown");
  await edge.page.locator("#local-sha").fill("a");
  check(await edge.page.locator("#local-found").isHidden(), "a changed checksum clears what was found for the earlier one");
  const refusedLocal = async (bytes, text, label) => {
    const before = await read(edge.page, "SCRIPTS/GR/gr.lua");
    local = await installLocal(bytes);
    check(local.error && local.message === text && edge.page.dialogs.length === 0 && await edge.page.locator("#local-found").isHidden() &&
      await read(edge.page, "GRUPDATE/transaction.json") === null && await read(edge.page, "SCRIPTS/GR/gr.lua") === before, label);
  };
  await refusedLocal(zipFiles(ethosFiles), en["error.localOtherTab"].replace("{name}", "Gripora Suite for Ethos").replace("{system}", "Ethos"),
    "an Ethos ZIP on the EdgeTX tab is refused with the tab it belongs to, before any question, nothing written");
  await refusedLocal(zipFiles({ "README.md": "x", "docs/a.txt": "y" }), en["error.localUnknown"]
    .replace("{packages}", "Gripora Lua Scripts, Gripora Suite for Ethos").replace("{found}", "README.md, docs"),
    "a ZIP that is no known package is refused naming what it holds");
  await refusedLocal(zipFiles({ ...ethosFiles, ...luaFiles }), en["error.localAmbiguous"].replace("{packages}", "Gripora Lua Scripts, Gripora Suite for Ethos"),
    "a ZIP that matches more than one package is refused");
  edge.page.answerDialog = undefined;
  check(edge.errors.length === 0, "EdgeTX UI no uncaught errors");
  await edge.context.close();

  const ethos = await newContext();
  await ethos.page.locator("#activity-log summary").click();
  await seed(ethos.page, { "sdcard.cpuid": "marker", "scripts/grsuite/main.lua": "local version = {major=0, minor=1, revision=0}", "scripts/other/main.lua": "other app", "models/model.bin": "pilot model" });
  await tab(ethos.page, "Ethos").click();
  await ethos.page.locator("#switch-ethos").click();
  await waitOperation(ethos.page);
  check(JSON.stringify(await ethos.page.evaluate(() => window.hidReport)) === "[0,129,105]", "mocked Ethos storage-mode report ID and payload");
  const order = await ethos.page.evaluate(() => [...document.querySelectorAll(".card-panel button:not([hidden])")].map((b) => b.id).filter((id) => id === "switch-ethos" || id === "choose-card"));
  check(JSON.stringify(order) === '["switch-ethos","choose-card"]' && (await ethos.page.locator("#switch-ethos").textContent()).startsWith("1.") &&
    (await ethos.page.locator("#choose-card").textContent()).startsWith("2."), "step 1 (storage mode) comes before step 2 (the drive)");
  await ethos.page.evaluate(() => window.fireHid("connect"));
  check((await ethos.page.locator("#ethos-state").textContent()).includes("debug mode"), "an Ethos radio in debug mode is shown");
  await ethos.page.evaluate(() => window.fireHid("disconnect"));
  check((await ethos.page.locator("#ethos-state").textContent()).includes("no longer in its debug mode"), "the radio leaving debug mode is shown");
  check(await ethos.page.locator("#card-hint").textContent() === (await readFile(new URL("../i18n/en.json", import.meta.url), "utf8").then(JSON.parse))["ethos.chooseNow"] &&
    await ethos.page.locator("#choose-card").evaluate((b) => b.classList.contains("attention")),
    "after the switch the card panel says to press Choose radio card and points at it");
  await tab(ethos.page, "EdgeTX").click();
  check(!(await ethos.page.locator("#card-hint").evaluate((hint) => hint.classList.contains("card-step"))) &&
    await ethos.page.locator("#card-hint").textContent() !== (await readFile(new URL("../i18n/en.json", import.meta.url), "utf8").then(JSON.parse))["ethos.chooseNow"] &&
    !(await ethos.page.locator("#choose-card").evaluate((b) => b.classList.contains("attention"))), "the Ethos step hint is not shown on the EdgeTX tab");
  await tab(ethos.page, "Ethos").click();
  check(await ethos.page.locator("#card-hint").evaluate((hint) => hint.classList.contains("card-step")), "and comes back on the Ethos tab");
  check(await ethos.page.locator('[data-capability="cardAccess"]').getAttribute("data-available") === "true" &&
    await ethos.page.locator('[data-capability="ethosSwitch"]').getAttribute("data-available") === "true", "the capability box lists card access and the Ethos switch");
  check(JSON.stringify(await ethos.page.evaluate(() => window.hidFilter)) === '[{"vendorId":1155,"productId":22352},{"vendorId":1155,"productId":22336}]', "Ethos chooser is filtered to the expected USB device");
  await cardSelected(ethos.page, "Ethos");
  await choose(ethos.page, "ethos-suite");
  await ethos.page.locator("#install-selected").click();
  check((await waitOperation(ethos.page)).includes("Installed 1 package"), "official Ethos package installs through UI");
  // The published packages name their version in main.lua's suffix.
  check((await read(ethos.page, "scripts/grsuite/main.lua")).includes('suffix = "' + byId("ethos-suite").version + '"'), "Ethos main script read back");
  check(await read(ethos.page, "scripts/other/main.lua") === "other app", "another Ethos app preserved");
  check(await read(ethos.page, "models/model.bin") === "pilot model", "Ethos model preserved");
  check(ethos.errors.length === 0, "Ethos UI no uncaught errors");
  // A long log: the page holds the last lines only, asks for the text's height a few times and not
  // once per line (which laid the whole text out again), and the saved log holds every line.
  const long = await ethos.page.evaluate(() => {
    const log = document.getElementById("activity-text"), box = document.getElementById("debug-log");
    const height = Object.getOwnPropertyDescriptor(Element.prototype, "scrollHeight");
    let asked = 0;
    Object.defineProperty(log, "scrollHeight", { configurable: true, get() { asked++; return height.get.call(this); } });
    for (let i = 0; i < 1500; i++) box.click(); // each writes one line
    return new Promise((resolve) => setTimeout(() => resolve({ asked, shown: log.childNodes.length, text: log.textContent,
      atEnd: log.scrollTop + log.clientHeight >= height.get.call(log) - 2, note: !document.getElementById("log-earlier").hidden }), 400));
  });
  check(long.shown === 500 && long.note, "a long log shows its last 500 lines and says that Save log has them all");
  check(long.asked > 0 && long.asked < 100 && long.atEnd, "the text's height is not asked for with every line, and the log ends at its last line: " + long.asked);
  const longLog = ethos.page.waitForEvent("download");
  await ethos.page.locator("#save-log").click();
  const saved = await readFile(await (await longLog).path(), "utf8");
  const toggles = saved.split("\n").flatMap((line) => / Debug log (on|off)$/.exec(line)?.[1] ?? []);
  check(toggles.length === 1500 && toggles.every((state, i) => state === (i % 2 ? "off" : "on")) && saved.includes("Updater "),
    "the saved log holds every line in its order, the ones no longer shown too");
  check(long.text.split("\n").length === 501 && saved.endsWith(long.text), "the lines shown are the last ones of the saved log");
  await ethos.context.close();
  console.log(channel + ": " + checks + " UI checks passed (OPFS only).");
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
  await rm(siteCopy, { recursive: true, force: true });
}
