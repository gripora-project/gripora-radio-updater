// Offers the desktop app from the updater's own GitHub releases: the newest final release,
// else the newest snapshot, with the build that fits this computer first.
export interface DesktopBuild { system: "windows" | "macos" | "linux"; arch: string; name: string; url: string; size: number }
export interface DesktopRelease { tag: string; name: string; prerelease: boolean; url: string; builds: DesktopBuild[] }

const ASSET = /^gripora-updater-.+-(windows|macos|linux)-([a-z0-9_]+)\.zip$/;

const onGithub = (url: unknown): url is string => typeof url === "string" && url.startsWith("https://github.com/");

function asRelease(release: any): DesktopRelease | null {
  const builds: DesktopBuild[] = [];
  for (const asset of release.assets ?? []) {
    const match = ASSET.exec(asset?.name ?? "");
    if (match && onGithub(asset.browser_download_url)) {
      builds.push({ system: match[1] as DesktopBuild["system"], arch: match[2], name: asset.name, url: asset.browser_download_url, size: asset.size });
    }
  }
  if (!builds.length) return null;
  return { tag: release.tag_name, name: release.name || release.tag_name, prerelease: !!release.prerelease,
    url: onGithub(release.html_url) ? release.html_url : "https://github.com/gripora-project/gripora-radio-updater/releases", builds };
}

/** The newest final release that has builds, else the newest snapshot that has builds (one
 *  whose files are still uploading is skipped). */
export function pickRelease(releases: any[]): DesktopRelease | null {
  const usable = (releases ?? []).filter((r) => r && !r.draft && /^(release|snapshot)\//.test(r.tag_name ?? ""));
  for (const release of [...usable.filter((r) => !r.prerelease), ...usable.filter((r) => r.prerelease)]) {
    const found = asRelease(release);
    if (found) return found;
  }
  return null;
}

/** This computer's system and, where the browser tells, its processor. */
export async function thisComputer(): Promise<{ system: DesktopBuild["system"] | null; arch: string | null }> {
  const agent = navigator.userAgent;
  // An iPhone says "like Mac OS X" and an iPad "Macintosh" with a touch screen: no desktop build fits.
  const ios = /iPhone|iPad|iPod/.test(agent) || (/Macintosh/.test(agent) && navigator.maxTouchPoints > 1);
  const system = ios ? null : /Windows/.test(agent) ? "windows" : /Mac OS X|Macintosh/.test(agent) ? "macos" : /Linux/.test(agent) && !/Android/.test(agent) ? "linux" : null;
  let arch: string | null = null;
  const data = (navigator as any).userAgentData;
  if (data?.getHighEntropyValues) {
    try { const v = await data.getHighEntropyValues(["architecture"]); arch = v.architecture === "arm" ? "arm64" : v.architecture === "x86" ? "x64" : null; }
    catch { /* not told */ }
  }
  return { system, arch };
}

/** The build to offer as this computer's, or null when that would be a guess (no system, or a
 *  Mac whose processor the browser does not tell while there are builds for both). */
export function bestBuild(builds: DesktopBuild[], computer: { system: string | null; arch: string | null }): DesktopBuild | null {
  const mine = builds.filter((b) => b.system === computer.system);
  if (!mine.length) return null;
  const exact = mine.find((b) => b.arch === computer.arch);
  return exact ?? (mine.length === 1 ? mine[0] : null);
}

export function rankBuilds(builds: DesktopBuild[], computer: { system: string | null; arch: string | null }): DesktopBuild[] {
  const score = (b: DesktopBuild) => (b.system === computer.system ? 2 : 0) + (b.arch === computer.arch ? 1 : 0);
  return [...builds].sort((a, b) => score(b) - score(a));
}
