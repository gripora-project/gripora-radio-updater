import type { CardStore, FileRecord, PackagePolicy, Phase, PreparedFile, PreparedPackage, ProgressListener, Release, RunCounts, Transaction } from "./model.js";
import { validateRelease } from "./catalog.js";
import { decoder, encoder, isHash, sha256 } from "./hash.js";
import { basename, checkUniquePaths, key, parent, validPath, within } from "./paths.js";
import { isEntry, isAllowed, policyFor, protectedPath, validatePackagePaths } from "./policies.js";
import { preparePackage } from "./prepare.js";
import { identify } from "./recognise.js";
import { Cancelled, SpaceError, inOperation, listFiles, matchesFile, requireFile, writeVerified } from "./store.js";
import { debug, note, traced } from "./trace.js";

export const WORKSPACE = "GRUPDATE";
const STATE = WORKSPACE + "/transaction.json";
const STAGING = WORKSPACE + "/staging";
const RESERVE = WORKSPACE + "/reserve.bin";
const SCRATCH = WORKSPACE + "/native-writes";
const phases: readonly Phase[] = ["staging", "ready", "applying", "complete"];
const maxStateBytes = 8 * 1024 * 1024;
const maxFileCount = 20_000;
const maxTotalBytes = 256 * 1024 * 1024;

function validateTransaction(value: unknown): Transaction {
  if (!value || typeof value !== "object") throw new Error("Unrecognised updater state.");
  const tx = value as Transaction;
  if (tx.format !== 1 || !phases.includes(tx.phase) || !Array.isArray(tx.files) ||
      tx.files.length === 0 || tx.files.length > maxFileCount || !Number.isSafeInteger(tx.protectedCount) || tx.protectedCount < 0) {
    throw new Error("Unrecognised updater state.");
  }
  tx.release = validateRelease(tx.release);
  const policy = policyFor(tx.release.packageId);
  let total = 0;
  for (const file of tx.files) {
    if (!file || typeof file.path !== "string" || !Number.isSafeInteger(file.size) || file.size < 0 || !isHash(file.sha256)) {
      throw new Error("Invalid updater file record.");
    }
    total += file.size;
  }
  if (total > maxTotalBytes) throw new Error("Unsupported updater state size.");
  checkUniquePaths(tx.files.map((file) => file.path));
  validatePackagePaths(policy, tx.files.map((file) => file.path));
  // Files taken for unchanged when the installation was planned (the card held one of the same
  // size): neither staged nor moved, verified in place.
  if (tx.unchanged !== undefined) {
    const paths = new Set(tx.files.map((file) => file.path));
    if (!Array.isArray(tx.unchanged) || new Set(tx.unchanged).size !== tx.unchanged.length ||
        tx.unchanged.some((path) => typeof path !== "string" || !paths.has(path) || isEntry(policy, path))) {
      throw new Error("Invalid updater file record.");
    }
  }
  return tx;
}

export async function pendingTransaction(store: CardStore): Promise<Transaction | null> {
  const kind = await store.kind(WORKSPACE, "directory");
  if (!kind) return null;
  if (kind !== "directory") throw new Error("The card already contains a file named " + WORKSPACE + ".");
  const state = await store.read(STATE);
  if (!state) {
    const entries = await store.list(WORKSPACE);
    if (entries.length === 0) return null;
    // Interrupted while the desktop app wrote its first journal: the scratch
    // folder only ever holds temporary copies, and the next cleanup removes it.
    if (entries.length === 1 && key(entries[0].name) === "native-writes" && entries[0].kind === "directory" &&
        (await store.list(SCRATCH)).every((entry) => entry.kind === "file")) return null;
    throw new Error("Unrecognised GRUPDATE folder. Leave it intact and inspect it before updating.");
  }
  if (state.length > maxStateBytes) throw new Error("Updater state exceeds its size limit.");
  try { return validateTransaction(JSON.parse(decoder.decode(state))); }
  catch (error) { throw new Error("Cannot read the existing updater transaction: " + String(error)); }
}

async function saveState(store: CardStore, tx: Transaction, phase: Phase, run?: Run["run"]): Promise<void> {
  if (run) run.written = true;
  const next = { ...tx, phase };
  validateTransaction(next);
  const bytes = encoder.encode(JSON.stringify(next));
  if (bytes.length > maxStateBytes) throw new Error("Updater state exceeds its size limit.");
  await writeVerified(store, STATE, bytes, { path: STATE, size: bytes.length, sha256: await sha256(bytes) });
  tx.phase = phase;
  debug("Journal: phase " + phase + " (" + tx.files.length + " files)");
}

