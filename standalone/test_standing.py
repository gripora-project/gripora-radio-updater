"""What a package row preselects, ticks and says about the version on the card, as on the web page
(test/updater-browser.mjs); the rule itself is checked in test_selection.py."""
from pathlib import Path
import tempfile
import tkinter as tk
import unittest
from unittest.mock import patch

import i18n
from app import App, catalogue_path
from core import CardStore, Catalogue
from development import Branch
from i18n import t
from self_test import with_snapshots


class StandingRow(unittest.TestCase):
    def setUp(self):
        try:
            self.root = tk.Tk()
        except tk.TclError as error:
            self.skipTest(f"no display: {error}")
        self.root.withdraw()
        self.settings = tempfile.TemporaryDirectory()
        self.addCleanup(self.settings.cleanup)
        saved = patch.object(i18n, "settings_path", lambda: Path(self.settings.name) / "settings.json")
        saved.start()
        self.addCleanup(saved.stop)
        self.addCleanup(i18n.load, "en")
        i18n.load("en")
        i18n.store_setting("systemTab", "Ethos")  # the rows of the Ethos suite, which has languages
        catalogue = with_snapshots(Catalogue(catalogue_path()))
        first = next(row for row in catalogue.releases if row["packageId"] == "ethos-suite")
        rows = [("2.4.0-RC1", "candidate", "en"), ("2.3.0.1", "release", "en"), ("2.3.0", "release", "en"), ("2.3.0", "release", "de"),
                ("2.2.0", "release", "en")]
        catalogue.releases = [dict(first, tag=f"release/{version}", version=version, channel=channel, language=language, published="2026-01-01T00:00:00Z",
                                   file=f"packages/ethos-suite/{version}_{language}.zip") for version, channel, language in rows]
        self.app = App(self.root, catalogue, first=False)
        self.app.store = CardStore(self.settings.name)

    def tearDown(self):
        if hasattr(self, "root"):
            for pending in self.root.tk.splitlist(self.root.tk.call("after", "info")):
                self.root.after_cancel(pending)
            self.root.destroy()

    def row(self):
        return next(row for row in self.app.rows if row.policy["id"] == "ethos-suite")

    def card(self, *installed):
        self.app.info = {"system": "Ethos", "board": "", "firmware": "", "packages": {"ethos-suite": installed} if installed else {}}
        self.row().forget()
        self.app.render()

    def shown(self):
        row = self.row()
        note = row.note.get() if row.note_label.winfo_manager() else ""
        return row.status.get(), note, row.selected()["version"], row.selected()["language"], row.checked.get()

    def test_the_newest_version_is_preselected_and_the_row_says_how_the_card_stands(self):
        for installed, status, note, version, language, ticked in (
                (("2.3.0", "en"), t("packages.updateAvailable", installed="2.3.0", version="2.3.0.1"), "", "2.3.0.1", "en", True),
                (("2.3.0.1", "en"), t("packages.upToDate", version="2.3.0.1"), "", "2.3.0.1", "en", True),
                (("2.5.0", "en"), t("packages.installed", version="2.5.0"), t("packages.noteNewer"), "2.3.0.1", "en", False),
                (("2.3.0-master-0123456789ab", "en"), t("packages.installed", version="2.3.0-master-0123456789ab"),
                 t("packages.noteIncomparable"), "2.3.0.1", "en", False),
                (("unknown", "en"), t("packages.notReadable"), "", "2.3.0.1", "en", True),
                (("2.3.0", "de"), t("packages.upToDate", version="2.3.0"), t("packages.noteElsewhere", version="2.3.0.1", language="de"),
                 "2.3.0", "de", True),
                (("2.3.0", "fr"), t("packages.installed", version="2.3.0"), t("packages.noteLanguage", version="2.3.0.1", language="fr"), "2.3.0.1", "en", False),
                ((), t("packages.notInstalled"), "", "2.3.0.1", "en", False)):
            with self.subTest(installed=installed):
                self.card(*installed)
                self.assertEqual(self.shown(), (status, note, version, language, ticked))
                self.assertEqual(str(self.row().status_label["style"]), "Update.TLabel" if status.startswith("Update") else "Muted.TLabel")

    def test_a_package_that_could_not_be_read_in_full_is_not_ticked(self):
        self.card("2.3.0.1", "en")
        self.app.info["uncertain"] = {"ethos-suite"}
        self.app.render()
        self.assertEqual(self.shown(), (t("packages.installed", version="2.3.0.1"), t("packages.noteUncertain"), "2.3.0.1", "en", False))

    def test_only_a_choice_by_hand_outlives_a_redraw(self):
        self.card("2.2.0", "en")
        self.app.catalog.releases = [row for row in self.app.catalog.releases if row["version"] != "2.3.0.1"] + [
            dict(self.app.catalog.releases[0], tag="release/2.3.2", version="2.3.2", channel="release", file="packages/ethos-suite/2.3.2_en.zip")]
        self.app.render()
        self.assertEqual(self.shown()[2], "2.3.2", "a catalogue read again brings its newest version")
        self.row().versions.set("2.3.0")
        self.row().versions.event_generate("<<ComboboxSelected>>")
        self.app.render()
        self.assertEqual(self.shown()[2], "2.3.0")
        self.assertEqual(self.shown()[0], t("packages.updateAvailable", installed="2.2.0", version="2.3.2"))
        self.card("2.2.0", "en")
        self.assertEqual(self.shown()[2], "2.3.2", "another card goes back to the rule")

    def choose(self, version):
        self.row().versions.set(version)
        self.row().versions.event_generate("<<ComboboxSelected>>")

    def include_test(self, on):
        self.app.include_test.set(on)
        self.app.render()

    def test_a_tick_goes_with_the_version_it_was_given_for(self):
        self.include_test(True)
        self.card("2.3.5", "en")
        self.choose("2.4.0-RC1 (release candidate)")
        self.assertTrue(self.row().checked.get())
        self.include_test(False)
        self.assertEqual((self.shown()[2], self.shown()[4]), ("2.3.0.1", False), "no older version takes over the tick")
        self.card("2.3.0", "en")
        self.include_test(True)
        self.choose("2.4.0-RC1 (release candidate)")
        self.include_test(False)
        self.assertEqual((self.shown()[2], self.shown()[4]), ("2.3.0.1", True), "an update keeps it")

    def test_a_row_that_was_empty_starts_over(self):
        releases = self.app.catalog.releases
        self.app.catalog.releases = [dict(releases[0], tag=f"release/{v}", version=v, file=v) for v in ("2.4.0-RC1", "2.4.0-RC2")]
        self.include_test(True)
        self.card("2.3.0", "en")
        self.choose("2.4.0-RC1 (release candidate)")
        self.include_test(False)
        self.assertFalse(self.row().checked.get())
        self.include_test(True)
        self.assertEqual((self.shown()[2], self.shown()[4]), ("2.4.0-RC2", True))

    def test_a_development_build_that_was_only_shown_gives_way_to_a_release(self):
        releases, self.app.catalog.releases = self.app.catalog.releases, []
        self.app.language_lists = {("ethos-suite", "a" * 40): ("en",)}  # nothing is looked up
        self.app.development = {"ethos-suite": [(Branch("master", "a" * 40), None)]}
        self.include_test(True)
        self.card("2.3.0", "en")
        self.app.catalog.releases = releases
        self.app.render()
        self.assertEqual((self.shown()[2], self.shown()[4]), ("2.3.0.1", True))
        self.choose(next(iter(self.row().development)))
        self.app.render()
        self.assertIsNotNone(self.row().selected_branch(), "chosen by hand it stays")
        self.assertTrue(self.row().checked.get())

    def test_a_tick_does_not_pass_to_another_development_build_or_language(self):
        self.app.catalog.releases = []
        master, other = (Branch("master", "a" * 40), None), (Branch("other", "b" * 40), None)
        self.app.development = {"ethos-suite": [master]}
        languages = self.app.language_lists = {("ethos-suite", "a" * 40): ("en", "de"), ("ethos-suite", "b" * 40): ("en",)}
        self.include_test(True)
        self.card("2.3.0", "de")
        self.row().check.invoke()
        self.app.render()
        self.assertTrue(self.row().checked.get(), "ticked by the pilot it stays")
        self.app.development = {"ethos-suite": [other]}
        self.app.render()
        self.assertFalse(self.row().checked.get(), "another branch")
        self.app.development = {"ethos-suite": [master]}
        self.card("2.3.0", "de")
        self.choose(next(iter(self.row().development)))
        self.assertEqual((self.row().languages.get(), self.row().checked.get()), ("de", True))
        languages[("ethos-suite", "a" * 40)] = ("en",)
        self.app.render()
        self.assertEqual((self.row().languages.get(), self.row().checked.get()), ("en", False), "another language")

    def test_a_tick_does_not_pass_to_a_language_that_arrives_later(self):
        self.app.development = {"ethos-suite": [(Branch("master", "a" * 40), None)]}
        self.app.language_lists = {("ethos-suite", "a" * 40): None}
        self.include_test(True)
        self.card("2.3.0", "de")
        self.choose(next(iter(self.row().development)))
        self.assertTrue(self.row().checked.get())
        self.app.language_lists[("ethos-suite", "a" * 40)] = ("en",)
        self.row().change_version()
        self.assertEqual((self.row().languages.get(), self.row().checked.get()), ("en", False), "the card is in German")
        self.app.language_lists[("ethos-suite", "a" * 40)] = ("en", "de")
        self.app.render()
        self.assertEqual(self.row().languages.get(), "de", "a language that was only shown is no choice")

    def test_a_tick_for_a_build_does_not_pass_to_another_one_without_the_package_on_the_card(self):
        self.app.catalog.releases = []
        self.app.language_lists = {("ethos-suite", "a" * 40): ("en",), ("ethos-suite", "b" * 40): ("en",)}
        self.app.development = {"ethos-suite": [(Branch("master", "a" * 40), None)]}
        self.include_test(True)
        self.card()
        self.choose(next(iter(self.row().development)))
        self.assertTrue(self.row().checked.get())
        self.app.development = {"ethos-suite": [(Branch("other", "b" * 40), None)]}
        self.app.render()
        self.assertFalse(self.row().checked.get())

    def test_a_tick_does_not_pass_to_another_language_without_the_package_on_the_card(self):
        self.card()
        self.choose("2.3.0")
        self.row().languages.set("de")
        self.row().languages.event_generate("<<ComboboxSelected>>")
        self.assertTrue(self.row().checked.get())
        self.app.catalog.releases = [row for row in self.app.catalog.releases if row["language"] == "en"]
        self.app.render()
        self.assertEqual(self.shown()[3:], ("en", False))

    def test_a_tick_stays_while_the_languages_of_a_build_are_looked_up(self):
        self.app.development = {"ethos-suite": [(Branch("master", "a" * 40), None)]}
        self.app.language_lists = {("ethos-suite", "a" * 40): None}
        self.include_test(True)
        self.card("2.3.0", "de")
        self.choose(next(iter(self.row().development)))
        self.app.language_lists[("ethos-suite", "a" * 40)] = ("en", "de")
        self.row().change_version()  # what the window does when they arrive
        self.app.render()
        self.assertEqual((self.row().languages.get(), self.row().checked.get()), ("de", True))

    def test_a_development_build_never_replaces_an_installed_version_by_itself(self):
        self.app.catalog.releases = []
        self.app.language_lists = {("ethos-suite", "a" * 40): ("en",)}  # nothing is looked up
        self.app.development = {"ethos-suite": [(Branch("master", "a" * 40), None)]}
        self.app.include_test.set(True)
        self.card("2.3.0", "en")
        self.assertEqual(list(self.row().development), [self.row().versions.get()], "nothing else is offered")
        self.assertFalse(self.row().checked.get())
        self.assertEqual(self.row().note.get(), t("packages.noteIncomparable"))

    def test_a_test_version_beside_an_up_to_date_release_is_only_named(self):
        self.card("2.3.0.1", "en")
        self.app.include_test.set(True)
        self.app.render()
        self.assertEqual(self.shown(), (t("packages.upToDate", version="2.3.0.1"),
                                        t("packages.noteTest", version="2.4.0-RC1 (release candidate)"), "2.3.0.1", "en", True))


if __name__ == "__main__":
    unittest.main(verbosity=2)
