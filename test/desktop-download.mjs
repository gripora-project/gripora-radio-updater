import assert from "node:assert/strict";
import { test } from "node:test";
import { bestBuild, pickRelease, rankBuilds } from "../dist/app/desktop-download.js";

const asset = (name) => ({ name, size: 1, browser_download_url: "https://github.com/gripora-project/gripora-radio-updater/releases/download/x/" + name });
const releases = [
  { tag_name: "snapshot/0.2.0", prerelease: true, draft: false, html_url: "https://github.com/x/s", assets: [asset("gripora-updater-0.2.0-snapshot-windows-x64.zip")] },
  { tag_name: "release/0.1.1", prerelease: false, draft: false, name: "Gripora Updater 0.1.1", html_url: "https://github.com/x/r",
    assets: ["windows-x64", "macos-arm64", "macos-x64", "linux-x64"].map((t) => asset("gripora-updater-0.1.1-" + t + ".zip")).concat([asset("gripora-updater-0.1.1-windows-x64.sha256")]) }
];

test("the newest final release is offered before a snapshot, ZIPs only", () => {
  const chosen = pickRelease(releases);
  assert.equal(chosen.tag, "release/0.1.1");
  assert.equal(chosen.builds.length, 4);
});

test("only snapshots: the newest snapshot", () => {
  assert.equal(pickRelease([releases[0]]).tag, "snapshot/0.2.0");
  assert.equal(pickRelease([]), null);
});

test("this computer's build comes first", () => {
  const builds = pickRelease(releases).builds;
  assert.equal(rankBuilds(builds, { system: "macos", arch: "arm64" })[0].name, "gripora-updater-0.1.1-macos-arm64.zip");
  assert.equal(rankBuilds(builds, { system: "macos", arch: null })[0].system, "macos");
  assert.equal(rankBuilds(builds, { system: "linux", arch: "x64" })[0].name, "gripora-updater-0.1.1-linux-x64.zip");
});

test("no guess: a Mac of unknown processor, or no desktop system, gets no main download", () => {
  const builds = pickRelease(releases).builds;
  assert.equal(bestBuild(builds, { system: "macos", arch: null }), null);
  assert.equal(bestBuild(builds, { system: null, arch: null }), null);
  assert.equal(bestBuild(builds, { system: "windows", arch: null }).name, "gripora-updater-0.1.1-windows-x64.zip");
});

test("a final release still uploading its files is skipped for one that has them", () => {
  const uploading = { tag_name: "release/0.1.2", prerelease: false, draft: false, html_url: "https://github.com/x/u", assets: [] };
  assert.equal(pickRelease([uploading, ...releases]).tag, "release/0.1.1");
  const odd = { ...releases[1], html_url: "javascript:alert(1)" };
  assert.equal(pickRelease([odd]).url, "https://github.com/gripora-project/gripora-radio-updater/releases");
});

test("the names from 0.1.4 on, with the version (and a snapshot's commit) in them, are found too", () => {
  const snapshot = { tag_name: "snapshot/0.1.4", prerelease: true, draft: false, html_url: "https://github.com/x/s",
    assets: ["windows-x64", "macos-arm64", "macos-x64", "linux-x64"].map((t) => asset("gripora-updater-0.1.4-snapshot-6a8ee29-" + t + ".zip"))
      .concat([asset("gripora-updater-0.1.4-snapshot-6a8ee29-linux-x64.sha256")]) };
  const builds = pickRelease([snapshot]).builds;
  assert.deepEqual(builds.map((build) => build.system + "-" + build.arch), ["windows-x64", "macos-arm64", "macos-x64", "linux-x64"]);
  assert.equal(bestBuild(builds, { system: "windows", arch: "x64" }).name, "gripora-updater-0.1.4-snapshot-6a8ee29-windows-x64.zip");
});
