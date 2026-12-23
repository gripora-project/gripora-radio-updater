import type { Catalog, InstalledPackage, PackageId, Progress, Release } from "./model.js";
import { arrayBuffer } from "./hash.js";
import { canSwitchEthos, ethosUsbState, switchEthosToStorage, watchEthos } from "./hid.js";
import { capabilities, environment } from "./capabilities.js";
import { bestBuild, type DesktopRelease, pickRelease, rankBuilds, thisComputer } from "./desktop-download.js";
import { policies, policyFor } from "./policies.js";
import type { Shown, Standing, Tick } from "./selection.js";
import { emptyHint, installReason, preferredRelease, standing, ticked, versionLabel, visibleReleases } from "./selection.js";
import { language, languages, loadLanguage, phase, t, translatePage } from "./i18n.js";
import { type CardSession, type CatalogueSource, UpdaterService } from "./service.js";
import { SourceMissing } from "./transaction.js";
import { debug, note, setTraceSink, setVerbose } from "./trace.js";
import { Cancelled, cancelledKey, SpaceError } from "./store.js";
import { RunView } from "./run-view.js";
import { mayBeCardFault } from "./card-fault.js";
import { discoverVersionEntries, type VersionEntry, versionEntry } from "./branches.js";
import { PageUpdate } from "./page-update.js";
import { examineLocalZip, type LocalZip, LocalZipError } from "./local.js";
import { UNKNOWN_VERSION } from "./catalog.js";
import { changelogPage, notesFor, releasePage } from "./release-notes.js";

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const button = (id: string) => el<HTMLButtonElement>(id);
const input = (id: string) => el<HTMLInputElement>(id);
const select = (id: string) => el<HTMLSelectElement>(id);
const service = new UpdaterService();
const base = new URL("./", location.href);
let catalogue: Catalog | null = null;
let catalogueSource: CatalogueSource = "hosted";
let session: CardSession | null = null;
// Busy from the start until the language and the first catalogue load are under way, so a
// click during start-up cannot swallow that first load.
let busy = true;
let catalogueFailed = false;
// Remembered between visits, as the desktop app keeps them in its settings file: "Include test
// versions", and per package the language the pilot chose by hand.
const INCLUDE_TEST_KEY = "updater.includeTest", LANGUAGES_KEY = "updater.packageLanguages";
const packageLanguages: Record<string, string> = (() => {
  try {
    const stored = JSON.parse(localStorage.getItem(LANGUAGES_KEY) ?? "{}");
    return Object.fromEntries(Object.entries(stored && typeof stored === "object" ? stored : {}).filter(([, value]) => typeof value === "string")) as Record<string, string>;
  } catch { return {}; }
})();
/** What a row installs. `picked`: the version or language was chosen by hand and stays until another card
 * is chosen; `tick`: the tick the pilot set or took away (also after an installation), with what it was given for. */
const choices = new Map<PackageId, { release: Release; checked: boolean; picked: boolean; tick: Tick | null }>();
const shownOf = (release: Release): Shown => ({ id: release.tag, language: release.language });
// The radio system whose steps and packages are shown: the recognised card's, else the last one
// chosen, else EdgeTX simply as the first in alphabetical order. The same rule as the desktop app.
type SystemTab = "EdgeTX" | "Ethos";
const TAB_KEY = "updater.systemTab";
let systemTab: SystemTab = (() => {
  try { const stored = localStorage.getItem(TAB_KEY); return stored === "Ethos" || stored === "EdgeTX" ? stored : "EdgeTX"; }
  catch { return "EdgeTX"; }
})();
// Below them, where the package comes from: "download" (the published releases) or "local" (a ZIP
// the pilot has). Download first; the choice is kept per system tab. The same rule as the desktop app.
type SourceTab = "download" | "local";
const SOURCE_KEY = "updater.sourceTab";
const sourceTabs: Record<SystemTab, SourceTab> = (() => {
  const kept: Record<SystemTab, SourceTab> = { EdgeTX: "download", Ethos: "download" };
  try {
    const stored = JSON.parse(localStorage.getItem(SOURCE_KEY) ?? "{}");
    for (const system of ["EdgeTX", "Ethos"] as const) if (stored?.[system] === "local") kept[system] = "local";
  } catch { /* the default */ }
  return kept;
})();
// The WAI-ARIA tabs pattern, the same for both tab rows: the open tab is in the Tab order,
// Left/Right/Home/End move the focus between the tabs, Enter or Space (a button's own click) opens
// the focused one.
const rowButtons = (row: string) => [...document.querySelectorAll<HTMLButtonElement>("#" + row + " [role=tab]")];
const tabButtons = () => rowButtons("system-tabs");
function markRow(row: string, label: string, open: (tab: HTMLButtonElement) => boolean) {
  for (const tab of rowButtons(row)) {
    tab.setAttribute("aria-selected", String(open(tab)));
    tab.tabIndex = open(tab) ? 0 : -1;
  }
  document.getElementById(row)?.setAttribute("aria-label", t(label));
}
function wireRow(row: string, choose: (tab: HTMLButtonElement) => void) {
  for (const tab of rowButtons(row)) {
    tab.addEventListener("click", () => choose(tab));
    tab.addEventListener("keydown", (event) => {
      const tabs = rowButtons(row), here = tabs.indexOf(tab);
      const next = { ArrowRight: here + 1, ArrowLeft: here - 1 + tabs.length, Home: 0, End: tabs.length - 1 }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      const target = tabs[next % tabs.length];
      for (const other of tabs) other.tabIndex = other === target ? 0 : -1;
      target.focus();
    });
  }
}
function showTabs() {
  markRow("system-tabs", "tabs.label", (tab) => tab.dataset.system === systemTab);
  markRow("source-tabs", "source.label", (tab) => tab.dataset.source === sourceTabs[systemTab]);
  // Guarded: a page served from an older cached index.html has no source panels.
  const download = document.getElementById("source-download"), local = document.getElementById("source-local");
  if (download) download.hidden = sourceTabs[systemTab] !== "download";
  if (local) local.hidden = sourceTabs[systemTab] !== "local";
}
/** Show the published releases or the local-ZIP form on the open system tab, and remember it. */
function selectSource(source: SourceTab) {
  if (source === sourceTabs[systemTab]) return;
  sourceTabs[systemTab] = source;
  try { localStorage.setItem(SOURCE_KEY, JSON.stringify(sourceTabs)); } catch { /* not remembered */ }
  showTabs();
}
/** Show one system's steps and packages; `byCard` when a recognised card chose it. */
function selectTab(system: SystemTab, byCard = false) {
  if (system === systemTab) return;
  systemTab = system;
  try { localStorage.setItem(TAB_KEY, system); } catch { /* not remembered */ }
  if (byCard) logActivity(t("tabs.switched", { system }));
  // Once per switch by the pilot, not on a re-render: the card does not belong to this tab.
  else if (session && session.card.system !== "unknown" && session.card.system !== system) {
    logActivity(t("tabs.manual", { system, card: session.card.system }));
  }
  showTabs(); showSteps(); showCard(); showEthosState(ethosState); showCapabilities(); renderPackages();
  // What was found in a local ZIP was checked against the other tab.
  showLocalFound(null); updateAvailability();
}
// Master and the official branches per package, looked up once when test versions are first
// shown. The desktop app builds and installs them; the page lists them, disabled, so both show
// the same Version list.
const development = new Map<PackageId, VersionEntry[]>();
let developmentRequested = false;
let developmentRender = false;
function discoverDevelopment() {
  if (developmentRequested) return;
  developmentRequested = true;
  for (const id of Object.keys(policies) as PackageId[]) {
    discoverVersionEntries(id).then((entries) => { development.set(id, entries); },
      (error) => logActivity(t("development.branchesFailed", { package: policyFor(id).name, error: errorText(error) })))
      .then(() => { if (busy) developmentRender = true; else renderPackages(); });
  }
}
// The first lines (version, browser, support) stay when the log is trimmed, so a saved log
// always says where it came from.
/** The lines on the page. The whole text is laid out again whenever the page needs its height, which took
 * about 1 ms per 1000 lines for every new line: most of the time of a long debug run. So the page
 * holds the last lines only; the saved log holds them all. */
