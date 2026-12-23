import type { CardInfo, Catalog, ProgressListener, Release, Transaction } from "./model.js";
import { type DownloadOptions, downloadRelease, keptArchive, validateCatalog } from "./catalog.js";
import { BrowserCardStore } from "./browser-store.js";
import { arrayBuffer } from "./hash.js";
import { recognise } from "./recognise.js";
import { Cancelled } from "./store.js";
import { note, traced } from "./trace.js";
import { ZipCache } from "./zip-cache.js";
import { cancelInstallation, installPackage, pendingTransaction, resumeInstallation } from "./transaction.js";

export type CatalogueSource = "github" | "hosted" | "bundled" | "bundled-metadata";
export interface LoadedCatalogue { catalogue: Catalog; source: CatalogueSource }
export interface CardSession { label: string; card: CardInfo; pending: Transaction | null }
export interface DesktopUpdater {
  select(): Promise<CardSession | null>;
  inspect(): Promise<CardSession>;
  loadCatalog(): Promise<LoadedCatalogue>;
  download(release: Release): Promise<{ bytes: ArrayBuffer; verifiedBy: "github" | "catalogue" }>;
  install(release: Release, bytes: ArrayBuffer): Promise<void>;
  resume(bytes?: ArrayBuffer): Promise<void>;
  cancel(): Promise<void>;
  onProgress(listener: ProgressListener): () => void;
}
declare global { interface Window { desktopUpdater?: DesktopUpdater } }

export class UpdaterService {
  private store: BrowserCardStore | null = null;
  private native = window.desktopUpdater;
  private readonly zips = new ZipCache();
  readonly supported = !!this.native || typeof window.showDirectoryPicker === "function";
  readonly desktop = !!this.native;

  async select(signal?: AbortSignal): Promise<CardSession | null> {
    if (this.native) return this.native.select();
    note("Opening the folder picker");
    const root = await window.showDirectoryPicker({ mode: "readwrite", id: "gripora-card" });
    const permission = await root.queryPermission?.({ mode: "readwrite" }).catch((error: unknown) => String(error));
    note("Folder chosen: " + root.name + " | write permission: " + (permission ?? "not reported"));
    const candidate = new BrowserCardStore(root);
    const session = await this.read(candidate, signal);
    this.store = candidate;
    return session;
  }

  /** Reads what is on the card and whether an installation was left unfinished, naming each step. */
  private async read(store: BrowserCardStore, signal?: AbortSignal): Promise<CardSession> {
    // Cancel may land in the last read of a step, which has no card call after it to stop before.
    const go = () => { if (signal?.aborted) throw new Cancelled("Checking the card", false); };
    // One operation: the folders listed and opened to recognise the card serve the check for an
    // unfinished installation too, and are dropped when it is over.
    return store.operation(async () => {
      const start = performance.now();
      const card = await traced("recognising the card", () => recognise(store, signal));
      go();
      note("Card read: " + card.system + (card.storage ? " (" + card.storage + ")" : "") + " in " + Math.round(performance.now() - start) + " ms");
      const pending = card.system === "unknown" ? null : await traced("checking for an unfinished installation", () => pendingTransaction(store));
      go();
      if (pending) note("Unfinished installation found: " + pending.phase);
      return { label: store.label, card, pending };
    });
  }

  async inspect(): Promise<CardSession> {
    if (this.native) return this.native.inspect();
    return this.read(this.requireStore());
  }

  async loadCatalog(base: URL): Promise<LoadedCatalogue> {
    if (this.native) {
      const { catalogue, source } = await this.native.loadCatalog();
      return { catalogue: validateCatalog(catalogue), source };
    }
    const response = await fetch(new URL("catalog.json", base), { cache: "no-store" });
    if (!response.ok) throw new Error("HTTP " + response.status);
    // The service worker marks the copy it answers with when the network is gone: ZIPs cannot be
    // downloaded then, so the page treats it as the offline catalogue.
    const offline = response.headers.get("x-updater-offline") === "1";
    return { catalogue: validateCatalog(await response.json()), source: offline ? "bundled-metadata" : "hosted" };
  }

  /** The kept ZIP of a release that the catalogue may no longer offer, checked by its SHA-256. */
  keptZip(release: Release) { return keptArchive(release, this.zips); }
  clearZips() { return this.zips.clear(); }

  async download(release: Release, base: URL, options: Pick<DownloadOptions, "retrying" | "resuming" | "kept"> = {}) {
    if (!this.native) return downloadRelease(release, base, { ...options, cache: this.zips });
    const result = await this.native.download(release);
    return { bytes: new Uint8Array(result.bytes), verifiedBy: result.verifiedBy };
  }

  private requireStore() {
    if (!this.store) throw new Error("Choose a radio card first.");
    return this.store;
  }

  private async locked(work: () => Promise<void>): Promise<void> {
    if (!navigator.locks) { await work(); return; }
    await navigator.locks.request("gripora-updater", { mode: "exclusive", ifAvailable: true }, async (lock) => {
      if (!lock) throw new Error("Another updater tab is busy. Close it before continuing.");
      await work();
    });
  }

  private async nativeProgress(listener: ProgressListener, task: () => Promise<void>) {
    const unsubscribe = this.native!.onProgress(listener);
    try { await task(); } finally { unsubscribe(); }
  }

  async install(release: Release, bytes: Uint8Array, listener: ProgressListener, signal?: AbortSignal): Promise<void> {
    if (this.native) return this.nativeProgress(listener, () => this.native!.install(release, arrayBuffer(bytes)));
    await this.locked(() => installPackage(this.requireStore(), release, bytes, listener, { signal }));
  }

  async resume(bytes: Uint8Array | undefined, listener: ProgressListener, recover?: () => Promise<Uint8Array | null>, signal?: AbortSignal): Promise<void> {
    if (this.native) return this.nativeProgress(listener, () => this.native!.resume(bytes && arrayBuffer(bytes)));
    await this.locked(() => resumeInstallation(this.requireStore(), bytes, listener, recover, { signal }));
  }

  async cancel(listener: ProgressListener = () => {}, signal?: AbortSignal): Promise<void> {
    if (this.native) return this.native.cancel();
    await this.locked(() => cancelInstallation(this.requireStore(), listener, { signal }));
  }
}
