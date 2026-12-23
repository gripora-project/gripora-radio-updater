import type { CardInfo, CardStore, Entry, InstalledPackage } from "./model.js";
import { entryIn, key } from "./paths.js";
import { Cancelled, inOperation, readText } from "./store.js";
import { note } from "./trace.js";

const edgetxFolders = ["IMAGES", "LOGS", "MODELS", "RADIO", "SCREENSHOTS", "SOUNDS", "TEMPLATES", "THEMES", "WIDGETS"];
const pick = (text: string | null, pattern: RegExp): string | null => text?.match(pattern)?.[1] ?? null;
function version(text: string | null, patterns: RegExp[]): string | null {
  const parts = patterns.map((pattern) => pick(text, pattern));
  return parts.every((part) => part !== null) ? parts.join(".") : null;
}

// The version a package names in its own files, read the same way from a card and from a ZIP.
/** Gripora Suite for Ethos: scripts/grsuite/main.lua (major, minor, revision and an optional suffix).
 * The published releases write the whole version into the suffix (suffix = "2.3.1-20260908"
 * beside revision = 0); a suffix that is a version of its own is the version. 2.1 and the first
 * candidates of 2.2.0 name it as config.Version instead. */
export function ethosVersion(mainLua: string | null): { version: string | null; suffix: string | null } {
  const plain = version(mainLua, [/\bmajor\s*=\s*(\d+)/, /\bminor\s*=\s*(\d+)/, /\brevision\s*=\s*(\d+)/]);
  const suffix = pick(mainLua, /\bsuffix\s*=\s*"([^"]*)"/);
  if (plain && suffix && /^\d+\.\d+/.test(suffix)) return { version: suffix, suffix };
  return { version: plain ? plain + (suffix ? (suffix.startsWith("-") ? suffix : "-" + suffix) : "") : pick(mainLua, /config\.Version\s*=\s*"([^"]+)"/), suffix };
}
/** Gripora Lua Scripts: SCRIPTS/GR/gr.lua (luaVersion). Packages carry the "2.3.0" they
 * inherited from Rotorflight, which names no Gripora version: it counts as none. */
export const scriptsVersion = (grLua: string | null) => {
  const found = pick(grLua, /luaVersion\s*=\s*"([^"]+)"/);
  return found === "2.3.0" ? null : found;
};
/** Stands for the text of a version file that is there and cannot be read; no pattern finds a version in it. */
const UNREADABLE = "\0";
/** What a recognition knows from the folders it listed: the card root always, then SCRIPTS and
 * SCRIPTS/TOOLS (or scripts on Ethos), each a handful of entries. A name in a listed folder is
 * answered from the listing; anything else is looked up on the card, as the kind expected, and
 * only when the answer is not already known. Through Android's storage access a lookup of a folder
 * as a file took up to 100 s, a listing of the card root 14 ms. */
class CardView {
  private readonly listed = new Map<string, Entry[]>();
  constructor(private readonly store: CardStore, private readonly signal?: AbortSignal) {}
  /** Stopped by the pilot: before the next card call, never during one. */
  private go() { if (this.signal?.aborted) throw new Cancelled("Checking the card", false); }

  /** What the listings say a path is; undefined when no listing covers it. */
  known(path: string): Entry["kind"] | null | undefined {
    const parts = path.split("/");
    for (let i = 0; i < parts.length; i++) {
      const listing = this.listed.get(key(parts.slice(0, i).join("/")));
      if (!listing) return undefined;
      const entry = entryIn(listing, parts[i]);
      if (!entry) return null;
      if (i === parts.length - 1) return entry.kind;
      if (entry.kind !== "directory") return null;
    }
    return undefined;
  }
  /** Lists a folder once and keeps it; a folder that is not there lists nothing. */
  async list(path: string): Promise<Entry[]> {
    const kept = this.listed.get(key(path));
    if (kept) return kept;
    // A folder a listing says is not there lists nothing; one no listing covers is listed directly.
    const known = path ? this.known(path) : "directory";
    if (known === null || known === "file") return [];
    this.go();
    const entries = await this.store.list(path);
    this.listed.set(key(path), entries);
    return entries;
  }
  async kind(path: string, expected: Entry["kind"]): Promise<Entry["kind"] | null> {
    const known = this.known(path);
    if (known !== undefined) return known;
    this.go();
    return this.store.kind(path, expected);
  }
  async has(path: string, kind: Entry["kind"]): Promise<boolean> {
    return await this.kind(path, kind) === kind;
  }
  /** A file's text; not read when a listing already says it is not there. */
  async text(path: string): Promise<string | null> {
    if (this.known(path) === null) return null;
    this.go();
    return readText(this.store, path);
  }
  /** A read that only describes a package. If it fails and the card still has the name, it is this file or
   * folder alone: the recognition goes on, and with it the search for an unfinished installation. If the
   * name is not found any more or the lookup fails, the card may be gone, and the error stands. */
  private async describing<T>(path: string, expected: Entry["kind"], read: () => Promise<T>, notThere: T, unreadable: T): Promise<T> {
    try { return await read(); }
    catch (error) {
      if (error instanceof Cancelled) throw error;
      this.go();
      const kind = await this.store.kind(path, expected, true).catch(() => null);
      if (!kind) throw error;
      note(path + " could not be read, the recognition goes on without it: " + String(error));
      return kind === expected ? unreadable : notThere;
    }
  }
  /** A file's text; null when there is no such file, UNREADABLE when there is one that cannot be read. */
  evidence(path: string): Promise<string | null> {
    return this.describing<string | null>(path, "file", () => this.text(path), null, UNREADABLE);
  }
  /** The names in a folder; none when there is no such folder, null when there is one that cannot be listed. */
  names(path: string): Promise<Entry[] | null> {
    return this.describing<Entry[] | null>(path, "directory", () => this.list(path), [], null);
  }
}

