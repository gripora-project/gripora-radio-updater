// The last downloaded ZIP of each package, kept by the browser so that a second installation or a
// Resume need not download it again. Its bytes are as trusted as those of a download: the caller
// checks size and SHA-256 every time, which also tells another version of the package apart: each
// package has one place, so two open pages replace each other's ZIP and never remove both. Nothing here may fail a download: no storage, no room and a
// removed cache only mean that the ZIP is fetched. The desktop app: standalone/zip_cache.py.
import { arrayBuffer } from "./hash.js";
import type { Release } from "./model.js";
import { debug } from "./trace.js";

// Not the service worker's prefix ("gripora-updater@..."), whose old caches each new build removes.
const NAME = "gripora-updater-zips";
const address = (release: Release) => "https://zips.invalid/" + release.packageId;

export class ZipCache {
  constructor(private readonly storage: CacheStorage | undefined = globalThis.caches) {}

  async get(release: Release): Promise<Uint8Array | null> {
    try {
      const hit = await (await this.storage?.open(NAME))?.match(address(release));
      return hit ? new Uint8Array(await hit.arrayBuffer()) : null;
    } catch (error) { debug("Kept ZIP not readable: " + String(error)); return null; }
  }

  /** Keeps a verified ZIP in the place of the package's previous one. */
  async put(release: Release, bytes: Uint8Array): Promise<void> {
    try {
      const cache = await this.storage?.open(NAME);
      if (!cache) return;
      await cache.put(address(release), new Response(arrayBuffer(bytes)));
      debug("Kept for the next time: " + release.asset);
    } catch (error) { debug("ZIP not kept: " + String(error)); }
  }

  async clear(): Promise<void> { await this.storage?.delete(NAME); }
}
