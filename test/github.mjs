import assert from "node:assert/strict";
import { test } from "node:test";
import { discoverOfficialAssets, downloadOfficialAsset, remoteCatalogue } from "../dist/app/github.js";
import { policies } from "../dist/app/policies.js";
import { sha256 } from "../dist/app/hash.js";
import { zipFiles, luaFiles, ethosFiles } from "./fixtures.mjs";

const samples = [
  ["lua-scripts", "gripora-lua-edgetx-1.0.0.zip", zipFiles(luaFiles)],
  ["ethos-suite", "gripora-lua-ethos-suite-1.0.0-en.zip", zipFiles(ethosFiles)]
];
const fixtures = await Promise.all(samples.map(async ([id, name, bytes], index) => {
  const repository = policies[id].repository;
  const url = "https://github.com/" + repository + "/releases/download/release/1.0.0/" + name;
  return { id, repository, bytes, release: {
    tag_name: "release/1.0.0", draft: false, published_at: "2026-01-01T00:00:00Z",
    assets: [{ id: index + 1, name, size: bytes.length, digest: "sha256:" + await sha256(bytes), browser_download_url: url }]
  } };
}));

function mock(change = (row) => row) {
  const calls = [];
  const fetcher = async (value, options = {}) => {
    const url = String(value); calls.push({ url, options });
    const metadata = fixtures.find((fixture) => url.startsWith("https://api.github.com/repos/" + fixture.repository + "/releases?"));
    if (metadata) return Response.json([change(structuredClone(metadata.release), metadata.id)]);
    const asset = fixtures.find((fixture) => fixture.release.assets[0].browser_download_url === url);
    if (asset) return new Response(asset.bytes);
    throw new Error("Unexpected request: " + url);
  };
  return { calls, fetcher };
}

test("standalone discovers metadata from both repositories and downloads only the selected ZIP", async () => {
  const { calls, fetcher } = mock();
  const assets = await discoverOfficialAssets({ requireDigest: true, fetcher });
  assert.equal(assets.length, 2);
  assert.equal(calls.length, 2);
  assert(calls.every(({ url }) => url.startsWith("https://api.github.com/")));
  const catalog = remoteCatalogue(assets);
  assert.equal(catalog.releases.length, 2);
  const asset = assets.find((item) => item.packageId === "lua-scripts");
  const download = await downloadOfficialAsset(asset, fetcher);
  assert.equal(download.release.sha256, asset.digest);
  assert.deepEqual(download.bytes, fixtures[0].bytes);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].url, fixtures[0].release.assets[0].browser_download_url);
  assert.equal(calls[2].options.credentials, "omit");
  assert.equal(calls[2].options.headers, undefined);
});

test("no-digest source is excluded and untrusted release URL is rejected", async () => {
  const missing = mock((release, id) => {
    if (id === "lua-scripts") release.assets[0].digest = null;
    return release;
  });
  await assert.rejects(discoverOfficialAssets({ requireDigest: true, fetcher: missing.fetcher }), /required metadata/);
  const bad = mock((release) => {
    release.assets[0].browser_download_url = "https://example.org/release.zip";
    return release;
  });
  await assert.rejects(discoverOfficialAssets({ requireDigest: true, fetcher: bad.fetcher }), /Unexpected release asset source/);
});

test("a downloaded ZIP that differs from the published digest is rejected", async () => {
  const { fetcher } = mock();
  const [asset] = await discoverOfficialAssets({ requireDigest: true, fetcher });
  await assert.rejects(downloadOfficialAsset(asset, async () => {
    const changed = fixtures[0].bytes.slice();
    changed[0] ^= 1;
    return new Response(changed);
  }), /GitHub asset verification failed/);
});

test("every release with a digest is kept, newest test versions only, across listing pages", async () => {
  const lua = fixtures[0];
  const at = (n) => new Date(Date.UTC(2026, 0, 1 + n)).toISOString();
  const release = (tag, n) => {
    const name = "gripora-lua-edgetx-" + tag.split("/")[1] + ".zip";
    return { tag_name: tag, draft: false, published_at: at(n), assets: [{ id: 1000 + n, name, size: lua.bytes.length,
      digest: lua.release.assets[0].digest, browser_download_url: "https://github.com/" + lua.repository + "/releases/download/" + tag + "/" + name }] };
  };
  // 120 releases, so the listing needs a second page, plus two release candidates.
  const finals = Array.from({ length: 120 }, (_, i) => release("release/1." + i + ".0", i));
  const tests = [release("release/2.0.0-RC1", 200), release("release/2.0.0-RC2", 201)];
  const all = [...tests, ...finals];
  const calls = [];
  const fetcher = async (value) => {
    const url = new URL(String(value)); calls.push(url.href);
    const other = fixtures.find((fixture) => fixture.id !== "lua-scripts" && url.pathname.startsWith("/repos/" + fixture.repository + "/releases"));
    if (other) return Response.json(url.searchParams.get("page") === "1" ? [other.release] : []);
    const page = Number(url.searchParams.get("page")), size = Number(url.searchParams.get("per_page"));
    return Response.json(all.slice((page - 1) * size, page * size));
  };
  const assets = (await discoverOfficialAssets({ requireDigest: true, fetcher })).filter((asset) => asset.packageId === "lua-scripts");
  assert.equal(assets.filter((asset) => asset.channel === "release").length, 120);
  assert.deepEqual(assets.filter((asset) => asset.channel !== "release").map((asset) => asset.tag).sort(), ["release/2.0.0-RC2"]);
  assert.ok(calls.some((url) => url.includes("page=2")));
});