export async function recognise(store: CardStore, signal?: AbortSignal): Promise<CardInfo> {
  return inOperation(store, () => recogniseCard(new CardView(store, signal)));
}

/** Which radio's card this is, from the card root's listing and RADIO/radio.yml alone, without the
 * packages: what an installation checks before it writes. */
export async function identify(store: CardStore, signal?: AbortSignal): Promise<CardInfo> {
  return inOperation(store, () => identifyCard(new CardView(store, signal)));
}

async function identifyCard(card: CardView): Promise<CardInfo> {
  // Every question about the card root is answered from this one listing.
  await card.list("");
  const radioYml = await card.text("RADIO/radio.yml");
  let hints = 0;
  for (const folder of edgetxFolders) if (await card.has(folder, "directory")) hints++;
  const scripts = await card.has("SCRIPTS", "directory");
  const markers = new Map<string, boolean>();
  for (const name of ["radio.bin", "radio.cpuid", "sdcard.cpuid", "flash.cpuid", "INFO_UF2.TXT"]) markers.set(name, await card.has(name, "file"));
  const marker = ["radio.bin", "radio.cpuid", "sdcard.cpuid", "flash.cpuid"].some((name) => markers.get(name));
  const ethos = marker && (scripts || (markers.get("radio.bin")! &&
    (await card.has("models", "directory") || await card.has("bitmaps", "directory"))));
  const result: CardInfo = {
    system: radioYml !== null ? "EdgeTX" : ethos ? "Ethos" : scripts && hints >= 3 ? "EdgeTX" : "unknown",
    board: pick(radioYml, /^board:[ \t]*["']?([\w-]+)/m),
    firmware: pick(radioYml, /^semver:[ \t]*["']?([0-9A-Za-z_.+-]+)/m),
    packages: [], leftovers: [],
    storage: markers.get("sdcard.cpuid") ? "sdcard" : markers.get("radio.cpuid") ? "radio" : markers.get("flash.cpuid") ? "flash" : null,
    firmwareDrive: radioYml === null && markers.get("INFO_UF2.TXT")!,
    scripts
  };
  return result;
}

async function recogniseCard(card: CardView): Promise<CardInfo> {
  const result = await identifyCard(card);
  if (result.system === "EdgeTX") {
    // SCRIPTS is listed once: it says whether the Lua Scripts are there at all.
    await card.list("SCRIPTS");
    if (await card.has("SCRIPTS/GR", "directory")) {
      const gr = await card.evidence("SCRIPTS/GR/gr.lua");
      // A gr.lua is the package's; a SCRIPTS/GR without one is named as left over.
      if (gr !== null) result.packages.push({ id: "lua-scripts", version: scriptsVersion(gr), language: "all", build: null });
      else result.leftovers.push("SCRIPTS/GR");
    }
  } else if (result.system === "Ethos") {
    const layout = "scripts/grsuite";
    await card.list("scripts");
    const main = await card.evidence(layout + "/main.lua");
    if (main !== null) {
      const { version: installedVersion, suffix } = ethosVersion(main);
      const audio = await card.names(layout + "/audio");
      const locales = (audio ?? []).filter((entry) => entry.kind === "directory" &&
        /^[a-z]{2}(?:-[a-z]{2})?$/.test(entry.name));
      result.packages.push({ id: "ethos-suite", layout, version: installedVersion,
        language: locales.length === 1 ? locales[0].name : null, build: suffix || null, ...(audio ? {} : { uncertain: true as const }) });
    } else if (await card.has(layout, "directory")) result.leftovers.push(layout);
  }
  return result;
}
