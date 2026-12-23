// Release notes of a chosen version: carried in the catalogue as plain text, never as HTML.
import assert from "node:assert/strict";
import { test } from "node:test";
import { validateCatalog } from "../dist/app/catalog.js";
import { discoverOfficialAssets, remoteCatalogue } from "../dist/app/github.js";
import { policies } from "../dist/app/policies.js";
import { changelogPage, cleanNotes, NOTES_MAX, notesFor, releasePage, validateNotes } from "../dist/app/release-notes.js";
import { sha256 } from "../dist/app/hash.js";
import { luaFiles, zipFiles } from "./fixtures.mjs";

const base = { format: 1, generatedAt: "2026-01-01T00:00:00Z", packages: structuredClone(Object.values(policies)), releases: [] };

test("a body is kept as plain text: LF line ends, trimmed, cut at the cap", () => {
  assert.equal(cleanNotes("\r\n## Changes\r\n- one\r- two\n\n"), "## Changes\n- one\n- two");
  assert.equal(cleanNotes(null), "");
  const long = cleanNotes("x".repeat(NOTES_MAX + 500));
  assert.equal(long.length, NOTES_MAX + 2);
  assert.ok(long.endsWith("\n…"));
});

test("the catalogue carries the notes per package and tag, and refuses malformed ones", () => {
  const notes = [ { packageId: "lua-scripts", tag: "release/2.3.0", body: "<b>bold</b>\r\n- item" } ];
  const catalogue = validateCatalog({ ...base, notes });
  assert.deepEqual(catalogue.notes, [ { packageId: "lua-scripts", tag: "release/2.3.0", body: "<b>bold</b>\n- item" } ]);
  assert.deepEqual(validateCatalog(base).notes, [], "an older catalogue without notes is still read");
  for (const bad of [ { packageId: "other", tag: "release/1.0.0", body: "" }, { packageId: "lua-scripts", tag: "v1", body: "" },
    { packageId: "lua-scripts", tag: "release/1.0.0", body: 7 }, { packageId: "lua-scripts", tag: "release/1.0.0", body: "x".repeat(NOTES_MAX + 3) } ]) {
    assert.throws(() => validateNotes([bad]), /release notes|Unknown package/, JSON.stringify(bad).slice(0, 60));
  }
  assert.throws(() => validateNotes([notes[0], notes[0]]), /Duplicate/);
});

test("a release's notes: its text, none published, or not in the catalogue", () => {
  const catalogue = validateCatalog({ ...base, notes: [ { packageId: "lua-scripts", tag: "release/2.3.0", body: "Fixed things" },
    { packageId: "lua-scripts", tag: "release/2.2.0", body: "" } ] });
  assert.deepEqual(notesFor(catalogue, "lua-scripts", "release/2.3.0"), { state: "notes", body: "Fixed things" });
  assert.deepEqual(notesFor(catalogue, "lua-scripts", "release/2.2.0"), { state: "empty" });
  assert.deepEqual(notesFor(catalogue, "lua-scripts", "release/2.1.0"), { state: "missing" });
  assert.deepEqual(notesFor(catalogue, "ethos-suite", "release/2.3.0"), { state: "missing" });
  assert.deepEqual(notesFor(null, "lua-scripts", "local"), { state: "missing" }, "a local ZIP that is no release has none");
});

test("the links are derived from the repository: the release page and Releases.md", () => {
  for (const policy of Object.values(policies)) {
    assert.equal(releasePage(policy.id, "release/2.3.0"), "https://github.com/" + policy.repository + "/releases/tag/release/2.3.0");
    assert.equal(changelogPage(policy.id), "https://github.com/" + policy.repository + "/blob/master/Releases.md");
  }
});

test("the release listing's body comes along, without another request", async () => {
  const bytes = zipFiles(luaFiles);
  const calls = [];
  const fetcher = async (url) => {
    calls.push(String(url));
    const policy = Object.values(policies).find((entry) => String(url).startsWith("https://api.github.com/repos/" + entry.repository + "/releases?"));
    const name = { "lua-scripts": "gripora-lua-edgetx-1.0.0.zip", "ethos-suite": "gripora-lua-ethos-suite-1.0.0-en.zip" }[policy.id];
    return Response.json([ { tag_name: "release/1.0.0", draft: false, published_at: "2026-01-01T00:00:00Z", body: policy.id === "lua-scripts" ? "<script>x</script>\r\nNotes" : null,
      assets: [ { id: 1, name, size: bytes.length, digest: "sha256:" + await sha256(bytes),
        browser_download_url: "https://github.com/" + policy.repository + "/releases/download/release/1.0.0/" + name } ] } ]);
  };
  const catalogue = remoteCatalogue(await discoverOfficialAssets({ requireDigest: true, fetcher }));
  assert.equal(calls.length, 2);
  assert.deepEqual(notesFor(catalogue, "lua-scripts", "release/1.0.0"), { state: "notes", body: "<script>x</script>\nNotes" });
  assert.deepEqual(notesFor(catalogue, "ethos-suite", "release/1.0.0"), { state: "empty" });
  assert.ok(catalogue.releases.every((release) => !("notes" in release)), "the notes never reach a release record (or the journal)");
});
