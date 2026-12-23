import type { Catalog, Channel, PackageId, Release } from "./model.js";
import { channelForTag, matchAsset, readResponse, validateCatalog } from "./catalog.js";
import { isHash, sha256 } from "./hash.js";
import { policies, policyFor } from "./policies.js";
import { MAX_ARCHIVE_BYTES } from "./zip.js";
import { cleanNotes } from "./release-notes.js";
import type { ReleaseNote } from "./model.js";

export interface OfficialAsset extends Omit<Release, "sha256"> {
  digest: string | null;
  url: string;
  /** The release's notes (its GitHub body) as plain text, from the same listing. */
  notes: string;
}

interface DiscoveryOptions {
  locale?: string;
  token?: string;
  requireDigest?: boolean;
  fetcher?: typeof fetch;
}
// Every release with a verified digest stays selectable, so a pilot can go back to an older
// one; release candidates and snapshots keep only the newest.
const retention = { release: Number.POSITIVE_INFINITY, candidate: 1, snapshot: 1 };
const RELEASE_PAGES = 3; // 100 releases a page

function officialAddress(id: PackageId, tag: string, asset: string, value: unknown): string {
  if (typeof value !== "string") throw new Error("Missing GitHub download URL.");
  const url = new URL(value);
  const expected = "/" + policyFor(id).repository + "/releases/download/" + tag + "/" + asset;
  if (url.protocol !== "https:" || url.host !== "github.com" || url.username || url.password ||
      url.search || url.hash || decodeURIComponent(url.pathname) !== expected) {
    throw new Error("Unexpected release asset source: " + asset);
  }
  return url.href;
}

function assetDigest(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string" || !value.startsWith("sha256:") || !isHash(value.slice(7))) {
    throw new Error("Unsupported GitHub release asset digest.");
  }
  return value.slice(7);
}

export async function discoverOfficialAssets(options: DiscoveryOptions = {}): Promise<OfficialAsset[]> {
  const request = options.fetcher ?? globalThis.fetch;
  const headers = { Accept: "application/vnd.github+json", "User-Agent": "Gripora-Updater",
    ...(options.token ? { Authorization: "Bearer " + options.token } : {}) };
  const assets: OfficialAsset[] = [];
  for (const policy of Object.values(policies)) {
    const found: any[] = [];
    for (let page = 1; page <= RELEASE_PAGES; page++) {
      const response = await request("https://api.github.com/repos/" + policy.repository + "/releases?per_page=100&page=" + page, {
        headers, redirect: "error", signal: AbortSignal.timeout(15_000)
      });
      if (!response.ok) throw new Error(policy.repository + " release listing: HTTP " + response.status);
      const listed = await response.json();
      if (!Array.isArray(listed)) throw new Error("Unexpected release API response.");
      found.push(...listed);
      if (listed.length < 100) break;
    }
    const used: Record<Exclude<Channel, "local">, number> = { release: 0, candidate: 0, snapshot: 0 };
    const seen = new Set<string>();
    const previousCount = assets.length;
    for (const entry of found.filter((item) => item && !item.draft).sort((a, b) => Date.parse(b.published_at) - Date.parse(a.published_at))) {
      const tag = entry.tag_name;
      if (typeof tag !== "string") continue;
      const channel = channelForTag(tag);
      if (!channel || used[channel] >= retention[channel] || seen.has(tag)) continue;
      if (!Array.isArray(entry.assets)) continue;
      const selected: OfficialAsset[] = [];
      for (const asset of entry.assets) {
        if (!asset || typeof asset.name !== "string") continue;
        const match = matchAsset(policy.id, tag, asset.name);
        if (!match || (options.locale && match.language !== options.locale && match.language !== "all")) continue;
        const digest = assetDigest(asset.digest);
        if (options.requireDigest && !digest) continue;
        if (!Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > MAX_ARCHIVE_BYTES ||
            !Number.isSafeInteger(asset.id) || asset.id <= 0) throw new Error("Invalid release asset metadata: " + asset.name);
        const published = entry.published_at || entry.created_at;
        if (typeof published !== "string" || !Number.isFinite(Date.parse(published))) throw new Error("Invalid release publication date.");
        selected.push({ packageId: policy.id, tag, version: match.version, language: match.language, channel,
          asset: asset.name, file: "packages/" + policy.id + "/" + asset.name, size: asset.size,
          githubAssetId: asset.id, published, digest, url: officialAddress(policy.id, tag, asset.name, asset.browser_download_url),
          notes: cleanNotes(entry.body) });
      }
      if (!selected.length) continue;
      seen.add(tag);
      used[channel]++;
      assets.push(...selected);
    }
    // A repository that has published nothing yet offers nothing; one whose releases all fail to match
    // (a renamed asset, a missing digest) is an error.
    if (assets.length === previousCount && found.some((item) => item && !item.draft)) {
      throw new Error("No matching official release packages with the required metadata for " + policy.id);
    }
  }
  return assets;
}

export function asRelease(asset: OfficialAsset, digest: string): Release {
  const { url: _url, digest: _digest, notes: _notes, ...metadata } = asset;
  return { ...metadata, sha256: digest };
}

/** One notes entry per package and tag of the given assets (only those `releases` keeps, if given). */
export function catalogueNotes(assets: readonly OfficialAsset[], releases?: readonly Release[]): ReleaseNote[] {
  const kept = releases && new Set(releases.map((release) => release.packageId + " " + release.tag));
  const notes = new Map<string, ReleaseNote>();
  for (const asset of assets) {
    const key = asset.packageId + " " + asset.tag;
    if ((!kept || kept.has(key)) && !notes.has(key)) notes.set(key, { packageId: asset.packageId, tag: asset.tag, body: asset.notes });
  }
  return [...notes.values()];
}

export function remoteCatalogue(assets: readonly OfficialAsset[]): Catalog {
  return validateCatalog({ format: 1, generatedAt: new Date().toISOString(), packages: Object.values(policies),
    releases: assets.map((asset) => {
      if (!asset.digest) throw new Error("Direct download requires an official SHA-256 digest.");
      return asRelease(asset, asset.digest);
    }), notes: catalogueNotes(assets) });
}

export async function downloadOfficialAsset(asset: OfficialAsset, request: typeof fetch = globalThis.fetch): Promise<{ bytes: Uint8Array; release: Release }> {
  const address = officialAddress(asset.packageId, asset.tag, asset.asset, asset.url);
  // Public assets redirect to GitHub's release CDN. Never send an API token or cookies.
  const response = await request(address, { credentials: "omit", signal: AbortSignal.timeout(120_000) });
  const bytes = await readResponse(response, asset.size);
  const digest = await sha256(bytes);
  if (bytes.length !== asset.size || (asset.digest && digest !== asset.digest)) throw new Error("GitHub asset verification failed: " + asset.asset);
  return { bytes, release: asRelease(asset, digest) };
}