const shownLines = 500;
let scrolling = false;
const activityHead: string[] = [];
const activityLines: string[] = [];
let lastPhase = "";
let phaseStarted = 0;
// One-off steps whose duration says nothing; the same list as the desktop app's.
const untimed = ["Unchanged files", "Installation complete"];
/** Log how long the phase that just ended took (shared with the desktop app: status.phaseTook). */
function closePhase() {
  if (lastPhase && !untimed.includes(lastPhase)) {
    logActivity(t("status.phaseTook", { phase: phase(lastPhase), seconds: ((performance.now() - phaseStarted) / 1000).toFixed(1) }));
  }
  lastPhase = "";
}
function logActivity(message: string, head = false) {
  const line = "[" + new Date().toLocaleTimeString() + "] " + message;
  (head ? activityHead : activityLines).push(line);
  const log = el("activity-text");
  // Several debug runs through a whole suite installation (up to about 40 000 lines each).
  if (activityLines.length > 200_000) activityLines.splice(0, 50_000);
  log.append(line + "\n");
  while (log.childNodes.length > shownLines) log.firstChild!.remove();
  // Guarded: a page opened from an older cached index.html has no such line.
  const earlier = document.getElementById("log-earlier");
  if (earlier) earlier.hidden = activityHead.length + activityLines.length <= shownLines;
  // Asking for the height lays the text out: at most ten times a second, not once per line.
  if (!scrolling) {
    scrolling = true;
    window.setTimeout(() => { scrolling = false; log.scrollTop = log.scrollHeight; }, 100);
  }
  button("save-log").disabled = false;
}

function errorText(error: unknown): string { return error instanceof SpaceError ? t("error.spaceFull", { needed: error.needed }) : error instanceof Error ? error.message : String(error); }
function notice(message: string, error = false) {
  const box = el("notice"); box.hidden = !message; box.textContent = message;
  box.classList.toggle("error", error);
}
function result(message: string, error = false) {
  const box = el("result"); box.hidden = !message; box.textContent = message;
  box.classList.toggle("error", error);
  if (message) logActivity(message);
  // The log is closed until something goes wrong; it then shows what led to it.
  if (message && error) el<HTMLDetailsElement>("activity-log").open = true;
  showActionBar();
}
/** The steps of the running installation, in the status bar; shown on until the next action. */
const view = new RunView();
const installedOn = (id: PackageId) => !!session?.card.packages.some((entry) => entry.id === id);
/** One package of an action starts. A card that holds the package keeps it until the new one is complete. */
function beginPackage(release: Release, index = 1, count = 1, source: "download" | null = null) {
  const installed = installedOn(release.packageId);
  view.begin({ name: policyFor(release.packageId).name, version: release.version === UNKNOWN_VERSION ? "" : release.version,
    way: installed ? "staged" : "direct", installed, source, index, count });
}
function progress(event: Progress) {
  view.progress(event);
  if (!reported) { reported = true; showActionBar(); guardClosing(); }
  if (lastPhase !== event.phase) {
    closePhase();
    logActivity(event.phase === "Unchanged files" ? t("status.unchanged", { count: event.done, total: event.total }) : phase(event.phase));
    lastPhase = event.phase; phaseStarted = performance.now();
  }
  const bar = el<HTMLProgressElement>("progress");
  bar.hidden = false; bar.max = Math.max(1, event.total); bar.value = event.total ? event.done : 0;
  el("progress-label").textContent = phase(event.phase) + (event.total && !uncounted.includes(event.phase) ? " | " + event.done + " / " + event.total : "");
  el("progress-file").textContent = event.detail ?? "";
}
// Steps whose count says nothing; the same list as the desktop app's.
const uncounted = ["Checking allocation", "Checking the card"];
function finishProgress(message: string) {
  const bar = el<HTMLProgressElement>("progress"); bar.hidden = false; bar.max = 1; bar.value = 1;
  el("progress-label").textContent = message; el("progress-file").textContent = "";
}

// The status of the running action sits right below the tabs, shown while an action runs and kept
// at the top of the window then, with Cancel beside it for an action on the card; the desktop app has it
// below its tabs too. Guarded: a page served from an older cached index.html has no action bar.
let action: AbortController | null = null;
let reported = false; // whether the running action has reported progress
let installedNow = 0; // packages the running action has finished installing
function showActionBar() {
  const bar = document.getElementById("action-bar");
  // Shown while an action on the card runs, or one that reports progress (a ZIP download); loading
  // the catalogue or another language has nothing to show there.
  const shown = busy && (!!action || reported);
  // Afterwards it stays with what came out of the action, and the steps if there were any.
  if (bar) { bar.hidden = !shown && !view.shown && el("result").hidden; bar.classList.toggle("busy", shown); }
  const cancel = document.getElementById("cancel-action") as HTMLButtonElement | null;
  if (cancel) { cancel.hidden = !busy || !action; cancel.disabled = !!action?.signal.aborted; }
  const keepOpen = document.getElementById("keep-open");
  if (keepOpen) keepOpen.hidden = !busy || !action;
}

