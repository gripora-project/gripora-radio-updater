import type { CardStore, Entry } from "./model.js";
import { arrayBuffer } from "./hash.js";
import { basename, entryIn, key, parent, validPath, within } from "./paths.js";
import { fromCard } from "./store.js";
import { debug, note, traced } from "./trace.js";

const isMissing = (error: unknown) => error instanceof DOMException && error.name === "NotFoundError";
const isMismatch = (error: unknown) => error instanceof DOMException && error.name === "TypeMismatchError";
const isInvalidState = (error: unknown) => error instanceof DOMException && error.name === "InvalidStateError";

// Chromium rejects a File System Access call with InvalidStateError ("An operation that depends on
// state cached in an interface object was made but the state had changed since it was read from
// disk") when the browser's own file call failed without a more specific reason
// (base::File::FILE_ERROR_FAILED). Opening a handle, getFile(), writing, moving and removing can all
// fail that way; reading the bytes of a File that is out of date fails with NotReadableError
// instead. On a FAT card the same call succeeds a moment later, as a resumed installation showed. Such
// a call is therefore tried again, a few times with growing pauses, each time from a fresh lookup
// from the card root, so no handle or File from the failed attempt is used again. No other error is
// retried; after the last attempt the error stands and the installation can be resumed.
let retryPauses: readonly number[] = [100, 300, 1000];
/** For tests: the pauses before each retry (their count is the number of retries). */
export function setRetryPauses(pauses: readonly number[]) { retryPauses = pauses; }
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Runs one card operation, again after an InvalidStateError while `again()` (asked before each retry) allows it. */
async function settle<T>(operation: string, path: string, work: () => Promise<T>, again: () => Promise<boolean> = async () => true,
    fresh: () => void = () => {}): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const start = performance.now();
    try { return await work(); }
    catch (error) {
      if (!isInvalidState(error) || attempt > retryPauses.length || !await again()) throw fromCard(error);
      const wait = retryPauses[attempt - 1];
      note("Retrying " + operation + " " + path + ": Chrome refused it with InvalidStateError (attempt " + attempt + " of " + retryPauses.length + ")");
      debug("retry " + operation + " " + path + ": InvalidStateError after " + Math.round(performance.now() - start) + " ms, next attempt in " + wait + " ms");
      await pause(wait);
      fresh();
    }
  }
}

type Kind = Entry["kind"];

/** Opens `name` as the kind the caller expects first. Asking a folder for a file handle when the
 * name is a folder (or the reverse) is answered with TypeMismatchError; through Android's storage
 * access that answer took up to 100 s for a folder with many entries, where opening it as a folder
 * took a fraction of that. */
async function lookup(dir: FileSystemDirectoryHandle, name: string, where: string, preferred: Kind = "file", casing = true): Promise<FileSystemHandle | null> {
  const direct = (kind: Kind) => traced<FileSystemHandle>("open " + kind + " " + where,
    () => kind === "file" ? dir.getFileHandle(name) : dir.getDirectoryHandle(name));
  let exact: FileSystemHandle | null = null;
  try { exact = await direct(preferred); }
  catch (error) {
    if (isMismatch(error)) exact = await direct(preferred === "file" ? "directory" : "file");
    else if (!isMissing(error)) throw error;
  }
  // An exact hit is used as it is. Listing the folder on every lookup to look for a second
  // entry in other casing made each file a folder scan, which on Android's storage access
  // costs seconds per file, and on a case-insensitive card the hit carries the asked-for name
  // anyway. Two case-equivalent names are still refused when there is no exact hit.
  if (exact || !casing) return exact;
  return traced("casing check for " + where, async () => {
    let match: FileSystemHandle | null = null;
    let count = 0;
    for await (const candidate of dir.values()) {
      count++;
      if (key(candidate.name) === key(name)) {
        if (match) throw new Error("Ambiguous casing: " + name);
        match = candidate;
      }
    }
    debug("casing check for " + where + ": " + count + " entries, " + (match ? "found as " + match.name : "not there"));
    return match;
  });
}


/** What one operation (a recognition, an installation, a resume, a cancel) has learned about the
 * card: the folder handles it opened and the folders it listed, by the path as it was asked for (on a
 * case-sensitive card SCRIPTS and scripts are two folders; what is dropped is dropped in any casing). Promises are
 * kept, so parallel workers that need the same folder wait for one walk. Cleared at the start and
 * the end of each operation; our own changes drop what they make stale (see forget()). */
