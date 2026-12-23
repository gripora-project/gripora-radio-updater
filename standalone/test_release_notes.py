"""The release notes of a chosen version, in the desktop app: the same rule as the web page
(src/release-notes.ts, test/release-notes.mjs)."""
import gc
import json
from pathlib import Path
import tempfile
import time
import tkinter as tk
import unittest
from unittest.mock import patch

import core
import i18n
from app import App, catalogue_path, open_github
from core import NOTES_MAX, Catalogue, CardStore, changelog_page, clean_notes, notes_for, recognise, release_page, sha, validate_notes
from self_test import EDGE_CARD, LUA, archive, populate, with_snapshots

MARKUP = '<img src=x onerror="alert(1)"><script>alert(2)</script>\n## Changes\n- [a link](https://example.org/)'


class Notes(unittest.TestCase):
    def test_a_body_is_kept_as_plain_text(self):
        self.assertEqual(clean_notes("\r\n## Changes\r\n- one\r- two\n\n"), "## Changes\n- one\n- two")
        self.assertEqual(clean_notes(None), "")
        long = clean_notes("x" * (NOTES_MAX + 500))
        self.assertEqual(len(long), NOTES_MAX + 2)
        self.assertTrue(long.endswith("\n…"))

    def test_the_catalogue_notes_are_checked(self):
        notes = validate_notes([{"packageId": "lua-scripts", "tag": "release/2.3.0", "body": "<b>x</b>\r\n- y"}])
        self.assertEqual(notes, {("lua-scripts", "release/2.3.0"): "<b>x</b>\n- y"})
        self.assertEqual(validate_notes(None), {}, "an older catalogue without notes is still read")
        for bad in ({"packageId": "other", "tag": "release/1.0.0", "body": ""}, {"packageId": "lua-scripts", "tag": "v1", "body": ""},
                    {"packageId": "lua-scripts", "tag": "release/1.0.0", "body": 7},
                    {"packageId": "lua-scripts", "tag": "release/1.0.0", "body": "x" * (NOTES_MAX + 3)}):
            with self.subTest(bad=str(bad)[:60]), self.assertRaises(ValueError):
                validate_notes([bad])
        row = {"packageId": "lua-scripts", "tag": "release/1.0.0", "body": ""}
        with self.assertRaises(ValueError):
            validate_notes([row, row])

    def test_states_and_links(self):
        notes = {("lua-scripts", "release/2.3.0"): "Fixed", ("lua-scripts", "release/2.2.0"): ""}
        self.assertEqual(notes_for(notes, "lua-scripts", "release/2.3.0"), ("notes", "Fixed"))
        self.assertEqual(notes_for(notes, "lua-scripts", "release/2.2.0"), ("empty", ""))
        self.assertEqual(notes_for(notes, "lua-scripts", "release/2.1.0"), ("missing", ""))
        policy = {"repository": "gripora-project/gripora-lua-edgetx"}
        self.assertEqual(release_page(policy, "release/2.3.0"), "https://github.com/gripora-project/gripora-lua-edgetx/releases/tag/release/2.3.0")
        self.assertEqual(changelog_page(policy), "https://github.com/gripora-project/gripora-lua-edgetx/blob/master/Releases.md")

    def test_the_github_listing_brings_the_body_without_another_request(self):
        catalogue = with_snapshots(Catalogue(catalogue_path()))
        data = archive(LUA)
        calls = []

        def answer(url, limit, timeout=20):
            calls.append(url)
            policy = next(p for p in catalogue.policies.values() if url.startswith(f"https://api.github.com/repos/{p['repository']}/releases?"))
            name = {"lua-scripts": "gripora-lua-edgetx-1.0.0.zip",
                    "ethos-suite": "gripora-lua-ethos-suite-1.0.0-en.zip"}[policy["id"]]
            return json.dumps([{"tag_name": "release/1.0.0", "published_at": "2026-01-01T00:00:00Z",
                                "body": "<script>x</script>\r\nNotes" if policy["id"] == "lua-scripts" else None,
                                "assets": [{"id": 1, "name": name, "size": len(data), "digest": "sha256:" + sha(data),
                                            "browser_download_url": f"https://github.com/{policy['repository']}/releases/download/release/1.0.0/{name}"}]}]).encode()

        with patch.object(core, "fetch", side_effect=answer):
            releases = catalogue.refresh_github()
        self.assertEqual(len(calls), 2)
        self.assertEqual(notes_for(catalogue.notes, "lua-scripts", "release/1.0.0"), ("notes", "<script>x</script>\nNotes"))
        self.assertEqual(notes_for(catalogue.notes, "ethos-suite", "release/1.0.0"), ("empty", ""))
        self.assertTrue(all("notes" not in release and "body" not in release for release in releases),
                        "the notes never reach a release record (or the journal)")

    def test_only_the_derived_github_pages_open(self):
        with patch("webbrowser.open") as opened:
            self.assertTrue(open_github("https://github.com/gripora-project/gripora-lua-edgetx/blob/master/Releases.md"))
            for url in ("https://example.org/", "javascript:alert(1)", "https://github.com.evil/x", None):
                self.assertFalse(open_github(url))
        self.assertEqual(opened.call_count, 1)