function guardClosing() { if (action) window.addEventListener("beforeunload", askBeforeClosing); }
/** While an installation runs the browser asks before the page is closed or reloaded. Its question has
 * the browser's own words; what happens to the card stands beside the progress (action.keepOpen). */
function askBeforeClosing(event: BeforeUnloadEvent) { event.preventDefault(); event.returnValue = ""; }

// An action on the card keeps the screen on where the browser can (the Screen Wake Lock API):
// on a phone or tablet a screen that turns off sends the page to the background, which stopped
// an installation. The lock ends with the page's visibility, so it is asked for again on return.
let wakeLock: { release(): Promise<void> } | null = null;
async function keepAwake(on: boolean) {
  const locks = (navigator as Navigator & { wakeLock?: { request(type: "screen"): Promise<{ release(): Promise<void> }> } }).wakeLock;
  if (!on) { const held = wakeLock; wakeLock = null; await held?.release().catch(() => {}); return; }
  if (!locks || wakeLock || document.visibilityState !== "visible") return;
  try {
    const held = await locks.request("screen");
    // The action may be over by the time the browser grants it.
    if (!action || wakeLock) { await held.release().catch(() => {}); return; }
    wakeLock = held; debug("Screen wake lock held");
  }
  catch (error) { debug("Screen wake lock refused: " + errorText(error)); }
}
document.addEventListener("visibilitychange", () => {
  if (!busy || !action) return;
  if (document.visibilityState === "hidden") { logActivity(t("action.hidden")); wakeLock = null; }
  else { logActivity(t("action.visible")); void keepAwake(true); }
});
const fileSize = (size: number) => (size / (1024 * 1024)).toFixed(1) + " MiB";

function packageReleases(id: PackageId): Release[] {
  return (catalogue?.releases ?? []).filter((release) => release.packageId === id);
}

function compatible(id: PackageId) { return session?.card.system === policyFor(id).system && !session.pending; }
/** Only the open tab's packages are installed; a tick on the other tab is kept for when it is open again. */
function onTab(id: PackageId) { return policyFor(id).system === systemTab; }

function showCard() {
  const dot = el("card-dot");
  dot.classList.toggle("ready", !!session && session.card.system !== "unknown");
  dot.classList.toggle("warning", session?.card.system === "unknown");
  el("card-name").textContent = session ? session.label + " | " + session.card.system : t("card.none");
  // After the Ethos storage switch the hint says to do step 2, on the Ethos tab only.
  const step = !session && ethosSwitched && systemTab === "Ethos";
  el("card-hint").textContent = step ? t("ethos.chooseNow") : session ? session.card.system === "unknown" ?
    t("card.hint.unknown") :
    t("card.hint.ready") :
    t("card.hint.none");
  el("card-hint").classList.toggle("card-step", step);
  button("choose-card").classList.toggle("attention", step || (ethosState === "left" && systemTab === "Ethos"));
  const details = el("card-details"); details.replaceChildren(); details.hidden = !session || session.card.system === "unknown";
  const add = (name: string, value: string) => {
    const term = document.createElement("dt"), description = document.createElement("dd");
    term.textContent = name; description.textContent = value; details.append(term, description);
  };
  if (session?.card.board) add(t("card.radio"), session.card.board);
  if (session?.card.firmware) add(t("card.firmware"), session.card.firmware);
  for (const installed of session?.card.packages ?? []) add(policyFor(installed.id).name, (installed.version ?? t("card.versionUnknown")) + (installed.language ? " | " + installed.language : ""));
  if (session?.card.leftovers.length) add(t("card.previous"), session.card.leftovers.join(", "));
  const pending = session?.pending;
  el("recovery").hidden = !pending;
  if (pending) {
    el("recovery-detail").textContent = t(pending.phase === "staging" ? "recovery.staging" : "recovery.other",
      { name: policyFor(pending.release.packageId).name, version: pending.release.version, phase: pending.phase });
    button("cancel").hidden = pending.phase !== "staging" && pending.phase !== "ready";
    el("repair-label").hidden = pending.phase === "complete";
  }
  el("compatibility").textContent = !window.isSecureContext ? t("card.secure") : service.supported ? t("card.permission") :
    t("card.noFolderAccess");
}

function updateAvailability() {
  showActionBar();
  button("choose-card").disabled = busy || !service.supported;
  button("refresh-catalog").disabled = busy;
  const clear = document.getElementById("clear-cache") as HTMLButtonElement | null; // not in an older cached page
  if (clear) clear.disabled = busy;
  input("include-test").disabled = busy;
  select("ui-language").disabled = busy;
  button("switch-ethos").disabled = busy;
  // A card chosen during an action still opens its own tab (selectTab is not a click).
  for (const tab of [...tabButtons(), ...rowButtons("source-tabs")]) tab.disabled = busy;
  const ticked = [...choices].some(([id, choice]) => choice.checked && compatible(id) && onTab(id));
  const reason = !service.supported ? "reason.unsupported" : installReason({ card: session?.card.system ?? null, tab: systemTab, pending: !!session?.pending,
    offline: catalogueSource === "bundled-metadata", ticked, ready: ticked });
  button("install-selected").disabled = busy || !!reason;
  // Why it is grey, beside it; while an action runs its steps say so. Guarded for an older cached page.
  const why = document.getElementById("install-reason");
  if (why) { why.hidden = busy || !reason; why.textContent = reason ? t(reason, { system: session?.card.system ?? "" }) : ""; }
  const pending = session?.pending;
  // Also while files are prepared and the catalogue has no such ZIP: a kept one may do; if not, Resume says what is missing.
  button("resume").disabled = busy || !pending;
  button("cancel").disabled = busy || !pending;
  // Guarded: a page served from an older cached index.html has no such button.
  const reload = document.getElementById("page-reload") as HTMLButtonElement | null;
  if (reload) reload.disabled = busy;
  input("repair-file").disabled = busy || !pending;
  button("install-local").disabled = busy || !localReady();
  for (const control of el("local-form").querySelectorAll<HTMLInputElement | HTMLSelectElement>("input, select")) control.disabled = busy;
  for (const row of el("packages").querySelectorAll<HTMLElement>(".package")) {
    const id = row.dataset.package as PackageId;
    for (const control of row.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>("input, select, button")) {
      control.disabled = busy || !!control.dataset.locked || (control instanceof HTMLInputElement && (!compatible(id) || !choices.has(id))) || (control instanceof HTMLButtonElement && (!window.isSecureContext || catalogueSource === "bundled-metadata"));
    }
  }
}