export interface ActionOptions {
  /** The Cancel button: the action stops after the current file or step. */
  signal?: AbortSignal;
}

/** The progress listener of one action, which also stops it when the pilot cancelled: every file
 * done and every new phase passes through it, so the action stops after the current file. A stop
 * before the journal is written leaves nothing on the card; after it, the journal stays and
 * Resume finishes the installation, as after any interruption. */
function guarded(listener: ProgressListener, options: ActionOptions) {
  const run = { phase: "Checking the card", written: false, tx: null as Transaction | null, counts: undefined as RunCounts | undefined };
  const report: ProgressListener = (progress) => {
    run.phase = progress.phase;
    listener({ ...progress, journal: run.written && run.tx ? run.tx.phase : null,
      ...(progress.phase === "Installation complete" && run.tx ? { summary: { total: run.tx.files.length, counts: run.counts } } : {}) });
    // Pressed as the last step ended: the installation is complete, there is nothing to stop.
    if (options.signal?.aborted && run.phase !== "Installation complete") throw new Cancelled(run.phase, run.written);
  };
  return { run, report };
}
type Run = ReturnType<typeof guarded>;

/** The card's system, checked once per action from the card root's listing and RADIO/radio.yml: the
 * packages on the card are not needed to write one, so the selection's full recognition is not run
 * again (it took minutes through Android's storage access). */
async function verifyCard(store: CardStore, policy: PackagePolicy, { report }: Run, options: ActionOptions): Promise<void> {
  report({ phase: "Checking the card", done: 0, total: 1 });
  let card;
  try { card = await traced("checking the card", () => identify(store, options.signal)); }
  catch (error) { if (error instanceof Cancelled) report({ phase: "Checking the card", done: 0, total: 1 }); throw error; }
  if (card.system !== policy.system) throw new Error("Select the root of a " + policy.system + " radio card.");
  report({ phase: "Checking the card", done: 1, total: 1 });
}

function stagePath(path: string): string {
  return STAGING + "/" + validPath(path);
}

const WORKERS = 4;
async function parallel<T>(items: readonly T[], task: (item: T) => Promise<void>): Promise<void> {
  let index = 0;
  let failure: unknown;
  let failed = false;
  await Promise.all(Array.from({ length: WORKERS }, async () => {
    while (!failed && index < items.length) {
      const item = items[index++];
      try { await task(item); }
      catch (error) { if (!failed) failure = error; failed = true; }
    }
  }));
  if (failed) throw failure;
}

/** One phase over many files, traced as one step (the desktop app's Installer.group). */
const phaseStep = <T>(phase: string, count: number, work: () => Promise<T>) => traced(phase + ": " + count + " files", work);
function progressCounter(phase: string, total: number, listener: ProgressListener) {
  let done = 0;
  listener({ phase, done, total });
  // A file the step only passes over reports too, uncounted: every report is a point where Cancel stops.
  return (detail?: string, counted = true) => listener({ phase, done: counted ? ++done : done, total, detail });
}
async function verifyFiles(store: CardStore, files: readonly FileRecord[], path: (file: FileRecord) => string, phase: string, listener: ProgressListener) {
  const progress = progressCounter(phase, files.length, listener);
  await phaseStep(phase, files.length, () => parallel(files, async (file) => {
    await requireFile(store, path(file), file);
    progress(file.path);
  }));
}

function samePlan(tx: Transaction, prepared: PreparedPackage): boolean {
  if (tx.release.sha256 !== prepared.release.sha256 || tx.release.packageId !== prepared.release.packageId ||
      tx.release.size !== prepared.release.size || tx.files.length !== prepared.files.length) return false;
  const expected = new Map(tx.files.map((file) => [key(file.path), file]));
  return prepared.files.every((file) => {
    const record = expected.get(key(file.path));
    return record?.path === file.path && record.size === file.size && record.sha256 === file.sha256;
  });
}

/** Whether the card holds a file of the record's size at path. Its bytes are not read here: the final
 * check reads every file, and replaces one that has the size and other contents. */
async function holds(store: CardStore, path: string, record: FileRecord): Promise<boolean> {
  return store.size ? await store.size(path) === record.size : matchesFile(store, path, record);
}

/** The files taken for unchanged, by name and size, and how many of the package's names the card holds
 * at all. Entry files are always written, so they are not looked for here: the installation removes them
 * before it restores them, last, and counts them there. One listing per folder, then one size per file. */
