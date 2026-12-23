import type { PreparedPackage, Release } from "./model.js";
import { assertArchive, validateRelease } from "./catalog.js";
import { decoder, sha256 } from "./hash.js";
import { checkUniquePaths, key, validPath } from "./paths.js";
import { policyFor, protectedPath, validatePackagePaths } from "./policies.js";
import { readZip } from "./zip.js";
import { debug } from "./trace.js";

/** The one folder of an Ethos ZIP that holds main.lua: the ZIP root, grsuite/ or scripts/grsuite/. */
export function ethosRoot(names: ReadonlySet<string>): string {
  const roots = ["", "grsuite/", "scripts/grsuite/"].filter((dir) => names.has(dir + "main.lua"));
  if (roots.length !== 1) throw new Error("Ethos ZIP must contain a single recognised package root.");
  return roots[0];
}

/** The key an Ethos manifest must carry. */
const ETHOS_KEYS = ["org.gripora.ethos-suite"];
const MANIFEST = "ethos_lua_manifest.json";

/** An Ethos manifest names the package's folder and its files: inside the package root as "**", or at
 * the ZIP root beside grsuite/ as "grsuite/**" (as the published packages are built). */
function checkEthosManifest(metadata: Record<string, unknown>, atZipRoot: boolean): void {
  const files = metadata.files;
  if (metadata.manifestVersion !== 1 || !ETHOS_KEYS.includes(metadata.key as string) || metadata.folder !== "grsuite" ||
      !Array.isArray(files) || files.length !== 1 || files[0] !== (atZipRoot ? "grsuite/**" : "**")) {
    throw new Error("Unsupported Ethos package manifest.");
  }
}

export async function preparePackage(selection: Release, bytes: Uint8Array): Promise<PreparedPackage> {
  const release = validateRelease(selection);
  const policy = policyFor(release.packageId);
  await assertArchive(release, bytes);
  const entries = readZip(bytes);
  let prefix = "";
  // A manifest at the ZIP root beside grsuite/ describes the package and is not installed.
  let rootManifest: string | null = null;
  if (policy.id === "ethos-suite") {
    prefix = ethosRoot(new Set(entries.map((entry) => key(entry.name))));
    for (const atZipRoot of prefix === "grsuite/" ? [false, true] : [false]) {
      const name = (atZipRoot ? "" : prefix) + MANIFEST;
      const manifest = entries.find((entry) => key(entry.name) === name);
      if (!manifest) continue;
      checkEthosManifest(JSON.parse(decoder.decode(await manifest.data())), atZipRoot);
      if (atZipRoot) rootManifest = name;
    }
  }
  let protectedCount = 0;
  const selected = entries.flatMap((entry) => {
    let path = entry.name;
    if (policy.id === "ethos-suite") {
      if (key(path) === rootManifest) return [];
      if (!key(path).startsWith(prefix)) throw new Error("Files outside the Ethos package root.");
      path = "scripts/grsuite/" + path.slice(prefix.length);
    }
    validPath(path);
    if (protectedPath(policy, path)) { protectedCount++; return []; }
    return [{ entry, path }];
  });
  const paths = selected.map(({ path }) => path);
  checkUniquePaths(paths);
  validatePackagePaths(policy, paths);
  const files = [];
  for (const { entry, path } of selected) {
    const bytes = await entry.data();
    files.push({ path, size: bytes.length, sha256: await sha256(bytes), bytes });
  }
  debug("Unpacked " + files.length + " files; package layout checked (" + policy.id + ")");
  return { release, files, protectedCount };
}
