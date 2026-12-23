import type { Catalog, Channel, PackageId, Release } from "./model.js";
import { isHash, sha256 } from "./hash.js";
import { policies, policyFor } from "./policies.js";
import { validPath } from "./paths.js";
import { MAX_ARCHIVE_BYTES } from "./zip.js";
import { validateNotes } from "./release-notes.js";
import { debug, traced } from "./trace.js";
import type { ZipCache } from "./zip-cache.js";

const channels: readonly Channel[] = ["release", "candidate", "snapshot", "local"];
/** The version recorded for a local ZIP whose own files name none. */
export const UNKNOWN_VERSION = "unknown";
export const tagPattern = /^(release|snapshot)\/([0-9][0-9A-Za-z.-]{0,80})$/;

export function channelForTag(tag: string): Exclude<Channel, "local"> | null {
  const match = tagPattern.exec(tag);
  if (!match) return null;
  if (match[1] === "snapshot") return "snapshot";
  return /(?:^|[-.])RC\d+/i.test(match[2]) ? "candidate" : "release";
}

// The name is derived from the exact published tag; unrelated updater ZIPs,
// sound packs and source archives cannot enter the catalogue.
export function matchAsset(id: PackageId, tag: string, asset: string): { version: string; language: string } | null {
  const version = tagPattern.exec(tag)?.[2];
  if (!version) return null;
  if (id === "lua-scripts") {
    const expected = "gripora-lua-edgetx-" + (tag.startsWith("snapshot/") ? "snapshot-" : "") + version + ".zip";
    return asset === expected ? { version, language: "all" } : null;
  }
  const prefix = "gripora-lua-ethos-suite-" + version + "-";
  if (!asset.startsWith(prefix) || !asset.endsWith(".zip")) return null;
  const language = asset.slice(prefix.length, -4);
  return /^[a-z]{2}(?:-[a-z]{2})?$/.test(language) ? { version, language } : null;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an object.");
  return value as Record<string, unknown>;
}
export function validateRelease(value: unknown): Release {
  const row = record(value);
  const policy = policyFor(row.packageId);
  // A local ZIP whose own files name no version is recorded as "unknown".
  if (typeof row.tag !== "string" || typeof row.version !== "string" ||
      !(/^[0-9][0-9A-Za-z.-]{0,80}$/.test(row.version) || (row.version === UNKNOWN_VERSION && row.channel === "local")) ||
      typeof row.language !== "string" || !/^(?:all|[a-z]{2}(?:-[a-z]{2})?)$/.test(row.language) ||
      !channels.includes(row.channel as Channel) || typeof row.asset !== "string" || typeof row.file !== "string" ||
      !Number.isSafeInteger(row.size) || Number(row.size) <= 0 || Number(row.size) > MAX_ARCHIVE_BYTES ||
      !isHash(row.sha256)) throw new Error("Invalid release metadata.");
  if (row.asset.includes("/") || !row.asset.toLowerCase().endsWith(".zip")) throw new Error("Invalid release asset name.");
  validPath(row.asset);
  if (row.channel !== "local") {
    const identity = matchAsset(policy.id, row.tag, row.asset);
    if (!identity || identity.version !== row.version || identity.language !== row.language || channelForTag(row.tag) !== row.channel ||
        row.file !== "packages/" + policy.id + "/" + row.asset) throw new Error("Invalid catalogue asset mapping.");
    validPath(row.file);
  } else if (row.file !== "" || row.tag !== "local") {
    throw new Error("Invalid local ZIP metadata.");
  }
  if (row.unverified !== undefined && (row.unverified !== true || row.channel !== "local")) throw new Error("Invalid local ZIP metadata.");
  if (row.githubAssetId !== undefined && (!Number.isSafeInteger(row.githubAssetId) || Number(row.githubAssetId) <= 0)) throw new Error("Invalid GitHub asset ID.");
  if (row.published !== undefined && (typeof row.published !== "string" || !Number.isFinite(Date.parse(row.published)))) throw new Error("Invalid publish date.");
  return row as unknown as Release;
}

export function validateCatalog(value: unknown): Catalog {
  const source = record(value);
  if (source.format !== 1 || typeof source.generatedAt !== "string" || !Number.isFinite(Date.parse(source.generatedAt)) ||
      !Array.isArray(source.releases) || source.releases.length > 3000) throw new Error("Invalid catalogue.");
  if (!Array.isArray(source.packages) || source.packages.length !== Object.keys(policies).length) throw new Error("Missing package policies in the catalogue.");
  const policyIds = new Set<PackageId>();
  for (const rawPolicy of source.packages) {
    const row = record(rawPolicy);
    const expected = policyFor(row.id);
    if (policyIds.has(expected.id) || row.name !== expected.name || row.system !== expected.system || row.repository !== expected.repository) {
      throw new Error("Catalogue package policy differs from the reviewed policy.");
    }
    for (const field of ["replaceTrees", "mergeTrees", "entryFiles", "protectedPaths", "requiredFiles"] as const) {
      if (!Array.isArray(row[field]) || JSON.stringify(row[field]) !== JSON.stringify(expected[field])) {
        throw new Error("Catalogue package ownership differs from the reviewed policy.");
      }
    }
    policyIds.add(expected.id);
  }
  const releases = source.releases.map(validateRelease);
  const unique = new Set<string>();
  for (const release of releases) {
    if (release.channel === "local" || unique.has(release.file)) throw new Error("Duplicate or local release in catalogue.");
    unique.add(release.file);
  }
  return { format: 1, generatedAt: source.generatedAt, packages: Object.values(policies), releases, notes: validateNotes(source.notes) };
}