async function findUnchanged(store: CardStore, policy: PackagePolicy, files: readonly FileRecord[], listener: ProgressListener): Promise<{ found: string[]; present: number }> {
  const folders = new Map<string, Promise<Set<string>>>();
  const listing = (folder: string): Promise<Set<string>> => {
    let names = folders.get(key(folder));
    if (!names) {
      names = (async () => {
        // A folder whose parent does not hold it holds nothing; it is not looked up.
        if (folder && !(await listing(parent(folder))).has("dir:" + key(basename(folder)))) return new Set<string>();
        try {
          return new Set((await store.list(folder)).map((entry) => (entry.kind === "directory" ? "dir:" : "file:") + key(entry.name)));
        } catch { return new Set<string>(); } // a file where the folder would be: nothing unchanged there
      })();
      folders.set(key(folder), names);
    }
    return names;
  };
  const found: string[] = [];
  let present = 0;
  const done = progressCounter("Comparing with the card", files.length, listener);
  await phaseStep("Comparing with the card", files.length, () => parallel(files, async (file) => {
    if (!isEntry(policy, file.path) && (await listing(parent(file.path))).has("file:" + key(basename(file.path)))) {
      present++;
      if (await holds(store, file.path, file)) found.push(file.path);
    }
    done(file.path);
  }));
  listener({ phase: "Unchanged files", done: found.length, total: files.length });
  debug("Unchanged: " + found.length + " of " + files.length + " files");
  return { found, present };
}

type Location = "staged" | "placed";
/** A file of the package is neither in staging nor in place; raised before any change. */
export class SourceMissing extends Error {}
/** Where a file of the package is right now: verified in staging, or verified at its destination
 * (unchanged from the start, or moved there while applying). Anything else stops before another write. */
async function locate(store: CardStore, tx: Transaction, file: FileRecord): Promise<Location> {
  if (await matchesFile(store, stagePath(file.path), file)) { debug("locate " + file.path + ": staged"); return "staged"; }
  // Never an entry file: apply removes the entries again before it restores them from staging.
  if (!isEntry(policyFor(tx.release.packageId), file.path) && (tx.phase === "applying" || tx.unchanged?.includes(file.path)) &&
      await matchesFile(store, file.path, file)) { debug("locate " + file.path + ": in place"); return "placed"; }
  throw new SourceMissing("File verification failed: " + stagePath(file.path));
}
async function locateAll(store: CardStore, tx: Transaction, listener: ProgressListener): Promise<Map<string, Location>> {
  const where = new Map<string, Location>();
  const progress = progressCounter("Verifying staging", tx.files.length, listener);
  await phaseStep("Verifying staging", tx.files.length,
    () => parallel(tx.files, async (file) => { where.set(file.path, await locate(store, tx, file)); progress(file.path); }));
  return where;
}

/** Puts what is not on the card yet into staging and says where every file now is; the caller applies
 * from that answer. What is staged was read back. `fresh`: a new installation, which has nothing in
 * staging and leaves the files taken for unchanged to the final check; a resume reads every file,
 * since the card may have changed since the interruption. */
async function stage(store: CardStore, tx: Transaction, prepared: PreparedPackage, listener: ProgressListener, fresh = false): Promise<Map<string, Location>> {
  if (!samePlan(tx, prepared)) throw new Error("Choose exactly the original package ZIP to resume staging.");
  const unchanged = new Set(tx.unchanged ?? []);
  const where = new Map<string, Location>();
  // Counted are the files this step has work with: not those a new installation leaves alone.
  const left = (file: FileRecord) => fresh && unchanged.has(file.path);
  const progress = progressCounter("Staging package", prepared.files.filter((file) => !left(file)).length, listener);
  await phaseStep("Staging package", prepared.files.length, () => parallel(prepared.files, async (file) => {
    const destination = stagePath(file.path);
    // Already in place (unchanged from the start, or moved there before an interruption): not written
    // again. An entry file always needs its staged copy.
    if (!fresh && await matchesFile(store, destination, file)) {
      where.set(file.path, "staged");
      debug("stage " + file.path + ": already staged");
    } else if (!isEntry(policyFor(tx.release.packageId), file.path) && (unchanged.has(file.path) || tx.phase === "applying") &&
        (fresh || await matchesFile(store, file.path, file))) {
      where.set(file.path, "placed");
      debug("stage " + file.path + ": already in place");
    } else {
      await writeVerified(store, destination, file.bytes, file);
      where.set(file.path, "staged");
      debug("stage " + file.path + ": written (" + file.size + " bytes)");
    }
    progress(file.path, !left(file));
  }));
  if (tx.phase === "staging") await saveState(store, tx, "ready");
  return where;
}