interface Known {
  depth: number;
  folders: Map<string, Promise<FileSystemDirectoryHandle | null>>;
  listings: Map<string, Promise<Entry[]>>;
  /** Handles of files this operation wrote, used again to read them back (and to move a staged one),
   * so a written file is not looked up a second time. Outside staging a handle serves one read: the
   * final check opens every file by its name. */
  written: Map<string, FileSystemFileHandle>;
}
const inStaging = (path: string) => within(path, "GRUPDATE/staging");

export class BrowserCardStore implements CardStore {
  readonly label: string;
  constructor(private readonly root: FileSystemDirectoryHandle) { this.label = root.name; }

  private known: Known | null = null;
  /** For tests: the folder handles opened from the card (getDirectoryHandle), walks and listings. */
  readonly counts = { walks: 0, listings: 0 };

  /** Runs one operation with its own cache of folder handles and listings; nested calls share it. */
  async operation<T>(work: () => Promise<T>): Promise<T> {
    if (this.known) {
      this.known.depth++;
      try { return await work(); } finally { this.known.depth--; }
    }
    this.known = { depth: 1, folders: new Map(), listings: new Map(), written: new Map() };
    try { return await work(); } finally { this.known = null; }
  }

  /** Drops what is known about a path and everything below it, and the listing of the folder that
   * holds it: after our own removal of a folder, or when its handle turned out to be out of date. */
  private forget(path: string) {
    if (!this.known) return;
    if (!path) { this.known.folders.clear(); this.known.listings.clear(); this.known.written.clear(); return; }
    for (const map of [this.known.folders, this.known.listings, this.known.written]) {
      for (const cached of [...map.keys()]) if (within(cached, path)) map.delete(cached);
    }
    this.changed(path);
  }
  /** An entry was added at `path` or removed from it: the listing of the folder that holds it changed. */
  private changed(path: string) {
    if (!this.known) return;
    const folder = key(parent(path));
    for (const listed of [...this.known.listings.keys()]) if (key(listed) === folder) this.known.listings.delete(listed);
  }
  /** Our own removal of `name` from `folder`: the listing kept of that folder loses the name instead of
   * being read from the card again. The same folder listed in another casing is dropped as before. */
  private removed(folder: string, name: string) {
    if (!this.known) return;
    const listings = this.known.listings;
    for (const [listed, entries] of [...listings]) {
      if (listed === folder) {
        // A handle opened by name carries the asked-for casing, which may not be the card's.
        const left = entries.then((all) => {
          const exact = all.some((entry) => entry.name === name);
          return all.filter((entry) => exact ? entry.name !== name : key(entry.name) !== key(name));
        });
        left.catch(() => {});
        listings.set(listed, left);
      } else if (key(listed) === key(folder)) listings.delete(listed);
    }
  }
  /** Our own creation of `name` in `folder`: the listing kept of that folder gains the name instead of
   * being read from the card again after every file; a listing still being read may have it already. */
  private added(folder: string, name: string, kind: Kind) {
    if (!this.known) return;
    const listings = this.known.listings;
    for (const [listed, entries] of [...listings]) {
      if (listed === folder) {
        const more = entries.then((all) => all.some((entry) => entry.name === name) ? all : [...all, { name, kind }]);
        more.catch(() => {});
        listings.set(listed, more);
      } else if (key(listed) === key(folder)) listings.delete(listed);
    }
  }
  /** A retry after InvalidStateError walks from the card root again, as before the cache: everything
   * known below the root folders of the paths the refused call used is dropped, nothing else. */
  private fresh(...paths: string[]): () => void {
    return () => { for (const path of paths) this.forget(path.split("/")[0]); };
  }
  /** Runs `work` once more after a NotFoundError that a folder handle kept by this operation may
   * have caused (listing it, or creating in it): the folder is walked again from the card root. */
  private async again<T>(path: string, work: () => Promise<T>): Promise<T> {
    try { return await work(); }
    catch (error) {
      if (!this.known || !isMissing(error) || !this.known.folders.has(path)) throw error;
      debug("folder handle for " + path + " is out of date; walking it again from the card root");
      this.forget(path);
      return work();
    }
  }

  private async directory(path: string, create = false): Promise<FileSystemDirectoryHandle | null> {
    validPath(path, true);
    if (!path) return this.root;
    // Only creating answers NotFoundError here (a lookup answers "not there"): a folder on the way,
    // kept from earlier in this operation, that the card no longer knows. Our own removals drop
    // what they remove, so this is a card that changed under us; it is walked once more.
    if (!create || !this.known) return this.walk(path, create);
    try { return await this.walk(path, create); }
    catch (error) {
      if (!isMissing(error)) throw error;
      debug("folder handle for " + path + " is out of date; walking it again from the card root");
      this.forget("");
      return this.walk(path, create);
    }
  }

