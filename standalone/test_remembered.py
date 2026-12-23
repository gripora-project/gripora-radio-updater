"""What the desktop app remembers between starts, and the activity log that is closed until needed."""
from pathlib import Path
import tempfile
import tkinter as tk
import unittest
from unittest.mock import patch

import i18n
from app import App, catalogue_path
from core import CardStore, Catalogue, recognise
from development import Branch
from self_test import ETHOS_CARD, populate, with_snapshots


class Remembered(unittest.TestCase):
    def setUp(self):
        try:
            self.root = tk.Tk()
        except tk.TclError as error:
            self.skipTest(f"no display: {error}")
        self.root.withdraw()
        self.settings = tempfile.TemporaryDirectory()
        saved = patch.object(i18n, "settings_path", lambda: Path(self.settings.name) / "settings.json")
        saved.start()
        self.addCleanup(self.settings.cleanup)
        self.addCleanup(saved.stop)
        self.errors = []
        dialog = patch("app.messagebox.showerror", lambda _title, message, **_: self.errors.append(message))
        dialog.start()
        self.addCleanup(dialog.stop)
        i18n.load("en")
        i18n.store_setting("systemTab", "Ethos")  # the rows of the Ethos suite, which has languages
        self.catalogue = with_snapshots(Catalogue(catalogue_path()))
        # Two languages of one release, whatever the generated catalogue holds.
        first = next(row for row in self.catalogue.releases if row["packageId"] == "ethos-suite")
        self.catalogue.releases = [dict(first, tag="release/9.0.0", version="9.0.0", channel="release", language=language,
                                        file=f"packages/ethos-suite/{language}.zip") for language in ("en", "de")]
        self.app = App(self.root, self.catalogue, first=False)

    def tearDown(self):
        if hasattr(self, "root"):
            for pending in self.root.tk.splitlist(self.root.tk.call("after", "info")):
                self.root.after_cancel(pending)
            self.root.destroy()

    def restart(self):
        for widget in self.root.winfo_children():
            widget.destroy()
        self.app = App(self.root, self.catalogue, first=False)

    def row(self):
        return next(row for row in self.app.rows if row.policy["id"] == "ethos-suite")

    def test_include_test_versions_is_remembered(self):
        self.assertFalse(self.app.include_test.get())
        with patch.object(self.app, "discover_development"):
            self.app.test_toggle.invoke()
        self.restart()
        self.assertTrue(self.app.include_test.get())
        self.app.test_toggle.invoke()
        self.restart()
        self.assertFalse(self.app.include_test.get())

    def test_a_choice_by_hand_ticks_the_package_and_the_reason_stands_beside_the_grey_button(self):
        reason = lambda: self.app.install_reason["text"]
        choose = lambda box, value: (box.set(value), box.event_generate("<<ComboboxSelected>>"))
        self.assertEqual(reason(), "Choose the radio card first.")
        choose(self.row().languages, "de")
        self.assertFalse(self.row().checked.get(), "without a card nothing is ticked")
        with tempfile.TemporaryDirectory() as card:
            populate(Path(card), ETHOS_CARD)
            self.app.store = CardStore(card)
            self.app.info = dict(recognise(self.app.store), packages={})
            self.row().forget()
            self.app.render()
            self.assertFalse(self.row().checked.get(), "a remembered language ticks nothing")
            self.assertEqual((reason(), str(self.app.install_button["state"])), ("Tick a package first.", "disabled"))
            for box in (self.row().versions, self.row().languages):
                choose(box, box.get())
                self.assertTrue(self.row().checked.get())
                self.row().check.invoke()
                self.app.render()
                self.assertFalse(self.row().checked.get(), "a tick taken away stays away on a redraw")
            choose(self.row().versions, self.row().versions.get())
            with patch.object(self.app.catalog, "downloadable", return_value=True):
                self.app.availability()
                self.assertEqual((reason(), str(self.app.install_button["state"])), ("", "normal"))
            with patch.object(self.app.catalog, "downloadable", return_value=False):
                self.app.availability()
                self.assertEqual((reason(), str(self.app.install_button["state"])), ("The ticked version is not available right now.", "disabled"))
            self.app.pending = {"phase": "staging"}
            self.app.availability()
            self.assertEqual(reason(), "An installation was interrupted. Resume or cancel it first.")
            self.app.pending = None
            self.app.choose_tab("EdgeTX")
            self.app.availability()
            self.assertEqual(reason(), "The card is an Ethos card. Open the Ethos tab.")

    def test_a_development_build_chosen_by_hand_ticks_the_package(self):
        with tempfile.TemporaryDirectory() as card:
            populate(Path(card), ETHOS_CARD)
            self.app.store = CardStore(card)
            self.app.info = dict(recognise(self.app.store), packages={})
            self.app.development = {"ethos-suite": [(Branch("master", "a" * 40), None)]}
            self.app.language_lists = {("ethos-suite", "a" * 40): ("en",)}
            self.app.include_test.set(True)
            self.app.render()
            row = self.row()
            self.assertFalse(row.checked.get())
            row.versions.set(next(iter(row.development)))
            row.versions.event_generate("<<ComboboxSelected>>")
            self.assertTrue(row.checked.get())
            self.assertEqual(str(self.app.install_button["state"]), "normal")

    def test_a_development_build_starts_in_the_language_chosen_before(self):
        self.app.development = {"ethos-suite": [(Branch("master", "a" * 40), None)]}
        self.app.language_lists = {("ethos-suite", "a" * 40): ("de", "en", "fr")}
        self.app.include_test.set(True)

        def opened(installed=None, by_hand=None):
            """The language of the development build, chosen in a fresh window after `by_hand` for the release."""
            row = self.row()
            row.forget()
            self.app.info = {"system": "Ethos", "board": "", "firmware": "", "packages": {"ethos-suite": installed} if installed else {}}
            row.load(self.catalogue.releases, installed, True, True)
            if by_hand:
                row.languages.set(by_hand)
                row.languages.event_generate("<<ComboboxSelected>>")
            row.versions.set(next(iter(row.development)))
            row.versions.event_generate("<<ComboboxSelected>>")
            return row.languages.get()
        i18n.store_setting("packageLanguages", {"ethos-suite": "fr"})
        self.assertEqual(opened(), "fr", "the releases have no French")
        self.assertEqual(opened(installed=("8.0.0", "en")), "en", "the card's language wins")
        self.assertEqual(opened(installed=("8.0.0", "en"), by_hand="de"), "de", "a choice made now wins over the card")

    def test_a_language_chosen_by_hand_is_remembered_and_the_card_wins(self):
        self.assertEqual(self.row().selected()["language"], "en")
        self.assertIsNone(i18n.setting("packageLanguages"), "nothing is stored before the pilot chooses")
        self.row().languages.set("de")
        self.row().languages.event_generate("<<ComboboxSelected>>")
        self.assertEqual(i18n.setting("packageLanguages"), {"ethos-suite": "de"})
        self.restart()
        self.assertEqual(self.row().selected()["language"], "de")
        with tempfile.TemporaryDirectory() as card:
            populate(Path(card), ETHOS_CARD)
            self.app.store = CardStore(card)
            self.app.info = dict(recognise(self.app.store), packages={"ethos-suite": ("8.0.0", "en")})
            self.row().forget()
            self.app.render()
            self.assertEqual(self.row().selected()["language"], "en", "the card's language wins")
            self.app.store = None
        self.assertEqual(i18n.setting("packageLanguages"), {"ethos-suite": "de"}, "and does not replace the pilot's choice")

    def test_the_log_is_closed_until_the_pilot_opens_it_or_an_error_does(self):
        self.assertFalse(self.app.log_body.winfo_manager())
        self.app.log_line("written while closed")
        self.app.log_toggle.invoke()
        self.assertTrue(self.app.log_body.winfo_manager())
        self.assertIn("written while closed", self.app.log.get("1.0", "end"))
        self.app.log_toggle.invoke()
        self.assertFalse(self.app.log_body.winfo_manager())
        self.app.events.put(("error", "the card is gone"))
        self.app.poll()
        self.assertEqual(self.errors, ["the card is gone"])
        self.assertTrue(self.app.log_body.winfo_manager(), "an error opens it")


if __name__ == "__main__":
    unittest.main(verbosity=2)