async function capacityProbe(store: CardStore, files: readonly FileRecord[], listener: ProgressListener) {
  const size = files.reduce((sum, file) => sum + file.size, 0);
  listener({ phase: "Checking allocation", done: 0, total: size });
  debug("Space check: " + size + " bytes needed for " + files.length + " files, written as a probe");
  // This real write is an early failure probe, not a physical free-space guarantee.
  await store.write(RESERVE, new Uint8Array(size));
  // The size is enough to show the space was allocated; reading the whole file back doubled the
  // time on a radio's slow USB storage.
  const written = store.size ? await store.size(RESERVE) : (await store.read(RESERVE))?.length;
  if (written !== size) throw new Error("Allocation check failed.");
  await store.remove(RESERVE);
  listener({ phase: "Checking allocation", done: size, total: size });
}

/** What the final check may need to replace files taken for unchanged: a replacement is written beside
 * the old file, as many at a time as there are workers. */
function repairReserve(tx: Transaction): FileRecord[] {
  const unchanged = new Set(tx.unchanged ?? []);
  return tx.files.filter((file) => unchanged.has(file.path)).sort((a, b) => b.size - a.size).slice(0, WORKERS);
}

/** The largest common FAT32 cluster: the page cannot ask for the card's, so each file is rounded up to it. */
const CLUSTER = 32 * 1024;
/** What the installation of `tx` takes on the card in all, in MB, at most: the files it writes, the
 * entry files a second time (a Resume stages them) and what the final check may replace. `copying`: the
 * staged files are copied into place, not moved, so each of them is on the card twice for a while. */
export function spaceNeeded(tx: Transaction, copying = false): number {
  const policy = policyFor(tx.release.packageId), unchanged = new Set(tx.unchanged ?? []);
  const written = tx.files.filter((file) => !unchanged.has(file.path)), twice = tx.files.filter((file) => isEntry(policy, file.path));
  const copied = copying ? written.filter((file) => !isEntry(policy, file.path)) : [];
  const files = [...written, ...twice, ...copied, ...repairReserve(tx)];
  return Math.ceil(files.reduce((sum, file) => sum + Math.ceil(file.size / CLUSTER) * CLUSTER, 0) / (1024 * 1024));
}
/** `on`: staged files are moved into place; if not, they are copied. `sure`: that is known, not only
 * expected; until then the second copy counts as needed. */
interface Moving { on: boolean; sure: boolean }
const movable = (store: CardStore) => !!store.move && (store.canMove?.() ?? true);
/** A write that found no room on the card names the space the installation needs. */
async function namingSpace<T>(tx: Transaction, moving: Moving, work: () => Promise<T>): Promise<T> {
  try { return await work(); }
  catch (error) {
    if ((error as { name?: unknown } | null)?.name !== "QuotaExceededError") throw error;
    debug("The card is full: " + String(error));
    throw new SpaceError(spaceNeeded(tx, !(moving.on && moving.sure)));
  }
}

function previousEntryPaths(policy: PackagePolicy): string[] {
  return policy.entryFiles.flatMap((entry) => [entry, entry + "c", entry + ".crswap", entry + "c.crswap"]);
}
async function checkEntryPaths(store: CardStore, policy: PackagePolicy): Promise<void> {
  for (const path of previousEntryPaths(policy)) {
    if (await store.kind(path) === "directory") throw new Error("A directory blocks an entry file: " + path);
  }
}
/** Returns the entry files the card held, by key. */
async function removeEntryFiles(store: CardStore, policy: PackagePolicy): Promise<Set<string>> {
  await checkEntryPaths(store, policy);
  const removed = new Set<string>();
  for (const path of previousEntryPaths(policy)) {
    if (await store.kind(path) === "file") { debug("remove entry " + path); await store.remove(path); removed.add(key(path)); }
    if (await store.kind(path)) throw new Error("Could not remove the previous entry: " + path);
  }
  return removed;
}

async function pruneEmpty(store: CardStore, tree: string, policy: PackagePolicy): Promise<void> {
  if (protectedPath(policy, tree) || await store.kind(tree, "directory") !== "directory") return;
  for (const entry of await store.list(tree)) {
    if (entry.kind === "directory") await pruneEmpty(store, tree + "/" + entry.name, policy);
  }
  if ((await store.list(tree)).length === 0) await store.remove(tree, false, "directory");
}