  private async walk(path: string, create: boolean): Promise<FileSystemDirectoryHandle | null> {
    this.counts.walks++;
    let current = this.root;
    let walked = "";
    for (const part of path.split("/")) {
      walked = walked ? walked + "/" + part : part;
      const cached = this.known?.folders.get(walked);
      if (cached) {
        const handle = await cached;
        if (handle) { current = handle; continue; }
      }
      const outer: FileSystemDirectoryHandle = current, here = walked;
      const next = (async () => {
        const found = await this.lookupIn(outer, parent(here), part, here, "directory");
        if (found && found.kind !== "directory") throw new Error("A file blocks a directory: " + path);
        if (found) return found as FileSystemDirectoryHandle;
        if (!create) return null;
        // getDirectoryHandle({ create }) on a folder that is gone answers NotFoundError: the
        // caller walks again from the card root.
        const made = await traced("create folder " + here, () => outer.getDirectoryHandle(part, { create: true }));
        this.added(parent(here), part, "directory");
        return made;
      })();
      if (this.known) {
        this.known.folders.set(walked, next);
        // A folder that is not there, or a failed walk, is not kept: it is looked up again.
        next.then((handle) => { if (!handle) this.known?.folders.delete(here); },
          () => { this.known?.folders.delete(here); });
      }
      const handle = await next;
      if (!handle) return null;
      current = handle;
    }
    return current;
  }

  /** A name in a folder: from the folder's listing when this operation has one, else opened as the
   * kind the caller expects first. */
  private async lookupIn(dir: FileSystemDirectoryHandle, folder: string, name: string, where: string, preferred: Kind): Promise<FileSystemHandle | null> {
    const listing = this.known?.listings.get(folder);
    if (listing) {
      const entry = entryIn(await listing, name);
      if (!entry) return null;
      return lookup(dir, entry.name, where, entry.kind);
    }
    if (!this.known) return lookup(dir, name, where, preferred);
    // Within an operation the casing check uses the folder's listing and keeps it, so the next
    // name that is not there in this folder is answered without opening anything.
    const exact = await lookup(dir, name, where, preferred, false);
    if (exact) return exact;
    const entry = entryIn(await this.listOnce(folder), name);
    debug("casing check for " + where + ": " + (entry ? "found as " + entry.name : "not there"));
    return entry ? lookup(dir, entry.name, where, entry.kind, false) : null;
  }

  private async handle(path: string, preferred: Kind = "file"): Promise<FileSystemHandle | null> {
    validPath(path);
    const written = this.known?.written.get(path);
    if (written) {
      if (!inStaging(path)) this.known!.written.delete(path);
      return written;
    }
    const dir = await this.directory(parent(path));
    return dir ? this.lookupIn(dir, parent(path), basename(path), path, preferred) : null;
  }

  /** `expected`: the kind the caller looks for, opened first. Within an operation a name at the card
   * root, or in a folder this operation listed, is answered from the listing without opening it,
   * unless `now`. */
  async kind(path: string, expected: Kind = "file", now = false): Promise<Kind | null> {
    if (path === "") return "directory";
    validPath(path);
    return settle("lookup", path, async () => {
      if (!now && this.known && (!parent(path) || this.known.listings.has(parent(path)))) {
        return entryIn(await this.listOnce(parent(path)), basename(path))?.kind ?? null;
      }
      return (await this.handle(path, expected))?.kind ?? null;
    }, undefined, this.fresh(path));
  }

  async list(path: string): Promise<Entry[]> {
    return settle("list", path || "card root", () => this.listOnce(path), undefined, this.fresh(path));
  }

  private async listOnce(path: string): Promise<Entry[]> {
    const cached = this.known?.listings.get(path);
    if (cached) return [...await cached];
    const listing = this.again(path, async () => {
      const dir = await this.directory(path);
      if (!dir) return [];
      return traced("list " + (path || "card root"), async () => {
        this.counts.listings++;
        const result: Entry[] = [];
        for await (const entry of dir.values()) result.push({ name: entry.name, kind: entry.kind });
        return result;
      });
    });
    if (this.known) {
      this.known.listings.set(path, listing);
      listing.catch(() => { this.known?.listings.delete(path); });
    }
    return [...await listing];
  }

