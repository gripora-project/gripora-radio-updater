"""Master and the official branches in each package's Version list (desktop app): offered only
with test versions, discovered in the background, built and installed through the installer."""
import gc
from pathlib import Path
import tempfile
import time
import tkinter as tk
import unittest
from unittest.mock import patch

import development_ui
import i18n
from app import App, catalogue_path
from core import CardStore, Catalogue, Installer, recognise
from development import Branch, build_archive
from self_test import EDGE_CARD, ETHOS_CARD, populate, with_snapshots
from test_development import LUA, SHA, source_archive

MASTER = Branch("master", SHA, default=True)
OTHER = Branch("next", "b" * 40)
ENTRIES = [(MASTER, "2026-12-01"), (OTHER, "")]


class DevelopmentVersions(unittest.TestCase):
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
        self.patches = [
            patch.object(i18n, "settings_path", lambda: Path(self.settings.name) / "settings.json"),
            # No network in these tests: the catalogue stays the bundled one, no card search, no update check.
            patch.object(catalogue, "refresh", lambda: catalogue.releases),
            patch("app.detect.find_cards", return_value=[]),
            patch("app.detect.usb_hint", return_value=None),
            patch("app.update_check.check", return_value=None),
            patch("app.discover_languages", return_value=["all"]),
            patch("tkinter.messagebox.askyesno", return_value=True),
            patch("tkinter.messagebox.showerror"),  # an error dialog would wait for a click
            patch("tkinter.filedialog.asksaveasfilename", side_effect=AssertionError("no ZIP is saved")),
        ]
        for item in self.patches:
            item.start()
        i18n.load("en")
        self.app = App(self.root, catalogue)
        self.app.store = CardStore(self.card.name)
        self.app.info = recognise(self.app.store)
        self.app.render()
        # Let the start-up steps (catalogue refresh at 200 ms, card search) run before the test.
        started = time.monotonic()
        self.settle(lambda: time.monotonic() - started > 0.6)

    def tearDown(self):
        if hasattr(self, "root"):
            self.root.destroy()
            # Free the window's Tk objects here, on the main thread: left to the garbage collector,
            # they may be freed later inside a background thread, which Tcl does not survive.
            del self.app, self.root
            gc.collect()
            for item in reversed(self.patches):
                item.stop()
            i18n.load("en")
            self.card.cleanup()
            self.settings.cleanup()

    def settle(self, until=lambda: True, seconds=30):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            self.root.update()
            if not self.app.busy and until():
                return
            time.sleep(0.02)
        self.fail("the window did not settle: busy=%s status=%s log=%s" % (self.app.busy, self.app.status.get(), self.log()))

    def row(self, package="lua-scripts"):
        return next(row for row in self.app.rows if row.policy["id"] == package)

    def tick_test_versions(self):
        self.app.include_test.set(True)
        self.app.toggle_test()

    def log(self):
        return self.app.log.get("1.0", "end")

    def test_entries_only_with_test_versions_after_the_releases(self):
        # Gripora has published snapshots only so far: a release is added, which the row offers alone.
        snapshot = next(r for r in self.app.catalog.releases if r["packageId"] == "lua-scripts")
        self.app.catalog.releases = self.app.catalog.releases + [dict(
            snapshot, tag="release/0.0.45", version="0.0.45", channel="release",
            asset="gripora-lua-edgetx-0.0.45.zip", file="packages/lua-scripts/gripora-lua-edgetx-0.0.45.zip")]
        self.app.render()
        with patch("app.discover_version_entries", return_value=ENTRIES) as discover:
            self.assertNotIn("master (1234567, 2026-12-01)", self.row().versions["values"])
            self.tick_test_versions()
            self.settle(lambda: "lua-scripts" in self.app.development)
            values = list(self.row().versions["values"])
            self.assertEqual(values[-2:], ["master (1234567, 2026-12-01)", "next (bbbbbbb)"])
            releases = self.row().visible
            self.assertEqual(len(values), len({r["tag"] for r in releases}) + 2, "the releases come first")
            self.app.include_test.set(False)
            self.app.toggle_test()
            self.assertNotIn("master (1234567, 2026-12-01)", self.row().versions["values"])
            self.tick_test_versions()
            self.assertEqual(discover.call_count, 2, "looked up once per package, not again on every tick")

    def test_discovery_failure_is_logged_and_offers_nothing(self):
        with patch("app.discover_version_entries", side_effect=OSError("rate limit exceeded")):
            self.tick_test_versions()
            self.settle(lambda: "rate limit exceeded" in self.log())
        self.assertFalse(any("(" + SHA[:7] in value for value in self.row().versions["values"]))
        self.assertIn("Branches of", self.log())

    def test_discovery_does_not_block_the_window(self):
        def slow(_package):
            time.sleep(1.0)
            return ENTRIES
        with patch("app.discover_version_entries", side_effect=slow):
            started = time.monotonic()
            self.tick_test_versions()
            self.assertLess(time.monotonic() - started, 0.5)
            self.assertFalse(self.app.busy, "the app stays usable while branches are looked up")
            self.settle(lambda: "lua-scripts" in self.app.development)

    def ethos_card(self):
        """The Ethos suite has languages, the Lua Scripts none: an Ethos card on the Ethos tab."""
        card = tempfile.TemporaryDirectory()
        self.addCleanup(card.cleanup)
        populate(Path(card.name), ETHOS_CARD)
        self.app.store = CardStore(card.name)
        self.app.info = recognise(self.app.store)
        self.app.choose_tab("Ethos")
        self.app.render()

    def choose_master(self):
        self.ethos_card()
        self.tick_test_versions()
        self.settle(lambda: "ethos-suite" in self.app.development)
        row = self.row("ethos-suite")
        row.versions.set("master (1234567, 2026-12-01)")
        row.versions.event_generate("<<ComboboxSelected>>")
        return row

    def test_a_failed_language_lookup_is_not_repeated(self):
        with patch("app.discover_version_entries", return_value=ENTRIES), \
                patch("app.discover_languages", side_effect=OSError("rate limit exceeded")) as languages:
            row = self.choose_master()
            started = time.monotonic()
            self.settle(lambda: time.monotonic() - started > 1.0)
            self.assertEqual(languages.call_count, 1)
            self.assertEqual(self.log().count("rate limit exceeded"), 1)
            self.assertIsNone(row.selected_development())
            self.assertIn("could not be looked up", row.metadata.get())

    def test_language_switch_keeps_a_development_choice(self):
        with patch("app.discover_version_entries", return_value=ENTRIES), \
                patch("app.discover_languages", return_value=["en", "de"]):
            self.choose_master()
            self.app.language.set("Deutsch")
            self.app.change_language()
            self.settle(lambda: self.row("ethos-suite").selected_development() is not None)
            self.assertEqual(self.row("ethos-suite").versions.get(), "master (1234567, 2026-12-01)")

    def choose_lua_master(self, build):
        self.tick_test_versions()
        self.settle(lambda: "lua-scripts" in self.app.development)
        row = self.row()
        row.versions.set("master (1234567, 2026-12-01)")
        row.versions.event_generate("<<ComboboxSelected>>")
        self.settle(lambda: row.selected_development() is not None)
        for other in self.app.rows:
            other.checked.set(False)
        row.checked.set(True)
        row.ticked()
        return row

    def builder(self):
        source = source_archive("lua-scripts", LUA)
        return lambda policies, package, branch, language, progress: build_archive(policies, package, branch, language, source)

    def cache(self):
        return sorted(path.name for path in development_ui.development_cache().glob("*.zip"))

    def test_the_built_zip_is_kept_until_the_install_is_complete(self):
        seen = []
        real = Installer.install

        def install(installer, release, data):
            seen.append(self.cache())
            return real(installer, release, data)
        with patch("app.discover_version_entries", return_value=ENTRIES), patch("app.download_and_build", side_effect=self.builder()), \
                patch.object(Installer, "install", install):
            self.choose_lua_master(self.builder())
            self.app.install()
            self.settle(lambda: seen and not self.app.busy and Installer(self.app.catalog.policies, self.app.store).pending() is None)
        self.assertEqual(len(seen[0]), 1, "a copy of the built ZIP is kept while installing")
        self.assertEqual(self.cache(), [], "and removed once the install is complete")

    def test_an_interrupted_development_install_finishes_from_the_kept_zip(self):
        real, moves = CardStore.move, []

        def move(store, source, destination):
            moves.append(destination)
            if len(moves) == 2:
                raise OSError("Card removed during move")
            real(store, source, destination)
        with patch("app.discover_version_entries", return_value=ENTRIES), patch("app.download_and_build", side_effect=self.builder()), \
                patch.object(CardStore, "move", move):
            self.choose_lua_master(self.builder())
            self.app.install()
            self.settle(lambda: "Card removed" in self.log())
        self.assertEqual(len(self.cache()), 1)
        self.assertEqual(self.app.pending["phase"], "applying")
        (Path(self.card.name) / moves[0]).unlink()  # a moved file lost: staging alone cannot finish
        with patch("app.download_and_build", side_effect=AssertionError("not built again")):
            self.app.resume(False)
            self.settle(lambda: self.app.pending is None and SHA[:12] in recognise(self.app.store)["packages"]["lua-scripts"][0])
        self.assertEqual(self.cache(), [])

    def test_a_development_language_survives_a_render_and_a_language_switch(self):
        with patch("app.discover_version_entries", return_value=ENTRIES), \
                patch("app.discover_languages", return_value=["en", "de"]):
            row = self.choose_master()
            self.settle(lambda: row.selected_development() is not None)
            row.languages.set("de")
            row.languages.event_generate("<<ComboboxSelected>>")
            self.app.render()
            self.assertEqual(self.row("ethos-suite").selected_development()[1], "de")
            self.app.language.set("Deutsch")
            self.app.change_language()
            self.settle(lambda: self.row("ethos-suite").selected_development() is not None)
            self.assertEqual(self.row("ethos-suite").selected_development()[1], "de")

    def test_a_package_the_catalogue_cannot_download_is_left_out(self):
        # Gripora has one package per radio system, so the batch beside it is empty here.
        self.ethos_card()
        with patch("app.discover_version_entries", return_value=[]):
            self.tick_test_versions()  # the published snapshot is a test version
            self.settle(lambda: "ethos-suite" in self.app.development)
        suite = self.row("ethos-suite")
        suite.checked.set(True)
        suite.ticked()
        self.assertIsNotNone(suite.selected())
        with patch.object(self.app.catalog, "downloadable", return_value=False), \
                patch.object(self.app.catalog, "download", side_effect=AssertionError("not downloaded")):
            self.app.install()
            self.settle(lambda: "cannot be downloaded from this catalogue" in self.log())
        self.assertIsNone(Installer(self.app.catalog.policies, self.app.store).pending())

    def test_choosing_master_builds_and_installs_without_a_zip(self):
        source = source_archive("lua-scripts", LUA)
        built = []

        def build(policies, package, branch, language, progress):
            built.append((package, branch, language))
            progress("Building development package", 0, 1, branch.name)
            return build_archive(policies, package, branch, language, source)

        with patch("app.discover_version_entries", return_value=ENTRIES), patch("app.download_and_build", side_effect=build):
            self.tick_test_versions()
            self.settle(lambda: "lua-scripts" in self.app.development)
            row = self.row()
            row.versions.set("master (1234567, 2026-12-01)")
            row.versions.event_generate("<<ComboboxSelected>>")
            self.settle(lambda: row.selected_development() is not None)
            self.assertIsNone(row.selected(), "a development entry is no release")
            self.assertEqual(str(row.download["state"]), "disabled", "no ZIP to save for a development entry")
            for other in self.app.rows:
                other.checked.set(False)  # only the development build is installed here
            row.checked.set(True)
            row.ticked()
            self.assertEqual(str(self.app.install_button["state"]), "normal")
            self.app.install()
            self.settle(lambda: "lua-scripts" in recognise(self.app.store)["packages"]
                        and SHA[:12] in recognise(self.app.store)["packages"]["lua-scripts"][0])
        self.assertEqual(built, [("lua-scripts", MASTER, "all")], "the pinned commit, with the row's language")
        self.assertIsNone(Installer(self.app.catalog.policies, self.app.store).pending())
        self.assertEqual(self.app.store.read("SCRIPTS/GR/settings.lua"), b"pilot settings")
        self.assertIn("Building master 1234567", self.log())
        self.assertIn("Verifying installation", self.log())


if __name__ == "__main__":
    unittest.main(verbosity=2)