async function planPrune(store: CardStore, policy: PackagePolicy, tx: Transaction): Promise<string[]> {
  const wanted = new Set(tx.files.map((file) => key(file.path)));
  const stale: string[] = [];
  for (const tree of policy.replaceTrees) {
    for (const path of await listFiles(store, tree)) {
      if (!protectedPath(policy, path) && !wanted.has(key(path))) stale.push(path);
    }
  }
  return stale;
}
async function checkDestinations(store: CardStore, policy: PackagePolicy, tx: Transaction, stale: readonly string[]) {
  const removed = new Set(stale.map(key));
  const checked = new Set<string>();
  for (const file of tx.files) {
    const ancestors: string[] = [];
    for (let directory = parent(file.path); directory; directory = parent(directory)) ancestors.unshift(directory);
    let clear = true;
    for (const directory of ancestors) {
      if (checked.has(key(directory))) continue;
      const kind = await store.kind(directory, "directory");
      if (kind === "file") {
        if (removed.has(key(directory))) { clear = false; break; }
        throw new Error("A file blocks a directory: " + directory);
      }
      checked.add(key(directory));
      if (!kind) { clear = false; break; }
    }
    if (clear && await store.kind(file.path) === "directory" && !(policy.replaceTrees.some((tree) => within(file.path, tree)) &&
        (await listFiles(store, file.path)).every((path) => removed.has(key(path))))) {
      throw new Error("A directory blocks a file: " + file.path);
    }
  }
}
async function prune(store: CardStore, policy: PackagePolicy, stale: readonly string[], listener: ProgressListener) {
  const done = progressCounter("Removing obsolete package files", stale.length, listener);
  debug("Obsolete package files: " + stale.length);
  for (const path of stale) if (!isAllowed(policy, path)) throw new Error("Refusing to remove an unowned file: " + path);
  await parallel(stale, async (path) => {
    await store.remove(path);
    debug("remove obsolete " + path);
    done(path);
  });
  for (const tree of policy.replaceTrees) await pruneEmpty(store, tree, policy);
}

async function moveWorks(store: CardStore): Promise<boolean> {
  const from = SCRATCH + "/move-check/from/check.bin", to = SCRATCH + "/move-check/to/check.bin";
  try {
    await store.write(from, new Uint8Array(1));
    await store.move!(from, to);
    const works = await store.kind(to) === "file" && !await store.kind(from);
    debug("Move check: files are " + (works ? "moved" : "copied"));
    return works;
  } catch (error) {
    note("Files are copied instead of moved: " + String(error));
    return false;
  }
}

/** Copies a staged file into place unless it is there already; says which. */
async function copyFile(store: CardStore, file: FileRecord): Promise<boolean> {
  if (await matchesFile(store, file.path, file)) return false;
  const bytes = await requireFile(store, stagePath(file.path), file);
  await writeVerified(store, file.path, bytes, file);
  return true;
}

/** Code and resources: renamed from staging where the store can (nothing is copied; staging was
 * verified before and every file is verified in place at the end), else copied as before. */
async function placeGroup(store: CardStore, tx: Transaction, policy: PackagePolicy, where: Map<string, Location>, moving: Moving, listener: ProgressListener) {
  const files = tx.files.filter((file) => !isEntry(policy, file.path));
  const staged = new Set(files.filter((file) => where.get(file.path) === "staged").map((file) => file.path));
  const done = progressCounter("Installing code and resources", staged.size, listener);
  await phaseStep("Installing code and resources", files.length, () => parallel(files, async (file) => {
    if (!isAllowed(policy, file.path)) throw new Error("Refusing to install outside the package.");
    if (where.get(file.path) !== "staged") debug("place " + file.path + ": skipped, already in place");
    else {
      if (moving.on) {
        try { await store.move!(stagePath(file.path), file.path); where.set(file.path, "placed"); debug("place " + file.path + ": moved"); }
        catch (error) {
          // The browser cannot move here (or this one move failed): copy from now on. The file is
          // looked up again first, since the failed move may still have taken place.
          if (moving.on) note("Files are copied instead of moved: " + String(error));
          moving.on = false;
          where.set(file.path, await locate(store, { ...tx, phase: "applying" }, file));
        }
      }
      if (where.get(file.path) === "staged") debug("place " + file.path + ": " + (await copyFile(store, file) ? "copied" : "already in place"));
    }
    done(file.path, staged.has(file.path));
  }));
}

