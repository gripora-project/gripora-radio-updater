import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { cancelInstallation, installPackage, pendingTransaction, resumeInstallation } from "../dist/app/transaction.js";
import { isEntry, policyFor } from "../dist/app/policies.js";
import { cardState, duration, endRun, endState, enterStep, grouped, observe, startRun } from "../dist/app/steps.js";
import { edgetxCard, ethosCard, ethosFiles, localRelease, MovingCard, scriptsFiles, zipFiles } from "./fixtures.mjs";

const shared = JSON.parse(await readFile(new URL("step-cases.json", import.meta.url), "utf8"));
const marks = { open: "o", running: ">", done: "x", failed: "!", stopped: "-" };
const text = (run) => run.steps.map((step) => marks[step.state] + step.id + (step.total ? ":" + step.done + "/" + step.total : "")).join(" ");

test("the steps follow the reported events, the same in both apps", () => {
  for (const { name, start, events, changed, way } of shared.cases) {
    const run = startRun(start.way, start);
    for (const [phase, done, total, journal, steps, state] of events) {
      observe(run, { phase, done, total, journal });
      assert.equal(text(run), steps, name + ": " + phase);
      assert.equal(cardState(run), state, name + ": " + phase);
    }
    assert.deepEqual(run.changed && [run.changed.count, run.changed.total], changed, name);
    assert.equal(run.way, way, name);
  }
  for (const [pending, installed, began, expected, checked] of shared.ends) {
    assert.equal(endState(pending === "unreadable" ? undefined : pending, installed, began, checked), expected);
  }
  for (const [seconds, expected] of shared.durations) assert.equal(duration(seconds * 1000), expected);
  for (const [value, expected] of shared.numbers) assert.equal(grouped(value, "."), expected);
});

const suite = zipFiles(scriptsFiles), release = localRelease("lua-scripts", suite);
const PILOT = "SCRIPTS/GR/settings.lua"; // the package's protected file: the pilot's on the card
class FailingCard extends MovingCard {
  fails = null;
  async write(path, bytes) { if (this.fails?.(path)) throw new Error("card gone"); await super.write(path, bytes); }
}
const journalOn = async (card) => { const text = await card.text("GRUPDATE/transaction.json"); return text ? JSON.parse(text).phase : null; };

/** Runs an action and holds every sentence about the card against the card as it is at that event. */
async function watched(card, run, action) {
  const entries = Object.keys(scriptsFiles).filter((path) => path.startsWith("SCRIPTS/TOOLS/"));
  const before = await Promise.all(entries.map((path) => card.text(path)));
  const checks = [], seen = [];
  let summary = null, error = null;
  try {
    await action((event) => {
      observe(run, event);
      const state = cardState(run);
      seen.push(state); summary = event.summary ?? summary;
      // The card is a map in memory: read at once, before the installation goes on.
      checks.push((async () => {
        const now = await Promise.all(entries.map((path) => card.text(path))), journal = await journalOn(card);
        return { state, phase: event.phase, journal, untouched: now.every((value, i) => value === before[i]) };
      })());
    });
  } catch (reason) { error = reason; }
  return { checks: await Promise.all(checks), seen: [...new Set(seen)], summary, error };
}

test("what the display says about the card is true of the card", async () => {
  const card = await edgetxCard(FailingCard);
  card.fails = (path) => path.startsWith("GRUPDATE/staging/SCRIPTS/GR/");
  let run = startRun("staged", { installed: true });
  const first = await watched(card, run, (listener) => installPackage(card, release, suite, listener));
  assert.match(String(first.error), /card gone/);
  endRun(run, "failed");
  assert.equal(run.steps.find((step) => step.state === "failed").id, "prepare");
  assert.equal(endState((await pendingTransaction(card))?.phase ?? null, true, true, run.checked), "end.oldWorks");
  card.fails = (path) => path.startsWith("SCRIPTS/TOOLS/");
  run = startRun("resume", { installed: true, journal: "staging" });
  const second = await watched(card, run, (listener) => resumeInstallation(card, suite, listener));
  assert.match(String(second.error), /card gone/);
  endRun(run, "failed");
  assert.equal(run.steps.find((step) => step.state === "failed").id, "finish");
  assert.equal(endState((await pendingTransaction(card)).phase, true, true, run.checked), "end.incomplete");
  card.fails = null;
  run = startRun("resume", { installed: false, journal: "applying" });
  const third = await watched(card, run, (listener) => resumeInstallation(card, undefined, listener));
  assert.equal(third.error, null);
  assert(run.steps.every((step) => step.state === "done"));
  for (const { state, phase, journal, untouched } of [...first.checks, ...second.checks]) {
    if (state === "untouched") assert.equal(journal, null, phase);
    if (state === "oldWorks" || state === "untouched") assert(untouched, phase + ": the old version is still complete");
    if (journal === "applying") assert.equal(state, "incomplete", phase);
  }
  assert.deepEqual(first.seen, ["untouched", "oldWorks"]);
  assert.deepEqual(second.seen, ["oldWorks", "incomplete"]);
  assert.deepEqual(third.seen, ["incomplete", "finished"]);
});