function option(value: string, text: string) {
  const element = document.createElement("option"); element.value = value; element.textContent = text; return element;
}
function field(name: string, element: HTMLElement) {
  const label = document.createElement("label"); label.textContent = name; label.append(element); return label;
}
const labelOf = (release: Pick<Release, "channel" | "version">) => versionLabel(release, { candidate: t("packages.candidate"), snapshot: t("packages.snapshot") });
/** What the head of a package says about the version on the card, in `status`, and the sentence below
 * it where that needs a word; null when it needs none. */
function showStanding(status: HTMLElement, installed: InstalledPackage, found: Standing): HTMLElement | null {
  const version = installed.version ?? t("packages.unknown"), language = installed.language ?? "";
  status.classList.toggle("update", found.state === "update");
  if (found.state === "update") {
    // The arrow is for the eye; a screen reader gets the words.
    const values = { installed: version, version: labelOf(found.target!) };
    const seen = document.createElement("span"), spoken = document.createElement("span");
    seen.ariaHidden = "true"; seen.textContent = t("packages.updateAvailable", values);
    spoken.className = "visually-hidden"; spoken.textContent = t("packages.updateSpoken", values);
    status.replaceChildren(seen, spoken);
  } else {
    status.textContent = found.state === "current" ? t("packages.upToDate", { version }) :
      installed.version === null || installed.version === UNKNOWN_VERSION ? t("packages.notReadable") : t("packages.installed", { version });
  }
  const notes: string[] = [];
  if (found.state === "newer") notes.push(t("packages.noteNewer"));
  if (found.state === "incomparable") notes.push(t("packages.noteIncomparable"));
  if (found.state === "uncertain") notes.push(t("packages.noteUncertain"));
  if (found.state === "language") notes.push(t("packages.noteLanguage", { version: labelOf(found.elsewhere!), language }));
  else if (found.elsewhere) notes.push(t("packages.noteElsewhere", { version: labelOf(found.elsewhere), language }));
  if (found.test) notes.push(t("packages.noteTest", { version: labelOf(found.test) }));
  if (!notes.length) return null;
  const note = document.createElement("p"); note.className = "muted standing-note"; note.textContent = notes.join(" ");
  return note;
}

function renderPackages() {
  const list = el("packages"); list.replaceChildren();
  const ids = Object.keys(policies) as PackageId[];
  if (session && session.card.system !== "unknown" && session.card.system !== systemTab) {
    const other = document.createElement("p"); other.className = "muted"; other.id = "other-card";
    other.textContent = t("tabs.otherCard", { system: session.card.system }); list.append(other);
  }
  for (const id of ids) {
    if (session && session.card.system !== "unknown" && policyFor(id).system !== session.card.system) {
      choices.delete(id); continue;
    }
    if (!onTab(id)) continue; // the choice stays for when its tab is open again
    const installed = session?.card.packages.find((p) => p.id === id);
    const all = packageReleases(id);
    const includeTest = input("include-test").checked;
    const available = visibleReleases(all, includeTest);
    const row = document.createElement("article"); row.className = "package"; row.dataset.package = id;
    const head = document.createElement("div"); head.className = "package-head";
    const name = document.createElement("label"), checkbox = document.createElement("input");
    checkbox.type = "checkbox"; name.append(checkbox, document.createTextNode(policyFor(id).name));
    const status = document.createElement("span"); status.className = "installed";
    const found = standing(available, installed);
    const note = installed ? showStanding(status, installed, found) : null;
    if (!installed) status.textContent = session ? t("packages.notInstalled") : policyFor(id).system;
    head.append(name, status); row.append(head);
    if (note) row.append(note);
    if (!available.length) {
      choices.delete(id); checkbox.disabled = true;
      const explanation = document.createElement("p"); explanation.className = "muted";
      explanation.textContent = t(emptyHint(all, includeTest));
      row.append(explanation);
      if (includeTest) {
        // As the desktop app, which offers master and the branches here too; the page only lists them.
        const versions = document.createElement("select"); versions.dataset.field = "version"; versions.dataset.locked = "1"; versions.disabled = true;
        for (const entry of developmentOptions(id)) versions.append(entry);
        const fields = document.createElement("div"); fields.className = "fields";
        fields.append(field(t("packages.version"), versions));
        row.append(fields, developmentNote());
      }
      list.append(row); continue;
    }
    const previous = choices.get(id);
    const picked = previous?.picked ? previous.release.file : null;
    const preferred = preferredRelease(available, installed, picked, packageLanguages[id])!;
    const now = ticked(!!installed, found.state, shownOf(preferred), previous?.tick);
    const choice = { release: preferred, checked: now.ticked, picked: preferred.file === picked, tick: now.kept ? previous!.tick : null };
    choices.set(id, choice);
    checkbox.checked = choice.checked;
    checkbox.addEventListener("change", () => { choice.checked = checkbox.checked; choice.tick = { on: choice.checked, given: shownOf(choice.release) }; updateAvailability(); });
    const versions = document.createElement("select"), languages = document.createElement("select");
    versions.dataset.field = "version"; languages.dataset.field = "language";
    const groups = new Map<string, Release[]>();
    for (const release of available) {
      const entries = groups.get(release.tag) ?? []; entries.push(release); groups.set(release.tag, entries);
    }
    const metadata = document.createElement("span"), download = document.createElement("button");
    download.type = "button"; download.textContent = t("packages.download"); download.className = "secondary";
    const notes = notesView(id);
    const changeLanguage = () => {
      choice.release = groups.get(versions.value)!.find((release) => release.language === languages.value)!;
      notes.show(choice.release.tag);
      metadata.textContent = fileSize(choice.release.size) + (choice.release.channel === "release" ? "" : " | " + t("packages.testVersion"));
    };
    const changeVersion = () => {
      const releases = groups.get(versions.value)!;
      const language = choice.release.language;
      languages.replaceChildren();
      for (const release of releases) languages.append(option(release.language, release.language === "all" ? t("packages.languageAll") : release.language));
      languages.value = releases.find((release) => release.language === language)?.language ??
        releases.find((release) => release.language === "en")?.language ?? releases[0].language;
      changeLanguage();
    };
    for (const [tag, entries] of groups) versions.append(option(tag, labelOf(entries[0])));
    if (includeTest) for (const entry of developmentOptions(id)) versions.append(entry);
    versions.value = preferred.tag;
    // A version or language chosen by hand is meant to be installed: it ticks the package, where the
    // pilot could tick it. Nothing else does; the pilot can take the tick away again.
    const chosen = () => {
      choice.picked = true;
      if (!compatible(id)) return;
      choice.checked = checkbox.checked = true; choice.tick = { on: true, given: shownOf(choice.release) }; updateAvailability();
    };
    versions.addEventListener("change", () => { changeVersion(); chosen(); }); languages.addEventListener("change", () => {
      changeLanguage(); chosen();
      packageLanguages[id] = languages.value;
      try { localStorage.setItem(LANGUAGES_KEY, JSON.stringify(packageLanguages)); } catch { /* not remembered */ }
    });
    changeVersion();
    download.addEventListener("click", () => void runAction(async () => {
      progress({ phase: t("status.downloading"), done: 0, total: 1 });
      const { bytes, verifiedBy } = await downloadZip(choice.release);
      const url = URL.createObjectURL(new Blob([arrayBuffer(bytes)], { type: "application/zip" }));
      const anchor = document.createElement("a"); anchor.href = url; anchor.download = choice.release.asset; anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
      finishProgress(t("status.zipReady"));
      result("SHA-256 " + choice.release.sha256 + " | " + t(verifiedBy === "github" ? catalogueSource === "github" ? "verify.githubDigest" : "verify.githubAndCatalogue" : "verify.catalogueOnly"));
    }));
    const fields = document.createElement("div"); fields.className = "fields";
    fields.append(field(t("packages.version"), versions), field(t("packages.language"), languages));
    const footer = document.createElement("div"); footer.className = "package-footer"; footer.append(metadata, download);
    row.append(fields, footer, notes.box);
    if (includeTest) row.append(developmentNote());
    list.append(row);
  }
  updateAvailability();
}