class NotesWindow(unittest.TestCase):
    def setUp(self):
        try:
            self.root = tk.Tk()
        except tk.TclError as error:
            self.skipTest(f"no display: {error}")
        self.root.withdraw()
        self.settings = tempfile.TemporaryDirectory()
        self.card = tempfile.TemporaryDirectory()
        populate(Path(self.card.name), EDGE_CARD)
        catalogue = with_snapshots(Catalogue(catalogue_path()))
        # Two releases of the Lua Scripts, whatever the generated catalogue holds (Gripora has
        # published snapshots only so far).
        snapshot = next(r for r in catalogue.releases if r["packageId"] == "lua-scripts")
        lua = [dict(snapshot, tag=f"release/{version}", version=version, channel="release",
                    asset=f"gripora-lua-edgetx-{version}.zip", file=f"packages/lua-scripts/gripora-lua-edgetx-{version}.zip")
               for version in ("0.0.48", "0.0.47")]
        catalogue.releases = lua + catalogue.releases
        self.first, self.second = lua
        catalogue.notes = {("lua-scripts", self.first["tag"]): MARKUP, ("lua-scripts", self.second["tag"]): ""}
        self.patches = [patch.object(i18n, "settings_path", lambda: Path(self.settings.name) / "settings.json"),
                        patch.object(catalogue, "refresh", lambda: catalogue.releases),
                        patch("app.detect.find_cards", return_value=[]), patch("app.detect.usb_hint", return_value=None),
                        patch("app.update_check.check", return_value=None), patch("tkinter.messagebox.showerror")]
        for item in self.patches:
            item.start()
        i18n.load("en")
        self.app = App(self.root, catalogue)
        self.app.store = CardStore(self.card.name)
        self.app.info = recognise(self.app.store)
        self.app.render()
        deadline = time.monotonic() + 0.6
        while time.monotonic() < deadline:
            self.root.update()
            time.sleep(0.02)

    def tearDown(self):
        if hasattr(self, "root"):
            self.root.destroy()
            del self.app, self.root
            gc.collect()
            for item in reversed(self.patches):
                item.stop()
            i18n.load("en")
            self.card.cleanup()
            self.settings.cleanup()

    def row(self):
        return next(row for row in self.app.rows if row.policy["id"] == "lua-scripts")

    def choose(self, release):
        row = self.row()
        label = next(label for label, tag in row.labels.items() if tag == release["tag"])
        row.versions.set(label)
        row.change_version()

    def test_the_chosen_version_shows_its_notes_as_plain_text(self):
        self.choose(self.first)
        notes = self.row().notes
        self.assertFalse(notes.open, "collapsed by default")
        self.assertEqual(notes.content(), MARKUP, "markup is shown as written, never parsed")
        self.assertEqual(str(notes.text["state"]), "disabled", "read-only")
        self.assertEqual(notes.links, {"release": release_page(self.row().policy, self.first["tag"]),
                                       "changelog": changelog_page(self.row().policy)})
        self.choose(self.second)
        self.assertEqual(notes.content(), i18n.t("notes.empty"))

    def test_one_panel_open_at_a_time_keeps_the_install_button_in_view(self):
        row = self.row()
        row.notes.flip()
        self.assertTrue(row.notes.open)
        self.app.local_notes.flip()
        self.assertTrue(self.app.local_notes.open)
        self.assertFalse(row.notes.open, "opening another panel closes the first")

    def test_a_catalogue_without_notes_says_so_and_a_development_build_names_its_commit(self):
        self.app.catalog.notes = {}
        self.choose(self.first)
        self.assertEqual(self.row().notes.content(), i18n.t("notes.unavailable"))
        self.row().notes.show(self.row().policy, development="master (abc1234, 2026-12-01)")
        self.assertEqual(self.row().notes.content(), i18n.t("notes.development", entry="master (abc1234, 2026-12-01)"))
        self.assertIsNone(self.row().notes.links["release"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