async function copyEntries(store: CardStore, tx: Transaction, policy: PackagePolicy, listener: ProgressListener) {
  // Entry files are copied, so their staged copies survive a resume after the entries were removed again.
  const files = tx.files.filter((file) => isEntry(policy, file.path));
  const done = progressCounter("Restoring entry files", files.length, listener);
  await phaseStep("Restoring entry files", files.length, () => parallel(files, async (file) => {
    if (!isAllowed(policy, file.path)) throw new Error("Refusing to install outside the package.");
    debug("restore entry " + file.path + ": " + (await copyFile(store, file) ? "copied" : "already in place"));
    done(file.path);
  }));
}

async function cleanup(store: CardStore, listener: ProgressListener): Promise<void> {
  // The caller must have validated the state as its own transaction before cleanup. The temporary
  // files are listed once and removed with progress: on a radio's slow USB storage this step alone
  // took minutes while the status still showed the last verified file.
  const trees = [STAGING, SCRATCH];
  const counts = await Promise.all(trees.map(async (tree) => (await listFiles(store, tree)).length));
  const done = progressCounter("Removing temporary files", counts[0] + counts[1], listener);
  debug("Cleanup: " + (counts[0] + counts[1]) + " temporary files");
  for (const tree of trees) {
    // In one walk with the folders held where the store can, else file by file.
    if (store.removeTree) await store.removeTree(tree, () => done());
    else {
      for (const path of await listFiles(store, tree)) { await store.remove(path); done(); }
      await store.remove(tree, true); // only empty folders are left
    }
  }
  await store.remove(RESERVE); // written by older versions of the page
  const remaining = await store.list(WORKSPACE);
  if (remaining.some((entry) => key(entry.name) !== "transaction.json" && key(entry.name) !== "transaction.json.crswap")) {
    throw new Error("Unexpected files remain in GRUPDATE; inspect them before clearing the transaction.");
  }
  await store.remove(STATE + ".crswap");
  await store.remove(STATE);
  if ((await store.list(WORKSPACE)).length === 0) await store.remove(WORKSPACE, false, "directory");
}

/** Every code and resource file, read where it now is. One that was taken for unchanged by its size
 * and holds other contents is written from the package here (`originals`, while the ZIP is at hand)
 * and read back; any other mismatch stops the installation before the entry files return. */
async function verifyCode(store: CardStore, tx: Transaction, policy: PackagePolicy, listener: ProgressListener, originals?: ReadonlyMap<string, PreparedFile>, counts?: RunCounts) {
  const files = tx.files.filter((file) => !isEntry(policy, file.path)), presumed = new Set(tx.unchanged ?? []);
  const progress = progressCounter("Verifying code and resources", files.length, listener);
  let replaced = 0;
  await phaseStep("Verifying code and resources", files.length, () => parallel(files, async (file) => {
    const original = presumed.has(file.path) ? originals?.get(file.path) : undefined;
    if (!original) await requireFile(store, file.path, file);
    else if (!await matchesFile(store, file.path, file)) {
      await writeVerified(store, file.path, original.bytes, file);
      replaced++;
      debug("replace " + file.path + ": same size, other contents");
    }
    progress(file.path);
  }));
  if (counts) { counts.unchanged -= replaced; counts.replaced += replaced; }
  if (replaced) note("Replaced after the check: " + replaced + " files of the same size with other contents");
}

/** Whether the card holds nothing of this package yet: no entry file and none of the folders it owns. */
async function nothingInstalled(store: CardStore, policy: PackagePolicy): Promise<boolean> {
  for (const path of previousEntryPaths(policy)) if (await store.kind(path)) return false;
  for (const tree of policy.replaceTrees) if (await store.kind(tree, "directory")) return false;
  return true;
}

/** A card without this package: there is no working installation to keep until the new one is
 * complete, so every file is written straight to its place instead of to staging first. The journal
 * says "applying" before the first of them; Resume after an interruption keeps what is in place and
 * needs the original ZIP for the rest. */