  /** The handle, the File and its bytes all come from the one attempt: a File is never read twice. */
  async read(path: string): Promise<Uint8Array | null> {
    return settle("read", path, async () => {
      const own = !!this.known?.written.has(path);
      try { return await this.readOnce(path); }
      catch (error) {
        // The file we wrote is no longer where its handle points: ask the card by name.
        if (!own || !isMissing(error)) throw error;
        this.known?.written.delete(path); this.changed(path);
        return this.readOnce(path);
      }
    }, undefined, this.fresh(path));
  }

  private async readOnce(path: string): Promise<Uint8Array | null> {
    const handle = await this.handle(path);
    if (!handle) return null;
    if (handle.kind !== "file") throw new Error("Expected a file: " + path);
    return traced("read " + path, async () => {
      const file = await (handle as FileSystemFileHandle).getFile();
      if (file.size > 256 * 1024 * 1024) throw new Error("Unsupported file read: " + path);
      return new Uint8Array(await file.arrayBuffer());
    });
  }

  async size(path: string): Promise<number | null> {
    return settle("size of", path, async () => {
      const handle = await this.handle(path);
      if (!handle || handle.kind !== "file") return null;
      return traced("size of " + path, async () => (await (handle as FileSystemFileHandle).getFile()).size);
    }, undefined, this.fresh(path));
  }

  /** Each attempt writes the whole file from a fresh lookup and removes a file it created itself when it fails. */
  async write(path: string, bytes: Uint8Array): Promise<void> {
    validPath(path);
    return settle("write", path, () => this.again(parent(path), () => this.writeOnce(path, bytes)), undefined, this.fresh(path));
  }

  private async writeOnce(path: string, bytes: Uint8Array): Promise<void> {
    const dir = (await this.directory(parent(path), true))!;
    const existing = await this.lookupIn(dir, parent(path), basename(path), path, "file");
    if (existing && existing.kind !== "file") throw new Error("A directory blocks a file: " + path);
    const handle = (existing as FileSystemFileHandle | null) ??
      await traced("create file " + path, () => dir.getFileHandle(basename(path), { create: true }));
    if (!existing) this.added(parent(path), basename(path), "file");
    this.known?.written.delete(path);
    try {
      await traced("write " + path + " (" + bytes.length + " bytes)", async () => {
        const output = await handle.createWritable();
        try { await output.write(arrayBuffer(bytes)); await output.close(); }
        catch (error) { await output.abort().catch(() => {}); throw error; }
      });
    } catch (error) {
      // getFileHandle({ create }) made an empty file; a failed first write must not leave it behind.
      if (!existing) await traced("remove " + path + " after a failed write", () => dir.removeEntry(handle.name)).catch(() => {});
      if (!existing) this.changed(path);
      throw error;
    }
    this.known?.written.set(path, handle);
  }

  /** Chromium has move() on a file handle (FileSystemFileHandle.prototype); elsewhere the installer copies. */
  canMove(): boolean {
    return typeof FileSystemFileHandle !== "undefined" && typeof (FileSystemFileHandle.prototype as { move?: unknown }).move === "function";
  }

  /** Tried again only while the staged file is still where it was (or the card refuses that lookup the
   * same way, when the next attempt looks again): a move that took effect is never repeated. */
  async move(from: string, to: string): Promise<void> {
    validPath(from); validPath(to);
    const staged = async () => {
      try { return (await this.handle(from))?.kind === "file"; }
      catch (error) { return isInvalidState(error); }
    };
    return settle("move", from + " to " + to, () => this.moveOnce(from, to), staged, this.fresh(from, to));
  }

  private async moveOnce(from: string, to: string): Promise<void> {
    const source = await this.handle(from);
    if (!source || source.kind !== "file") throw new Error("Missing file to move: " + from);
    const dir = (await this.directory(parent(to), true))!;
    // What is at the destination is only named, not opened, where its folder is listed.
    const listing = this.known?.listings.get(parent(to));
    const existing = listing ? entryIn(await listing, basename(to)) : await this.lookupIn(dir, parent(to), basename(to), to, "file");
    if (existing && existing.kind !== "file") throw new Error("A directory blocks a file: " + to);
    // The name already on the card keeps its casing, as write() keeps it. A move renames the source's
    // own handle, so the name it leaves is taken before.
    const name = existing?.name ?? basename(to), left = source.name;
    const gone = new Set([key(from), key(to)]);
    for (const path of [...this.known?.written.keys() ?? []]) if (gone.has(key(path))) this.known!.written.delete(path);
    // Both folders list something else once the move is over; after a failed one it is not known
    // what they hold, so both are read again.
    try { await this.rename(source, dir, from, to, existing, name); }
    catch (error) { this.changed(from); this.changed(to); throw error; }
    this.removed(parent(from), left);
    this.added(parent(to), name, "file");
  }