/** A link to a GitHub page; only the pages the updater derives itself, never a link from a body. */
function githubLink(text: string, href: string) {
  const link = document.createElement("a");
  link.textContent = text; link.href = href; link.target = "_blank"; link.rel = "noopener noreferrer";
  return link;
}
/** The release notes of one release, collapsed. The body is set as text only: markup in it is
 * shown as it is written, never parsed as HTML. */
function notesView(id: PackageId) {
  // One open at a time (a shared name), as in the desktop app, so the install button stays in view.
  const box = document.createElement("details"); box.className = "release-notes"; box.name = "release-notes";
  const summary = document.createElement("summary"); summary.textContent = t("notes.title");
  const text = document.createElement("pre"); text.className = "notes-text";
  const links = document.createElement("p"); links.className = "notes-links";
  box.append(summary, text, links);
  let shown = "";
  box.addEventListener("toggle", () => { if (box.open) debug(shown); });
  const show = (tag: string | null) => {
    const found = tag ? notesFor(catalogue, id, tag) : { state: "missing" as const };
    shown = "Release notes " + id + " " + tag + ": " + (found.state === "notes" ? found.body.length + " characters" :
      found.state === "empty" ? "none published" : "not in the catalogue");
    text.textContent = found.state === "notes" ? found.body : t(found.state === "empty" ? "notes.empty" : "notes.unavailable");
    links.replaceChildren();
    if (tag) links.append(githubLink(t("notes.releasePage"), releasePage(id, tag)), " | ");
    links.append(githubLink(t("notes.changelog"), changelogPage(id)));
  };
  return { box, show };
}

/** Master and the branches, built from source by the desktop app only; listed disabled so the page
 * offers the same choices. */
function developmentOptions(id: PackageId): HTMLOptionElement[] {
  const entries = development.get(id);
  const offered = entries?.length ? entries.map((entry) => versionEntry(entry) + " | " + t("packages.desktopOnly")) : [t("packages.developmentDesktopOnly")];
  return offered.map((text) => { const entry = option("", text); entry.disabled = true; entry.dataset.development = "1"; return entry; });
}

function developmentNote() {
  const note = document.createElement("p"); note.className = "muted development-note";
  const link = document.createElement("a");
  link.textContent = t("packages.developmentLink");
  link.href = desktopRelease ? "#desktop-panel" : "https://github.com/gripora-project/gripora-radio-updater/releases";
  if (!desktopRelease) link.rel = "noopener";
  note.append(t("packages.developmentNote") + " ", link);
  return note;
}

async function refreshCard() {
  if (session) {
    el("progress-label").textContent = t("card.reading"); el("progress-file").textContent = "";
    session = await service.inspect();
  }
  showCard(); renderPackages();
}

/** Reads the card again after an action that did not finish: the phase of the installation left on it,
 * null for none, undefined if it cannot be read. */
async function cardAfter() {
  if (!session) return undefined;
  try { await refreshCard(); return session.pending?.phase ?? null; }
  catch (reason) { notice(t("status.cardUnreadable", { error: errorText(reason) }), true); return undefined; }
}

/** `onCard`: an action on the card, which the pilot can cancel and which keeps the screen on.
 * `keepOutcome`: what the last action left in the status bar stays there. */
async function runAction(work: (signal: AbortSignal) => Promise<void>, onCard = false, keepOutcome = false) {
  if (busy) return;
  busy = true; action = onCard ? new AbortController() : null; installedNow = 0; reported = false;
  if (!keepOutcome) view.clear();
  // Never what an earlier action left there: the status says that this one is under way.
  if (onCard) { el("progress-label").textContent = t("action.working"); el("progress-file").textContent = ""; el<HTMLProgressElement>("progress").hidden = true; }
  updateAvailability();
  if (!keepOutcome) result("");
  if (onCard) void keepAwake(true);
  try { await work(action?.signal ?? new AbortController().signal); closePhase(); }
  catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") result(t("status.cancelled"));
    else if (error instanceof Cancelled) {
      // Stopped after the current file or step; what is on the card is shown again, so an
      // installation that had begun to write offers Resume.
      closePhase();
      logActivity(t("action.cancelledLog", { phase: phase(error.phase) }));
      result(t(cancelledKey(error.written, installedNow), { count: installedNow }));
      el<HTMLProgressElement>("progress").hidden = true;
      // Nothing written: what the page shows of the card still holds.
      view.ended("stopped", error.written ? await cardAfter() : null);
      el("progress-label").textContent = t("status.stopped");
    } else {
      closePhase();
      result(errorText(error) + (onCard && mayBeCardFault(error) ? "\n\n" + t("error.cardCheck") : ""), true);
      el<HTMLProgressElement>("progress").hidden = true;
      view.ended("failed", await cardAfter());
      el("progress-label").textContent = t("status.stopped");
    }
  } finally {
    busy = false; action = null; updateAvailability();
    window.removeEventListener("beforeunload", askBeforeClosing);
    if (onCard) void keepAwake(false);
    if (developmentRender) { developmentRender = false; renderPackages(); }
  }
}