export async function assertArchive(release: Release, bytes: Uint8Array): Promise<void> {
  if (bytes.byteLength !== release.size || await sha256(bytes) !== release.sha256) throw new Error("Archive size or SHA-256 does not match the selected release.");
}

/** `received` is called for every piece that arrives, so the caller can tell a stalled download. */
export async function readResponse(response: Response, maxBytes: number, received: () => void = () => {}): Promise<Uint8Array> {
  if (!response.ok || !response.body) throw new Error("Download failed: HTTP " + response.status);
  const length = response.headers.get("content-length");
  if (length && Number(length) > maxBytes) throw new Error("Download exceeds its allowed size.");
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      received();
      size += item.value.length;
      if (size > maxBytes) throw new Error("Download exceeds its allowed size.");
      parts.push(item.value);
    }
  } finally { await reader.cancel(); reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const part of parts) { bytes.set(part, at); at += part.length; }
  return bytes;
}

export async function checkGithubDigest(release: Release): Promise<"github" | "catalogue"> {
  if (!release.githubAssetId) return "catalogue";
  const url = "https://api.github.com/repos/" + policyFor(release.packageId).repository + "/releases/assets/" + release.githubAssetId;
  let metadata: Record<string, unknown>;
  try {
    const response = await fetch(url, { headers: { Accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(8000) });
    if (!response.ok) return "catalogue";
    metadata = await response.json();
  } catch { return "catalogue"; }
  if (metadata.name !== release.asset || metadata.size !== release.size) throw new Error("GitHub release asset differs from the catalogue.");
  if (metadata.digest === null || metadata.digest === undefined) return "catalogue";
  if (metadata.digest !== "sha256:" + release.sha256) throw new Error("GitHub SHA-256 differs from the catalogue.");
  return "github";
}

/** Pauses before the second and the third try of a download, in milliseconds. */
const retryPauses = [1_000, 3_000];
/** A download that delivers nothing for this long counts as a lost connection. */
const stalledAfterMs = 60_000;

export interface DownloadOptions {
  /** The kept ZIPs; without it every download goes to the network. */
  cache?: ZipCache;
  /** Called before a lost download is tried again; an error it throws ends the download. */
  retrying?: (error: unknown, attempt: number, tries: number) => void;
  /** Called after the pause, right before the next try; an error it throws ends the download. */
  resuming?: () => void;
  /** Called when a kept ZIP is used instead of a download. */
  kept?: () => void;
  /** For tests: the pauses between the tries. */
  pauses?: readonly number[];
}

/** One download; again after a lost connection only. The browser reports that as a TypeError, the
 * stall as an abort (both a DOMException or TypeError); an HTTP answer, a wrong size and a wrong
 * SHA-256 are errors of their own and end it at once. */
async function fetchArchive(url: URL, release: Release, { retrying, resuming, pauses = retryPauses }: DownloadOptions): Promise<Uint8Array> {
  for (let attempt = 1; ; attempt++) {
    const stalled = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const alive = () => { clearTimeout(timer); timer = setTimeout(() => stalled.abort(new DOMException("No data for " + stalledAfterMs / 1000 + " s", "TimeoutError")), stalledAfterMs); };
    alive();
    try { return await readResponse(await fetch(url, { signal: stalled.signal }), release.size, alive); }
    catch (error) {
      if (!(error instanceof TypeError || error instanceof DOMException) || attempt > pauses.length) throw error;
      retrying?.(error, attempt + 1, pauses.length + 1);
      await new Promise((resolve) => setTimeout(resolve, pauses[attempt - 1]));
      resuming?.();
    } finally { clearTimeout(timer); }
  }
}

/** The kept ZIP of a release, only if its size and SHA-256 match the release again. */
export async function keptArchive(release: Release, cache: ZipCache): Promise<Uint8Array | null> {
  const bytes = await cache.get(release);
  if (!bytes) return null;
  try { await assertArchive(release, bytes); return bytes; }
  catch { debug("The kept ZIP is not " + release.asset + " (another version, or damaged): not used"); return null; }
}

export async function downloadRelease(release: Release, base: URL, options: DownloadOptions = {}): Promise<{ bytes: Uint8Array; verifiedBy: "github" | "catalogue" }> {
  validateRelease(release);
  if (release.channel === "local") throw new Error("Choose a local ZIP.");
  const url = new URL(release.file, base);
  if (url.origin !== base.origin || !url.href.startsWith(base.href)) throw new Error("Package must be hosted with the catalogue.");
  let bytes = options.cache ? await keptArchive(release, options.cache) : null;
  const kept = !!bytes;
  if (kept) options.kept?.();
  bytes ??= await traced("download " + release.asset, () => fetchArchive(url, release, options));
  await assertArchive(release, bytes);
  debug((kept ? "Kept " : "Download ") + release.asset + ": " + bytes.length + " bytes; size and SHA-256 match the catalogue");
  const verifiedBy = await traced("GitHub digest of " + release.asset, () => checkGithubDigest(release));
  debug("GitHub digest: " + (verifiedBy === "github" ? "matches" : "not published or not reachable"));
  if (!kept) await options.cache?.put(release, bytes);
  return { bytes, verifiedBy };
}