test("the summary counts what the installation did to the card", async () => {
  const files = async (card) => new Map(await Promise.all([...await everything(card)].map(async (path) => [path, await card.text(path)])));
  async function everything(card, folder = "", found = []) {
    for (const entry of await card.list(folder)) {
      const path = folder ? folder + "/" + entry.name : entry.name;
      if (entry.kind === "directory") await everything(card, path, found); else found.push(path);
    }
    return found;
  }
  const card = await edgetxCard(MovingCard);
  const names = Object.keys(scriptsFiles).filter((path) => path !== PILOT); // the pilot's files are left out
  // One file of the package is on the card unchanged, one in the same size with other contents.
  const [same, other] = names.filter((path) => path.startsWith("SCRIPTS/GR/"));
  await card.write(same, new TextEncoder().encode(scriptsFiles[same]));
  await card.write(other, new TextEncoder().encode("x".repeat(new TextEncoder().encode(scriptsFiles[other]).length)));
  for (const again of [false, true]) {
    const before = await files(card);
    const { summary, error } = await watched(card, startRun("staged", { installed: true }), (listener) => installPackage(card, release, suite, listener));
    assert.equal(error, null);
    const after = await files(card), { added, replaced, unchanged, removed } = summary.counts;
    assert.equal(summary.total, after.size - [...after.keys()].filter((path) => !names.includes(path)).length, "every file of the package");
    assert.equal(added, [...after.keys()].filter((path) => !before.has(path)).length, "new");
    assert.equal(removed, [...before.keys()].filter((path) => !after.has(path)).length, "removed");
    assert.equal(added + replaced + unchanged, summary.total);
    if (!again) assert(unchanged >= 1 && replaced >= 1);
    else assert.equal(replaced, names.filter((path) => isEntry(policyFor("lua-scripts"), path)).length, "only the entry files are written again");
  }
});

test("a finished installation whose files no longer check out is not called in place", async () => {
  const card = await edgetxCard(MovingCard), name = "SCRIPTS/GR/MSP/feature.lua";
  card.fault = (op, path) => { if (op === "remove" && path.startsWith("GRUPDATE/staging/")) throw new Error("card gone"); };
  let run = startRun("staged", { installed: true });
  const first = await watched(card, run, (listener) => installPackage(card, release, suite, listener));
  assert.match(String(first.error), /card gone/);
  endRun(run, "failed");
  assert.equal(await journalOn(card), "complete");
  assert.equal(endState("complete", true, true, run.checked), "end.finished", "checked by this run");
  card.fault = null;
  await card.write(name, new TextEncoder().encode("damaged"));
  run = startRun("resume", { installed: true, journal: "complete" });
  const second = await watched(card, run, (listener) => resumeInstallation(card, undefined, listener));
  assert.match(String(second.error), /verification failed/);
  assert.deepEqual(second.seen, ["checking"]);
  assert.equal(endState(await journalOn(card), true, true, run.checked), "end.unchecked");
  run = startRun("discard", { installed: true, journal: "ready" });
  await watched(card, run, (listener) => cancelInstallation(card, listener));
  assert.equal(endState(await journalOn(card), true, true, run.checked), "end.unchecked", "refused: finished by another run");
  // Also when the page had read the journal before another one finished the installation.
  run = startRun("resume", { installed: true, journal: "ready" });
  await watched(card, run, (listener) => resumeInstallation(card, undefined, listener));
  assert.equal(endState(await journalOn(card), true, true, run.checked), "end.unchecked");
});

test("a Resume that still fetches the ZIP claims nothing about the version on the card", () => {
  const run = startRun("resume", { installed: true, journal: "staging" });
  enterStep(run, "download");
  assert.equal(cardState(run), "unread");
  observe(run, { phase: "Checking the card", done: 0, total: 1, journal: "applying" });
  assert.equal(cardState(run), "incomplete");
  assert.equal(cardState(startRun("resume", { installed: true, journal: "applying" })), "incomplete", "a warning is given at once");
});

test("a removed file counts once, also an entry file inside a folder of the package", async () => {
  const card = await ethosCard(), zip = zipFiles(ethosFiles);
  const { summary, error } = await watched(card, startRun("staged", { installed: true }), (listener) => installPackage(card, localRelease("ethos-suite", zip), zip, listener));
  assert.equal(error, null);
  assert.equal(summary.counts.removed, 2, "main.luac and lib/obsolete.lua");
});

test("a Resume and a discard report no counts they do not know", async () => {
  const card = await edgetxCard(FailingCard);
  card.fails = (path) => path.startsWith("GRUPDATE/staging/SCRIPTS/GR/");
  await installPackage(card, release, suite).catch(() => {});
  card.fails = null;
  const run = startRun("discard", { installed: true, journal: "staging" });
  const discarded = await watched(card, run, (listener) => cancelInstallation(card, listener));
  assert.equal(discarded.error, null);
  assert.equal(discarded.summary, null);
  assert(discarded.checks.every(({ untouched }) => untouched), "the software on the card stays as it is");
  card.fails = (path) => path.startsWith("SCRIPTS/TOOLS/");
  await installPackage(card, release, suite).catch(() => {});
  card.fails = null;
  const { summary } = await watched(card, startRun("resume", { journal: "applying" }), (listener) => resumeInstallation(card, undefined, listener));
  assert.equal(summary.counts, undefined);
  assert.equal(summary.total, Object.keys(scriptsFiles).filter((path) => path !== PILOT).length);
});