async function writeDirectly(store: CardStore, tx: Transaction, prepared: PreparedPackage, policy: PackagePolicy, listener: ProgressListener, counts?: RunCounts) {
  debug("Nothing of this package is on the card: files are written straight to their place");
  await checkDestinations(store, policy, tx, []);
  const originals = new Map(prepared.files.map((file) => [file.path, file])), unchanged = new Set(tx.unchanged ?? []);
  const write = (phase: string, files: readonly PreparedFile[]) => {
    const done = progressCounter(phase, files.filter((file) => !unchanged.has(file.path)).length, listener);
    return phaseStep(phase, files.length, () => parallel(files, async (file) => {
      if (!isAllowed(policy, file.path)) throw new Error("Refusing to install outside the package.");
      if (unchanged.has(file.path)) debug("place " + file.path + ": skipped, already in place");
      else { await writeVerified(store, file.path, file.bytes, file); debug("place " + file.path + ": written (" + file.size + " bytes)"); }
      done(file.path, !unchanged.has(file.path));
    }));
  };
  // The entry files count twice: a Resume stages them before it copies them into place.
  await capacityProbe(store, [...tx.files.filter((file) => !unchanged.has(file.path)),
    ...tx.files.filter((file) => isEntry(policy, file.path)), ...repairReserve(tx)], listener);
  await saveState(store, tx, "applying");
  await write("Installing code and resources", prepared.files.filter((file) => !isEntry(policy, file.path)));
  await verifyCode(store, tx, policy, listener, originals, counts);
  const entries = prepared.files.filter((file) => isEntry(policy, file.path));
  await write("Restoring entry files", entries);
  await finish(store, tx, listener, entries);
}

/** `files`: what this action has not verified in place yet; every file when it starts here. */
async function finish(store: CardStore, tx: Transaction, listener: ProgressListener, files: readonly FileRecord[] = tx.files) {
  await verifyFiles(store, files, (file) => file.path, "Verifying installation", listener);
  if (tx.phase !== "complete") await saveState(store, tx, "complete");
  await cleanup(store, listener);
  listener({ phase: "Installation complete", done: 1, total: 1 });
}

/** The card was checked at the start of this action. `located`: where this action's staging left
 * every file; without it (a resume from the journal alone) every file is looked for. `prepared`: the
 * package, while its ZIP is at hand. */
async function apply(store: CardStore, tx: Transaction, moving: Moving, listener: ProgressListener, located?: Map<string, Location>, prepared?: PreparedPackage, counts?: RunCounts) {
  const policy = policyFor(tx.release.packageId);
  if (tx.phase === "complete") { await finish(store, tx, listener); return; }
  if (tx.phase !== "ready" && tx.phase !== "applying") throw new Error("The package has not been fully staged.");
  const where = located ?? await locateAll(store, tx, listener);
  // Discover existing ownership and directory conflicts before the irreversible
  // phase whenever the old installation is still complete.
  await checkEntryPaths(store, policy);
  const stale = await planPrune(store, policy, tx);
  await checkDestinations(store, policy, tx, stale);
  // Moving takes no new space, staging already proved it. Whether this card lets the browser move
  // is tried on a 1-byte file inside the updater's own folder, on a resume too; if not, what is
  // still staged is copied and the space for that is probed first, as before.
  // The entry files are always copied, so their space is probed too, before any entry is removed;
  // so is the space the final check needs to replace files (only while the package is at hand).
  if (moving.on) moving.on = moving.sure = await moveWorks(store);
  await capacityProbe(store, [...tx.files.filter((file) => where.get(file.path) === "staged" && (!moving.on || isEntry(policy, file.path))),
    ...(prepared ? repairReserve(tx) : [])], listener);
  // Persist the destructive boundary before removing a single installed entry.
  if (tx.phase === "ready") await saveState(store, tx, "applying");
  // Cancel stops here for the last time before anything installed is removed.
  listener({ phase: "Removing obsolete package files", done: 0, total: stale.length });
  const entries = await removeEntryFiles(store, policy);
  await prune(store, policy, stale, listener);
  if (counts) {
    const replaced = tx.files.filter((file) => entries.has(key(file.path))).length;
    counts.added -= replaced; counts.replaced += replaced; // An entry file inside a folder of the package is in both lists.
    counts.removed = new Set([...stale.map(key), ...entries]).size - replaced;
  }
  await placeGroup(store, tx, policy, where, moving, listener);
  // Every code and resource file, the unchanged ones too, is verified where it now is before the
  // entries that start them return. Only the entries, copied after this, are then left to verify.
  await verifyCode(store, tx, policy, listener, prepared && new Map(prepared.files.map((file) => [file.path, file])), counts);
  await copyEntries(store, tx, policy, listener);
  await finish(store, tx, listener, tx.files.filter((file) => isEntry(policy, file.path)));
}

