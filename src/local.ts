import type { PackageId, RadioSystem, Release } from "./model.js";
import { UNKNOWN_VERSION, validateRelease } from "./catalog.js";
import { decoder, isHash, sha256, normaliseHash } from "./hash.js";
import { key } from "./paths.js";
import { detectPackages, findEthosRoot, policies } from "./policies.js";
import { ethosVersion, scriptsVersion } from "./recognise.js";
import { MAX_ARCHIVE_BYTES, readZip } from "./zip.js";
import { debug, traced } from "./trace.js";

/** How a local ZIP was checked: it is a published release, it matches the SHA-256 the pilot
 * entered, or neither (installed only after an explicit confirmation). */
export type LocalCheck = "official" | "checksum" | "unverified";
export interface LocalZip { release: Release; check: LocalCheck }
export type LocalZipProblem = "error.zipSize" | "error.hashFormat" | "error.hashMismatch" | "error.localUnreadable" |
  "error.localUnknown" | "error.localAmbiguous" | "error.localOtherTab";
/** A refusal named by its message key and the values it names, so each front end words it in the
 * pilot's language. */
export class LocalZipError extends Error {
  constructor(readonly key: LocalZipProblem, readonly values: Record<string, string> = {}) { super(key); }
}

const names = (ids: readonly PackageId[]) => ids.map((id) => policies[id].name).join(", ");
const MAX_SHOWN = 6;
/** What the top level of a ZIP holds, for the refusal of a ZIP that is no known package. */
function topLevel(paths: readonly string[]): string {
  const found = [...new Set(paths.map((path) => path.split("/")[0]).filter(Boolean))].sort();
  const shown = found.slice(0, MAX_SHOWN).map((name) => name.length > 40 ? name.slice(0, 40) + "..." : name);
  return found.length > MAX_SHOWN ? shown.join(", ") + ", ..." : shown.join(", ");
}

/**
 * Which package a local ZIP is: the package of the published release it is (any package in the
 * catalogue), else the one package its layout matches (src/policies.ts detectPackages). None or
 * more than one is refused. The same rule as the desktop app (standalone/development.py).
 */
function detect(paths: readonly string[], official: Release | undefined): PackageId {
  if (official) {
    debug("Local ZIP: package " + official.packageId + " (published release)");
    return official.packageId;
  }
  const candidates = detectPackages(paths);
  debug("Local ZIP: layout candidates: " + (candidates.join(", ") || "none"));
  if (candidates.length === 0) {
    throw new LocalZipError("error.localUnknown", { packages: names(Object.keys(policies) as PackageId[]), found: topLevel(paths) || "-" });
  }
  if (candidates.length > 1) throw new LocalZipError("error.localAmbiguous", { packages: names(candidates) });
  debug("Local ZIP: package " + candidates[0] + " (layout)");
  return candidates[0];
}

const RECORDED = /^[0-9][0-9A-Za-z.-]{0,80}$/;
const MAX_VERSION_FILE = 1024 * 1024;

/** The version a package ZIP names in its own files, read as on a card (src/recognise.ts);
 * null when it names none or the file cannot be read. Only that one file is unpacked. */
export async function packageVersion(id: PackageId, bytes: Uint8Array): Promise<string | null> {
  try {
    const entries = new Map(readZip(bytes).map((entry) => [key(entry.name), entry]));
    const text = async (path: string) => {
      const entry = entries.get(key(path));
      return entry && entry.size <= MAX_VERSION_FILE ? decoder.decode(await entry.data()) : null;
    };
    let found: string | null;
    if (id === "lua-scripts") {
      found = scriptsVersion(await text("SCRIPTS/GR/gr.lua"));
    } else {
      const root = findEthosRoot(new Set(entries.keys()));
      found = root === null ? null : ethosVersion(await text(root + "main.lua")).version;
    }
    return found !== null && RECORDED.test(found) ? found : null;
  } catch {
    return null;
  }
}

/**
 * Check a local ZIP before anything is written, on the tab of `system`. A SHA-256 that was entered
 * must match exactly. The package is detected (see detect): a ZIP that is a published release of
 * any package (same SHA-256 and size) is that release, with the catalogue's version and language;
 * any other ZIP is the one package its layout matches. A package of the other system is refused
 * with the tab it belongs to. A ZIP that is no published release is recorded with the version
 * from its own files ("unknown" if they name none) and language "all": the whole package is
 * installed as it is, nothing is chosen by language. Without an entered SHA-256 it is marked
 * unverified.
 */
export async function examineLocalZip(system: RadioSystem, name: string, bytes: Uint8Array, expected: string,
  releases: readonly Release[]): Promise<LocalZip> {
  if (bytes.length > MAX_ARCHIVE_BYTES) throw new LocalZipError("error.zipSize");
  const wanted = normaliseHash(expected);
  if (wanted && !isHash(wanted)) throw new LocalZipError("error.hashFormat");
  const digest = await sha256(bytes);
  debug("Local ZIP " + name + ": " + bytes.length + " bytes, SHA-256 " + digest);
  if (wanted && digest !== wanted) throw new LocalZipError("error.hashMismatch");
  debug(wanted ? "Local ZIP: the entered SHA-256 matches" : "Local ZIP: no SHA-256 entered");
  const official = releases.find((release) => release.sha256 === digest && release.size === bytes.length);
  debug(official ? "Local ZIP: published release " + official.tag + " (" + official.asset + ") of " + official.packageId :
    "Local ZIP: no published release matches");
  let paths: string[];
  try { paths = readZip(bytes).map((entry) => entry.name); }
  catch (error) {
    debug("Local ZIP: not readable as a ZIP: " + (error instanceof Error ? error.message : String(error)));
    throw new LocalZipError("error.localUnreadable");
  }
  const id = detect(paths, official);
  const policy = policies[id];
  if (policy.system !== system) {
    debug("Local ZIP: " + id + " belongs to the " + policy.system + " tab, not " + system);
    throw new LocalZipError("error.localOtherTab", { name: policy.name, system: policy.system });
  }
  if (official) return { release: official, check: "official" };
  const found = await traced("reading the version from the package", () => packageVersion(id, bytes));
  debug("Local ZIP: version from the package: " + (found ?? "none"));
  const release = validateRelease({ packageId: id, tag: "local", version: found ?? UNKNOWN_VERSION,
    language: "all", channel: "local", asset: name, file: "", size: bytes.length, sha256: digest, ...(wanted ? {} : { unverified: true }) });
  return { release, check: wanted ? "checksum" : "unverified" };
}
