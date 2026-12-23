"""The status of the running action, right below the tabs, with Cancel: the same as on the web page."""
from pathlib import Path
import tempfile
import threading
import tkinter as tk
import unittest
from unittest.mock import patch

import i18n
from app import App, catalogue_path
from core import Cancelled, CardStore, Catalogue, local_release, recognise
from development_ui import DevelopmentDialog
from self_test import EDGE_CARD, LUA, archive, populate


class ActionBar(unittest.TestCase):
    def setUp(self):
        try:
            self.root = tk.Tk()
        except tk.TclError as error:
            self.skipTest(f"no display: {error}")
        self.settings = tempfile.TemporaryDirectory()
        self.saved = patch.object(i18n, "settings_path", lambda: Path(self.settings.name) / "settings.json")
        self.saved.start()
        # An error dialog would wait for a click; a test that raises one fails on its text instead.
        self.errors = []
        self.dialog = patch("app.messagebox.showerror", lambda _title, message, **_: self.errors.append(message))
        self.dialog.start()
        i18n.load("en")
        self.card = tempfile.TemporaryDirectory()
        populate(Path(self.card.name), EDGE_CARD)
        # Without the start-up lookups (first=False), only the event queue is polled.
        self.app = App(self.root, Catalogue(catalogue_path()), first=False)
        self.root.after(10, self.app.poll)
        self.app.store = CardStore(self.card.name)
        self.app.info = recognise(self.app.store)
        self.app.render()
        self.root.geometry("1100x880")
        self.root.update()

    def tearDown(self):
        if hasattr(self, "root"):
            for pending in self.root.tk.splitlist(self.root.tk.call("after", "info")):
                self.root.after_cancel(pending)
            self.root.destroy()
            self.card.cleanup()
            i18n.load("en")
            self.saved.stop()
            self.dialog.stop()
            self.settings.cleanup()

    def wait(self, condition, seconds=10):
        """Runs the window's event loop until the condition holds."""
        done = [False]
        self.root.after(int(seconds * 1000), lambda: done.__setitem__(0, True))
        while not condition():
            self.assertFalse(done[0], "timed out")
            self.root.update()

    def test_the_status_is_right_below_the_tab_rows_and_above_the_scrolling_page(self):
        bottom = lambda widget: widget.winfo_rooty() + widget.winfo_height()
        source_row = self.app.source_buttons["download"].master
        self.assertGreaterEqual(self.app.progress.winfo_rooty(), bottom(source_row))
        self.assertLessEqual(bottom(self.app.progress), self.app.page_layout.winfo_rooty())
        self.assertEqual(self.app.status.get(), "Ready.")

    def test_cancel_is_offered_while_an_action_on_the_card_runs_and_sets_its_stop(self):
        release = threading.Event()
        stop = threading.Event()
        self.app.worker(lambda: release.wait(10), stop=stop)
        self.root.update()
        self.assertTrue(self.app.stop_button.winfo_ismapped())
        self.assertEqual(str(self.app.stop_button["state"]), "normal")
        self.assertEqual({str(button["state"]) for button in self.app.tab_buttons.values()}, {"disabled"})
        self.app.stop_button.invoke()
        self.assertTrue(stop.is_set())
        self.assertEqual(str(self.app.stop_button["state"]), "disabled")
        self.assertEqual(self.app.status.get(), "Cancelling after the current file…")
        release.set()
        self.wait(lambda: not self.app.busy)
        self.root.update()
        self.assertFalse(self.app.stop_button.winfo_manager())

    def test_other_actions_have_no_cancel(self):
        release = threading.Event()
        self.app.worker(lambda: release.wait(10))
        self.root.update()
        self.assertFalse(self.app.stop_button.winfo_manager())
        release.set()
        self.wait(lambda: not self.app.busy)

    def test_a_cancelled_action_says_where_and_what_to_do(self):
        def stopped(written):
            def action():
                raise Cancelled("Staging package", written)
            return action
        for written, message in ((True, "Cancelled after the current file. The installation is not finished: Resume installation finishes it."),
                                 (False, "Cancelled. Nothing was written to the card.")):
            with self.subTest(written=written):
                self.app.worker(stopped(written), stop=threading.Event())
                self.wait(lambda: not self.app.busy)
                self.assertEqual(self.app.status.get(), message)
                log = self.app.log.get("1.0", "end")
                self.assertIn("Cancelled by the user: Staging package", log)
                self.assertIn(message, log)

    def test_a_long_status_leaves_cancel_its_place(self):
        self.root.geometry("900x700")
        gate = threading.Event()
        self.app.worker(lambda: gate.wait(10), stop=threading.Event())
        self.app.status.set("Staging package (7/2009) — " + "SCRIPTS/GR/app/pages/airplane_setup/gfx/light/" * 4)
        self.root.update()
        button, line = self.app.stop_button, self.app.stop_button.master
        self.assertTrue(button.winfo_ismapped())
        self.assertGreaterEqual(button.winfo_width(), button.winfo_reqwidth())
        self.assertLessEqual(button.winfo_x() + button.winfo_width(), line.winfo_width())
        gate.set()
        self.wait(lambda: not self.app.busy)

    def test_the_branch_window_has_its_own_cancel_while_a_build_is_installed(self):
        with patch.object(DevelopmentDialog, "load_branches", lambda _self: None):
            self.app.open_development()
        dialog = self.app.development_dialog
        gate = threading.Event()
        self.app.worker(lambda: gate.wait(10))  # the download and build
        for _ in range(3):
            dialog.availability()
        self.assertFalse(dialog.stop_button.winfo_manager())
        gate.set()
        self.wait(lambda: not self.app.busy)
        gate.clear()
        stop = threading.Event()
        self.app.worker(lambda: gate.wait(10), stop=stop)  # the install
        dialog.availability()
        self.root.update()
        self.assertTrue(dialog.stop_button.winfo_ismapped())
        dialog.stop_button.invoke()
        self.assertTrue(stop.is_set())
        gate.set()
        self.wait(lambda: not self.app.busy)
        dialog.availability()
        self.assertFalse(dialog.stop_button.winfo_manager())
        dialog.close()

    def test_a_cancel_while_the_second_package_is_staged_names_both(self):
        def action():
            self.app.events.put(("installed", "lua-scripts"))
            raise Cancelled("Staging package", True)
        self.app.worker(action, stop=threading.Event())
        self.wait(lambda: not self.app.busy)
        self.assertEqual(self.app.status.get(), "Cancelled after the current file. 1 package(s) were installed before; "
                         "the next one is not finished: Resume installation finishes it.")

    def test_a_cancel_after_the_first_of_two_packages_does_not_say_nothing_was_written(self):
        def action():
            self.app.events.put(("installed", "lua-scripts"))
            raise Cancelled("Checking the card", False)
        self.app.worker(action, stop=threading.Event())
        self.wait(lambda: not self.app.busy)
        self.assertEqual(self.app.status.get(), "Cancelled. 1 package(s) were installed before; nothing of the next one was written.")

    def test_the_card_is_not_read_while_the_next_step_writes_to_it(self):
        """The install starts from the download's callback; reading the card then met a half-made
        GRUPDATE folder and dropped the card."""
        gate, during, reads = threading.Event(), [], []

        def read(store, *_):
            reads.append(self.app.busy)
            return recognise(store)

        def second_step(_result):
            self.app.worker(lambda: gate.wait(10), stop=threading.Event())
        with patch("app.recognise", read):
            self.app.worker(lambda: None, second_step)
            self.wait(lambda: self.app.stop is not None)
            for _ in range(20):
                self.root.update()
            during = list(reads)
            gate.set()
            self.wait(lambda: not self.app.busy)
        self.assertEqual(during, [], "not read while the second step runs")
        self.assertEqual(reads, [False], "read once, after it")

    def test_the_status_says_the_card_is_being_checked(self):
        seen = []
        trace = self.app.status.trace_add("write", lambda *_: seen.append(self.app.status.get()))
        data = archive(LUA)
        installer = self.app.installer()
        self.app.worker(lambda: installer.policy(local_release("lua-scripts", "local.zip", data)), stop=installer.stop)
        self.wait(lambda: not self.app.busy)
        self.app.status.trace_remove("write", trace)
        self.assertEqual(self.errors, [])
        self.assertIn("Checking the card…", seen)
        self.assertNotIn("Ready.", seen)


if __name__ == "__main__":
    unittest.main(verbosity=2)