export async function installPackage(store: CardStore, release: Release, bytes: Uint8Array, listener: ProgressListener = () => {},
    options: ActionOptions = {}): Promise<void> {
  const guard = guarded(listener, options), report = guard.report;
  return inOperation(store, async () => {
    debug("Install " + release.packageId + " " + release.version + " (" + release.asset + ", " + bytes.length + " bytes)");
    await verifyCard(store, policyFor(release.packageId), guard, options);
    if (await pendingTransaction(store)) throw new Error("Finish or cancel the existing updater transaction first.");
    report({ phase: "Checking archive", done: 0, total: 1 });
    const prepared = await traced("reading the archive", () => preparePackage(release, bytes));
    debug("Archive: " + prepared.files.length + " files, " + prepared.protectedCount + " protected left out; SHA-256 and size match");
    report({ phase: "Checking archive", done: 1, total: 1 });
    const files = prepared.files.map(({ path, size, sha256 }) => ({ path, size, sha256 }));
    const { found: unchanged, present } = await findUnchanged(store, policyFor(release.packageId), files, report);
    const tx: Transaction = {
      format: 1, phase: "staging", release: prepared.release, protectedCount: prepared.protectedCount, files,
      ...(unchanged.length ? { unchanged } : {})
    };
    const counts: RunCounts = { added: files.length - present, replaced: present - unchanged.length, unchanged: unchanged.length, removed: 0 };
    guard.run.tx = tx; guard.run.counts = counts;
    // The last moment nothing is on the card yet.
    if (options.signal?.aborted) throw new Cancelled(guard.run.phase, false);
    const moving: Moving = { on: movable(store), sure: false };
    await namingSpace(tx, moving, async () => {
      await saveState(store, tx, "staging", guard.run);
      const policy = policyFor(release.packageId);
      if (await nothingInstalled(store, policy)) {
        moving.on = moving.sure = true; // written straight to its place: nothing is copied
        await writeDirectly(store, tx, prepared, policy, report, counts);
      } else await apply(store, tx, moving, report, await stage(store, tx, prepared, report, true), prepared, counts);
    });
  });
}

/** `recover`, if given, fetches the original ZIP again (by its digest); it is asked for only when a
 * file is neither staged nor in place, and its bytes must match the journal like any ZIP. */
export async function resumeInstallation(store: CardStore, bytes?: Uint8Array, listener: ProgressListener = () => {},
    recover?: () => Promise<Uint8Array | null>, options: ActionOptions = {}): Promise<void> {
  const guard = guarded(listener, options), report = guard.report;
  return inOperation(store, async () => {
    const tx = await pendingTransaction(store);
    if (!tx) throw new Error("There is no interrupted installation.");
    // The journal is on the card: a stop leaves it there, as it was found.
    guard.run.written = true; guard.run.tx = tx;
    debug("Resume: journal phase " + tx.phase + ", " + tx.files.length + " files, " + (bytes ? "with" : "without") + " the ZIP");
    await verifyCard(store, policyFor(tx.release.packageId), guard, options);
    if (tx.phase === "staging" && !bytes) throw new Error("Provide the original ZIP to complete staging.");
    // Left by an interruption during the space check, it would take the space the files need.
    if (await store.kind(RESERVE)) await store.remove(RESERVE);
    const restage = async (original: Uint8Array) => {
      // The original archive can repair missing or damaged staging even after the
      // destructive boundary. Never downgrade an applying transaction to ready.
      const prepared = await preparePackage(tx.release, original);
      return stage(store, tx, prepared, report);
    };
    const moving: Moving = { on: movable(store), sure: false };
    await namingSpace(tx, moving, async () => {
      const located = bytes && tx.phase !== "complete" ? await restage(bytes) : undefined;
      try { await apply(store, tx, moving, report, located); }
      catch (error) {
        // Raised while the files are located, before any change.
        if (!(error instanceof SourceMissing) || bytes || !recover) throw error;
        debug("Resume: a file is neither staged nor in place; fetching the original ZIP again");
        const original = await recover();
        if (!original) throw error;
        await apply(store, tx, moving, report, await restage(original));
      }
    });
  });
}

export async function cancelInstallation(store: CardStore, listener: ProgressListener = () => {}, options: ActionOptions = {}): Promise<void> {
  const guard = guarded(listener, options);
  return inOperation(store, async () => {
    const tx = await pendingTransaction(store);
    if (!tx) throw new Error("There is no interrupted installation.");
    guard.run.written = true; guard.run.tx = tx;
    await verifyCard(store, policyFor(tx.release.packageId), guard, options);
    if (tx.phase !== "staging" && tx.phase !== "ready") throw new Error("The existing installation has been modified. Resume the update to finish it.");
    debug("Cancel: journal phase " + tx.phase);
    // Once files are removed the discard runs to its end: a stop here would leave a journal that
    // reads as fully staged while its files are gone, which Resume cannot finish without the ZIP.
    await cleanup(store, listener);
  });
}