function catalogueLabel() {
  return t({ github: "catalogue.github", hosted: "catalogue.hosted", bundled: "catalogue.bundled", "bundled-metadata": "catalogue.offline" }[catalogueSource]);
}
function showCatalogueState() {
  el("catalog-state").textContent = catalogue ? catalogueLabel() + " | " + new Date(catalogue.generatedAt).toLocaleDateString(language()) :
    catalogueFailed ? t("catalogue.unavailable") : t("packages.loading");
}

async function loadCatalogue() {
  try {
    const loaded = await service.loadCatalog(base);
    catalogueFailed = false;
    catalogue = loaded.catalogue;
    catalogueSource = loaded.source;
    const label = catalogueLabel();
    showCatalogueState();
    logActivity(t("catalogue.count", { source: label, count: catalogue.releases.length }));
    notice(catalogueSource === "bundled-metadata" ? t("catalogue.githubUnavailable") : "");
  } catch (error) {
    catalogueFailed = !catalogue;
    el("catalog-state").textContent = catalogue ? t("catalogue.usingLoaded") : t("catalogue.unavailable");
    notice(t("catalogue.loadFailed", { error: errorText(error) }), true);
  }
  renderPackages();
}

/** Every download of the page: a lost connection and a kept ZIP are named in the log. Cancel ends it
 * before the next try. */
function downloadZip(release: Release, signal?: AbortSignal, written = false) {
  const asset = release.asset;
  const stopped = () => { if (signal?.aborted) throw new Cancelled(t("status.downloadingAsset", { asset }), written); };
  return service.download(release, base, {
    kept: () => logActivity(t("status.fromCache", { asset })),
    retrying: (error, attempt, tries) => { logActivity(t("status.downloadRetry", { asset, error: errorText(error), attempt, tries })); stopped(); },
    resuming: stopped
  });
}

async function installSelected(signal: AbortSignal) {
  const selected = [...choices].filter(([id, choice]) => compatible(id) && onTab(id) && choice.checked).map(([, choice]) => choice.release);
  if (!selected.length) throw new Error(t("error.selectPackage"));
  if (!window.confirm(t("confirm.installSelected", { list: selected.map((release) => policyFor(release.packageId).name + " " + release.version).join(", "), card: session!.label }))) return;
  const verified: string[] = [];
  for (const [i, release] of selected.entries()) {
    beginPackage(release, i + 1, selected.length, "download"); view.enter("download");
    if (signal.aborted) throw new Cancelled(t("status.downloadingAsset", { asset: release.asset }), false);
    progress({ phase: t("status.downloadingAsset", { asset: release.asset }), done: 0, total: 1 });
    const { bytes, verifiedBy } = await downloadZip(release, signal);
    // A download is not interrupted; Cancel takes effect once it is done, before the card is touched.
    if (signal.aborted) throw new Cancelled(t("status.downloadingAsset", { asset: release.asset }), false);
    view.enter("compare");
    verified.push(release.asset + " (" + t(verifiedBy === "github" ? catalogueSource === "github" ? "verify.shortGithub" : "verify.shortBoth" : "verify.shortCatalogue") + ")");
    await service.install(release, bytes, progress, signal);
    installedNow++;
    const choice = choices.get(release.packageId); if (choice) { choice.checked = false; choice.tick = { on: false, given: shownOf(choice.release) }; }
    await refreshCard();
  }
  finishProgress(t("status.complete")); view.done();
  result(t("status.installed", { count: selected.length, list: verified.join(", ") }));
}

/** A local ZIP is taken on the tab of the chosen card, with nothing interrupted; its package is
 * detected from the ZIP itself. */
function localReady() { return !!session && !session.pending && session.card.system === systemTab; }
/** The version shown for a local ZIP; "unknown" when its own files name none. */
const localVersion = (release: Release) => release.version === UNKNOWN_VERSION ? t("packages.unknown") : labelOf(release);
/** What was found in a local ZIP, read-only, the same lines as the desktop app shows. */
function showLocalFound(found: LocalZip | null) {
  const box = el("local-found");
  box.hidden = !found;
  box.classList.toggle("warning", found?.check === "unverified");
  box.textContent = !found ? "" : t("local.package") + ": " + policyFor(found.release.packageId).name + "\n" +
    t("local.version") + ": " + localVersion(found.release) + "\n" +
    t(found.check === "official" ? "local.checkOfficial" : found.check === "checksum" ? "local.checkChecksum" : "local.unverified");
  // A published release shows its notes; any other ZIP has none.
  if (found?.check === "official") {
    const notes = notesView(found.release.packageId);
    notes.show(found.release.tag);
    box.append(notes.box);
  }
}

async function installLocal(signal: AbortSignal) {
  const file = input("local-file").files?.[0];
  showLocalFound(null);
  if (!file) throw new Error(t("error.chooseZip"));
  if (file.size > 128 * 1024 * 1024) throw new Error(t("error.zipSize"));
  if (!localReady()) throw new Error(t("error.wrongCard"));
  let found: LocalZip;
  const bytes = new Uint8Array(await file.arrayBuffer());
  try { found = await examineLocalZip(systemTab, file.name, bytes, input("local-sha").value, catalogue?.releases ?? []); }
  catch (error) { throw error instanceof LocalZipError ? new Error(t(error.key, error.values)) : error; }
  const { release, check } = found;
  const id = release.packageId;
  if (!compatible(id)) throw new Error(t("error.wrongCard"));
  showLocalFound(found);
  logActivity(t("local.found", { name: policyFor(id).name, version: localVersion(release) }) + " " +
    t(check === "official" ? "local.checkOfficial" : check === "checksum" ? "local.checkChecksum" : "local.unverifiedShort"));
  const question = t("confirm.installOn", { name: policyFor(id).name, version: localVersion(release), card: session!.label });
  // An unchecked ZIP needs its own explicit yes: the warning is part of the question.
  if (!window.confirm(check === "unverified" ? t("local.unverified") + "\n\n" + question : question)) {
    result(t("local.cancelled"));
    return;
  }
  beginPackage(release);
  await service.install(release, bytes, progress, signal);
  await refreshCard(); finishProgress(t("status.complete")); view.done(); result(t(check === "unverified" ? "local.doneUnverified" : "local.done"));
}