  private async rename(source: FileSystemHandle, dir: FileSystemDirectoryHandle, from: string, to: string, existing: Pick<Entry, "name"> | null | undefined, name: string): Promise<void> {
    const move = () => (source as FileSystemHandle & { move(parent: FileSystemDirectoryHandle, name: string): Promise<void> }).move(dir, name);
    try { await traced("move " + from + " to " + to, move); }
    catch (error) {
      // A move can fail after the rename took effect. Then the file at the destination is the
      // only copy: it is never removed, and the installer verifies it where it is.
      this.changed(from); // the lookup must ask the card, not a listing from before the move
      if (!existing || !await this.handle(from)) throw error;
      // Where a move does not replace an existing file, the old file goes first; the staged copy
      // is still there if the move then fails, and the installer copies it instead.
      await traced("remove " + to + " before the move", () => dir.removeEntry(existing.name));
      await traced("move " + from + " to " + to, move);
    }
  }

  /** A retry walks the folder again from the card root: what an earlier attempt removed is not listed again. */
  async removeTree(path: string, removed: () => void): Promise<void> {
    if (key(path) !== "grupdate/staging" && key(path) !== "grupdate/native-writes") throw new Error("Refusing recursive removal outside updater staging.");
    try { return await settle("remove", path, () => this.removeTreeOnce(path, removed), undefined, this.fresh(path)); }
    finally { this.forget(path); }
  }

  private async removeTreeOnce(path: string, removed: () => void): Promise<void> {
    const outer = await this.directory(parent(path));
    const handle = outer && await lookup(outer, basename(path), path, "directory");
    if (!outer || !handle) return;
    if (handle.kind !== "directory") throw new Error("Expected a directory: " + path);
    // Each folder is emptied entry by entry through the handle already held, then removed on its
    // own (see remove() for why not { recursive: true }); no path is looked up from the root again.
    const empty = async (dir: FileSystemDirectoryHandle, where: string): Promise<void> => {
      const entries: FileSystemHandle[] = [];
      for await (const entry of dir.values()) entries.push(entry);
      for (const entry of entries) {
        const inner = where + "/" + entry.name;
        if (entry.kind === "directory") await empty(entry as FileSystemDirectoryHandle, inner);
        await traced("remove " + inner, () => dir.removeEntry(entry.name));
        if (entry.kind === "file") removed();
      }
    };
    await empty(handle as FileSystemDirectoryHandle, path);
    await traced("remove " + path, () => outer.removeEntry(handle.name));
  }

  /** A retry looks the entry up again: one an earlier attempt removed is simply not there. */
  /** `expected`: what the caller removes, a file (the default) or a folder; it is opened as that first. */
  async remove(path: string, recursive = false, expected: Kind = recursive ? "directory" : "file"): Promise<void> {
    validPath(path);
    try { await settle("remove", path, () => this.removeOnce(path, recursive, expected), undefined, this.fresh(path)); }
    catch (error) { this.forget(path); throw error; }
  }

  private async removeOnce(path: string, recursive: boolean, expected: Kind): Promise<void> {
    const dir = await this.directory(parent(path));
    // In a listed folder the name and the kind are known: nothing is opened to remove it.
    const listing = this.known?.listings.get(parent(path));
    const handle = dir && (listing ? entryIn(await listing, basename(path)) : await this.lookupIn(dir, parent(path), basename(path), path, expected));
    if (!dir || !handle) return;
    // A folder is emptied entry by entry and then removed on its own: on Android, Chrome's
    // removeEntry with { recursive: true } through the system's storage access was seen not to
    // return for a folder whose files were already gone.
    if (recursive && handle.kind === "directory") {
      for (const entry of await this.listOnce(path)) await this.removeOnce(path + "/" + entry.name, true, entry.kind);
    }
    await traced("remove " + path, () => dir.removeEntry(handle.name));
    // What was known below a removed folder goes with it; the folder that held it only loses the name.
    if (this.known) for (const map of [this.known.folders, this.known.listings, this.known.written]) {
      for (const cached of [...map.keys()]) if (within(cached, path)) map.delete(cached);
    }
    this.removed(parent(path), handle.name);
  }
}