async function resume(signal: AbortSignal, file?: File) {
  const tx = session?.pending;
  if (!tx) throw new Error(t("error.noInterrupted"));
  let bytes: Uint8Array | undefined;
  // The ZIP the journal names: the one kept from its download, also when the catalogue is offline or
  // no longer has it; else the release again. Both are checked by the SHA-256 in the journal.
  const original = catalogue?.releases.find((release) => release.packageId === tx.release.packageId && release.sha256 === tx.release.sha256);
  const again = async () => {
    const kept = await service.keptZip(tx.release);
    if (kept) { logActivity(t("status.fromCache", { asset: tx.release.asset })); return kept; }
    if (!original || catalogueSource === "bundled-metadata") return null;
    logActivity(t("recovery.downloading", { asset: original.asset }));
    view.enter("download");
    return (await downloadZip(original, signal, true)).bytes;
  };
  view.begin({ name: policyFor(tx.release.packageId).name, version: tx.release.version === UNKNOWN_VERSION ? "" : tx.release.version,
    way: "resume", installed: installedOn(tx.release.packageId), journal: tx.phase });
  guardClosing(); // before the first report: the ZIP may have to be downloaded first
  if (file) {
    if (file.size !== tx.release.size) throw new Error(t("error.exactOriginal"));
    bytes = new Uint8Array(await file.arrayBuffer());
  } else if (tx.phase === "staging") {
    bytes = await again() ?? undefined;
    if (!bytes) throw new Error(t("error.originalUnavailable"));
  }
  if (signal.aborted) throw new Cancelled(t("status.downloading"), true);
  try { await service.resume(bytes, progress, again, signal); }
  catch (error) {
    // Neither on the card nor to be had again: only the pilot's own copy of the ZIP helps.
    if (error instanceof SourceMissing && !file) throw new Error(t("error.originalUnavailable"));
    throw error;
  }
  await refreshCard(); finishProgress(t("status.recovered")); view.done(); result(t("status.recoveredText"));
}

// What was found belongs to that file and checksum; a change to either clears it.
input("local-file").addEventListener("change", () => showLocalFound(null));
input("local-sha").addEventListener("input", () => showLocalFound(null));
button("choose-card").addEventListener("click", () => void runAction(async (signal) => {
  // Shown while the picker is open and the card is read, which on Android can take a while.
  el("progress-label").textContent = t("card.reading");
  let chosen: CardSession | null;
  try { chosen = await service.select(signal); }
  finally { el("progress-label").textContent = t("status.ready"); }
  if (chosen) {
    session = chosen; choices.clear();
    ethosSwitched = false;
    showEthosState(null);
    if (chosen.card.system === "EdgeTX" || chosen.card.system === "Ethos") selectTab(chosen.card.system, true);
    showCard(); renderPackages(); checkDrive();
  }
}, true));
button("refresh-catalog").addEventListener("click", () => void runAction(loadCatalogue));
document.getElementById("clear-cache")?.addEventListener("click", () => void runAction(async () => { await service.clearZips(); result(t("status.cacheCleared")); }));
input("include-test").addEventListener("change", () => {
  try { localStorage.setItem(INCLUDE_TEST_KEY, input("include-test").checked ? "1" : "0"); } catch { /* not remembered */ }
  if (input("include-test").checked) discoverDevelopment();
  renderPackages();
});
button("install-selected").addEventListener("click", () => void runAction(installSelected, true));
el<HTMLFormElement>("local-form").addEventListener("submit", (event) => { event.preventDefault(); void runAction(installLocal, true); });
button("resume").addEventListener("click", () => void runAction((signal) => resume(signal), true));
input("repair-file").addEventListener("change", () => {
  const file = input("repair-file").files?.[0]; if (file) void runAction((signal) => resume(signal, file), true);
  input("repair-file").value = "";
});
button("cancel").addEventListener("click", () => void runAction(async (signal) => {
  if (!window.confirm(t("confirm.discard"))) return;
  const tx = session?.pending;
  if (tx) view.begin({ name: policyFor(tx.release.packageId).name, version: tx.release.version === UNKNOWN_VERSION ? "" : tx.release.version,
    way: "discard", installed: installedOn(tx.release.packageId), journal: tx.phase });
  await service.cancel(progress, signal); await refreshCard(); finishProgress(t("status.prepCancelled")); view.done(); result(t("status.prepCancelled"));
}, true));
// Cancel stops the running action after the current file or step (an older cached page has no button).
document.getElementById("cancel-action")?.addEventListener("click", () => {
  if (!action || action.signal.aborted) return;
  note(t("action.cancelling"));
  el("progress-label").textContent = t("action.cancelling"); view.cancelling();
  action.abort(); showActionBar();
});
// Numbered steps where the page can switch an Ethos radio: 1. storage mode, 2. the drive.
function showSteps() {
  // The Ethos storage-mode step belongs to the Ethos tab only.
  const steps = canSwitchEthos() && systemTab === "Ethos";
  button("switch-ethos").hidden = !steps;
  button("switch-ethos").textContent = steps ? t("card.step1") : t("card.switchEthos");
  button("choose-card").textContent = steps ? t("card.step2") : t("card.choose");
}
let ethosState: "debug" | "left" | null = null;
// Set by the storage-mode switch, until a card is chosen: the hint then says to do step 2.
let ethosSwitched = false;
function showEthosState(state: "debug" | "left" | null) {
  ethosState = state;
  const line = el("ethos-state");
  line.hidden = !state || systemTab !== "Ethos";
  // A radio that goes away may have switched or been unplugged; the text says both.
  line.textContent = state === "debug" ? t("ethos.inDebug") : state === "left" ? t("ethos.leftDebug") : "";
  button("choose-card").classList.toggle("attention", (state === "left" || (!session && ethosSwitched)) && systemTab === "Ethos");
}

let desktopRelease: DesktopRelease | null = null;
async function loadDesktopRelease() {
  try {
    const response = await fetch("https://api.github.com/repos/gripora-project/gripora-radio-updater/releases?per_page=20",
      { headers: { Accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(15_000) });
    if (!response.ok) return;
    desktopRelease = pickRelease(await response.json());
  } catch { /* offline or refused: the panel stays hidden */ }
  await showDesktop();
}
async function showDesktop() {
  const panel = el("desktop-panel");
  if (!desktopRelease) { panel.hidden = true; return; }
  const computer = await thisComputer();
  const builds = rankBuilds(desktopRelease.builds, computer);
  const best = bestBuild(desktopRelease.builds, computer);
  const label = (b: { system: string; arch: string }) => t(`desktop.system.${b.system}`) + " (" + (b.arch === "arm64" && b.system === "macos" ? t("desktop.appleSilicon") : b.arch === "x64" && b.system === "macos" ? t("desktop.intel") : b.arch) + ")";
  const list = el("desktop-builds"); list.replaceChildren();
  builds.forEach((b) => {
    const link = document.createElement("a"); link.href = b.url; link.rel = "noopener";
    link.textContent = b === best ? t("desktop.download", { build: label(b) }) : label(b);
    if (b === best) link.className = "primary-link";
    list.append(link);
  });
  const notes = document.createElement("a"); notes.href = desktopRelease.url; notes.rel = "noopener"; notes.textContent = t("desktop.releasePage");
  list.append(notes);
  el("desktop-text").textContent = t(desktopRelease.prerelease ? "desktop.textSnapshot" : "desktop.text", { name: desktopRelease.name });
  // Highlighted where the page itself cannot write to the card.
  panel.classList.toggle("highlight", !capabilities(environment()).find((c) => c.id === "cardAccess")!.available);
  panel.hidden = false;
}

function showCapabilities() {
  const env = environment();
  const list = el("capability-list"); list.replaceChildren();
  // The Ethos switch is listed on the Ethos tab only, as its step is.
  for (const cap of capabilities(env).filter((entry) => entry.id !== "ethosSwitch" || systemTab === "Ethos")) {
    const item = document.createElement("li"); item.dataset.capability = cap.id; item.dataset.available = String(cap.available);
    const mark = document.createElement("span"); mark.className = cap.available ? "mark-yes" : "mark-no"; mark.textContent = cap.available ? "\u2713" : "\u2717";
    mark.setAttribute("aria-label", t(cap.available ? "caps.yes" : "caps.no"));
    const text = document.createElement("span"); text.textContent = t("caps." + cap.id);
    const detail = document.createElement("small"); detail.textContent = t("caps." + cap.id + (cap.available ? ".yes" : ".no"));
    text.append(detail); item.append(mark, text); list.append(item);
  }
  el("capability-note").textContent = env.android ? t("caps.android") : "";
  // Open by itself when something the pilot needs is missing.
  (el("capabilities") as HTMLDetailsElement).open = !capabilities(env).find((c) => c.id === "cardAccess")!.available;
}

// The Ethos updater installs to the SD card, then the internal storage, then the flash
// storage, the first that has a scripts folder. A drive without one is named, not refused;
// the page cannot see the radio's other drives.
function checkDrive() {
  const card = session?.card;
  if (!card) return;
  if (card.system === "unknown" && card.firmwareDrive) { notice(t("card.firmwareDrive"), true); return; }
  if (card.system === "Ethos" && !card.scripts) notice(t("ethos.notScriptsDrive"), true);
  else notice("");
}

wireRow("system-tabs", (tab) => selectTab(tab.dataset.system as SystemTab));
wireRow("source-tabs", (tab) => selectSource(tab.dataset.source as SourceTab));
button("switch-ethos").addEventListener("click", () => void runAction(async () => {
  if (await switchEthosToStorage()) {
    result(t("status.ethosSent"));
    ethosSwitched = true;
    showEthosState(null); showCard();
    button("choose-card").focus();
  }
}));
// Opened at its last line, by the pilot or by an error.
el("activity-log").addEventListener("toggle", () => { const log = el("activity-text"); log.scrollTop = log.scrollHeight; });
button("save-log").addEventListener("click", () => {
  const url = URL.createObjectURL(new Blob([activityHead.concat(activityLines).join("\n") + "\n"], { type: "text/plain" }));
  const anchor = document.createElement("a"); anchor.href = url; anchor.download = "gripora-updater-log.txt"; anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
});
await loadLanguage(base).catch((error) => console.error(error));
const languageSelect = select("ui-language");
for (const [code, name] of Object.entries(languages)) languageSelect.append(option(code, name));
languageSelect.value = language();
// An action like any other: it cannot overlap an installation or another switch. It
// re-labels the page and keeps every choice.
languageSelect.addEventListener("change", () => void runAction(async () => {
  const ready = el("progress-label").textContent === t("status.ready");
  await loadLanguage(base, languageSelect.value);
  translatePage(); showTabs(); showCard(); renderPackages(); showCatalogueState(); showCapabilities(); showSteps(); view.redraw(); void showDesktop();
  showEthosState(ethosState);
  void ethosUsbState().then(showEthosState).catch(() => {});
  if (ready) el("progress-label").textContent = t("status.ready");
}, false, true).then(() => { languageSelect.value = language(); }));
translatePage();
showTabs();
showCapabilities();
showSteps();
void ethosUsbState().then(showEthosState).catch(() => {});
watchEthos(showEthosState);
el("progress-label").textContent = t("status.ready");
try { input("include-test").checked = localStorage.getItem(INCLUDE_TEST_KEY) === "1"; } catch { input("include-test").checked = false; }
if (input("include-test").checked) discoverDevelopment();
showCard(); renderPackages();
busy = false;
// Diagnostics come after the page is usable: nothing here may leave the buttons disabled.
setTraceSink(logActivity);
try {
  logActivity("Updater " + el("updater-version")?.textContent + " | " + navigator.userAgent, true);
  logActivity("Supported: " + capabilities(environment()).map((c) => c.id + "=" + (c.available ? "yes" : "no")).join(", "), true);
  // Off by default; remembered in this browser while testing goes on.
  const debugLog = document.getElementById("debug-log") as HTMLInputElement | null;
  if (debugLog) {
    try { debugLog.checked = localStorage.getItem("updater.debugLog") === "1"; } catch { debugLog.checked = false; }
    setVerbose(debugLog.checked);
    debugLog.addEventListener("change", () => {
      setVerbose(debugLog.checked);
      try { localStorage.setItem("updater.debugLog", debugLog.checked ? "1" : "0"); } catch { /* not remembered */ }
      logActivity("Debug log " + (debugLog.checked ? "on" : "off"));
    });
  }
} catch (error) { console.error(error); }
void runAction(loadCatalogue);
void loadDesktopRelease();
// Installable as an app; the worker keeps its own copy of the catalogue for offline use.
if ("serviceWorker" in navigator && window.isSecureContext) {
  // A newer build taking over an open page is announced, as the desktop app announces a newer updater.
  const pageUpdate = new PageUpdate(!!navigator.serviceWorker.controller);
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    const notice = document.getElementById("page-update");
    if (!notice || !pageUpdate.controllerChanged()) return;
    notice.hidden = false;
    logActivity(t("update.newBuild"));
  });
  document.getElementById("page-reload")?.addEventListener("click", () => { if (pageUpdate.mayReload(busy)) location.reload(); });
  navigator.serviceWorker.register("./service-worker.js")
    // A tab left open looks for a new build each time the page starts, not only on navigation.
    .then((registration) => registration.update().catch(() => { /* offline: the cached build stays */ }))
    .catch((error) => logActivity(t("status.offlineUnavailable", { error: errorText(error) })));
}
