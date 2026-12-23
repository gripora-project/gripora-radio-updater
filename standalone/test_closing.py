"""Closing the window during an installation: the pilot is asked, the installation stops after the
current file as with Cancel, and only then the window goes."""
import errno
import gc
from pathlib import Path
import tempfile
import threading
import time
import tkinter as tk
import unittest
from unittest.mock import patch

import i18n
from app import App, catalogue_path
from card_fault import may_be_card_fault
from core import CardStore, Catalogue, Installer, SourceMissing, local_release, recognise
from self_test import EDGE_CARD, LUA, archive, populate


class SlowStore(CardStore):
    """Holds the first staged file until the test lets it go."""
    def __init__(self, root):
        super().__init__(root)
        self.reached, self.go = threading.Event(), threading.Event()

    def write(self, path, data):
        if path.startswith("GRUPDATE/staging/"):
            self.reached.set()
            self.go.wait(10)
        super().write(path, data)


class Closing(unittest.TestCase):
    def setUp(self):
        try:
            self.root = tk.Tk()
        except tk.TclError as error:
            self.skipTest(f"no display: {error}")
        self.gone = False
        self.root.withdraw()
        self.settings, self.card = tempfile.TemporaryDirectory(), tempfile.TemporaryDirectory()
        self.addCleanup(self.settings.cleanup)
        self.addCleanup(self.card.cleanup)
        self.questions, self.answer, self.errors, self.told = [], False, [], []
        for target, replacement in ((("app.messagebox.askyesno"), self.ask), ("app.messagebox.showerror", lambda _t, text, **_: self.errors.append(text)),
                                    ("app.messagebox.showinfo", lambda _t, text, **_: self.told.append(text))):
            patched = patch(target, replacement)
            patched.start()
            self.addCleanup(patched.stop)
        saved = patch.object(i18n, "settings_path", lambda: Path(self.settings.name) / "settings.json")
        saved.start()
        self.addCleanup(saved.stop)
        i18n.load("en")
        populate(Path(self.card.name), EDGE_CARD)
        self.app = App(self.root, Catalogue(catalogue_path()), first=False)
        self.root.after(10, self.app.poll)
        self.store = self.app.store = SlowStore(self.card.name)
        self.app.info = recognise(self.store)
        self.root.bind("<Destroy>", lambda event: event.widget is self.root and setattr(self, "gone", True))

    def tearDown(self):
        if hasattr(self, "root") and not self.gone:
            for pending in self.root.tk.splitlist(self.root.tk.call("after", "info")):
                self.root.after_cancel(pending)
            self.root.destroy()
        self.app = None
        gc.collect()  # here and not in the thread of a later test: Tk objects may only go in this one

    def ask(self, _title, text, **_):
        self.questions.append(text)
        return self.answer

    def wait(self, condition):
        deadline = time.monotonic() + 10
        while not condition():
            self.assertLess(time.monotonic(), deadline, "timed out")
            if not self.gone:
                self.root.update()
            time.sleep(0.005)

    def install(self):
        data = self.data = archive(LUA)
        installer = self.app.installer()
        self.app.worker(lambda: installer.install(local_release("lua-scripts", "local.zip", data), data), stop=installer.stop)
        self.wait(self.store.reached.is_set)

    def test_no_goes_on_installing(self):
        self.install()
        self.app.close()
        self.assertEqual(len(self.questions), 1)
        self.assertIn("press Resume installation", self.questions[0])
        self.store.go.set()
        self.wait(lambda: not self.app.busy)
        self.assertFalse(self.gone)
        self.assertEqual(self.errors, [])
        self.assertIsNone(Installer(self.app.catalog.policies, self.store).pending(), "the installation finished")

    def test_yes_stops_after_the_current_file_and_then_closes(self):
        self.install()
        self.answer = True
        self.app.close()
        self.assertFalse(self.gone, "never while the file is being written")
        self.app.close()
        self.assertEqual(len(self.questions), 1, "asked once")
        self.store.go.set()
        self.wait(lambda: self.gone)
        store = CardStore(self.card.name)
        installer = Installer(self.app.catalog.policies, store)
        self.assertEqual(installer.pending()["phase"], "staging")
        installer.resume(self.data)
        self.assertIsNone(installer.pending())

    def test_before_the_first_write_the_question_says_so(self):
        gate = threading.Event()
        installer = self.app.installer()
        self.app.worker(lambda: gate.wait(10), stop=installer.stop)
        self.app.close()
        self.assertIn("Nothing of the current package has been written to the card yet.", self.questions[0])
        gate.set()
        self.wait(lambda: not self.app.busy)

    def test_closing_right_after_resume_or_discard_knows_the_card_holds_an_unfinished_installation(self):
        release = dict(local_release("lua-scripts", "local.zip", archive(LUA)))
        self.app.pending = dict(phase="applying", release=release)
        with patch.object(self.app, "confirm", return_value=True), patch.object(threading.Thread, "start"):
            self.answer = True
            for action, way in ((lambda: self.app.resume(False), "resume"), (self.app.cancel, "discard")):
                self.app.busy = False
                action()  # its thread has not run yet
                self.app.view.clear()
                self.app.view.begin("Lua Scripts", "1.0.0", way=way, journal="ready")
                self.app.close()
                self.app.stop.clear()
                self.app.closing = False
                self.assertIn("press Resume installation", self.questions[-1])
                self.assertNotIn("Nothing of the current package", self.questions[-1])
        self.assertIn("It stops after the current file.", self.questions[0])
        self.assertNotIn("after the current file", self.questions[1], "a discard runs to its end")
        self.assertIn("as soon as the prepared files are removed", self.app.status.get())
        self.assertEqual(self.app.view.state["text"], "The software on the card stays as it is.")
        self.assertEqual(len(self.questions), 2)
        self.app.busy = False

    def test_closing_while_a_discard_removes_files_says_that_it_runs_to_its_end(self):
        self.install()
        self.app.stop_action()
        self.store.go.set()
        self.wait(lambda: not self.app.busy)
        self.app.pending = Installer(self.app.catalog.policies, self.store).pending()
        self.assertEqual(self.app.pending["phase"], "staging")
        reached, go, remove = threading.Event(), threading.Event(), self.store.remove

        def slow_remove(*args, **options):
            reached.set()
            go.wait(10)
            return remove(*args, **options)
        with patch.object(self.store, "remove", slow_remove), patch.object(self.app, "confirm", return_value=True):
            self.app.cancel()
            self.wait(reached.is_set)
            self.answer = True
            self.app.close()
            question, status, gone = self.questions[-1], self.app.status.get(), self.gone
            go.set()
            self.wait(lambda: self.gone)
        self.assertIn("The prepared files are being removed.", question)
        self.assertNotIn("Nothing of the current package", question)
        self.assertIn("as soon as the prepared files are removed", status)
        self.assertFalse(gone, "not before the files are removed")
        self.assertIsNone(Installer(self.app.catalog.policies, CardStore(self.card.name)).pending(), "the discard ran to its end")
        self.assertEqual(self.errors, [])

    def test_an_action_without_cancel_is_waited_for_and_an_idle_window_just_closes(self):
        gate = threading.Event()
        self.app.worker(lambda: gate.wait(10))
        self.app.close()
        self.assertEqual((self.questions, len(self.told), self.gone), ([], 1, False))
        gate.set()
        self.wait(lambda: not self.app.busy)
        self.app.close()
        self.assertTrue(self.gone)
        self.assertEqual(self.questions, [])

    def test_cmd_q_asks_the_same_question(self):
        with patch("app.sys.platform", "darwin"):
            for widget in self.root.winfo_children():
                widget.destroy()
            self.app = App(self.root, self.app.catalog, first=False)
        gate = threading.Event()
        self.app.worker(lambda: gate.wait(10), stop=threading.Event())
        self.root.tk.call("::tk::mac::Quit")
        self.assertEqual(len(self.questions), 1)
        self.assertFalse(self.gone)
        gate.set()
        self.root.after(1, self.app.poll)
        self.wait(lambda: not self.app.busy)

    def test_an_error_of_the_card_names_the_check_of_the_operating_system(self):
        def fail(error):
            def action():
                raise error
            self.errors.clear()
            self.app.worker(action, stop=threading.Event())
            self.wait(lambda: not self.app.busy)
            return self.errors[0]
        self.assertIn("have the operating system check it", fail(ValueError("File verification failed: SCRIPTS/GR/gr.lua")))
        self.assertEqual(fail(ValueError("Select the root of a EdgeTX radio card.")), "Select the root of a EdgeTX radio card.")

    def test_which_errors_point_to_the_card(self):
        store = CardStore(self.card.name)
        crc = OSError(errno.EACCES, "Data error")
        crc.winerror = 23
        for error, card in ((OSError(errno.EIO, "Input/output error"), True), (crc, True), (OSError(errno.ENOSPC, "No space left"), False)):
            self.assertFalse(may_be_card_fault(error), "the same error of a ZIP on the computer or of a download")
            with patch.object(store, "resolve", side_effect=error):
                for action in (lambda: store.read("a.lua"), lambda: store.write("a.lua", b"1"), lambda: store.list(""), lambda: store.walk_tree("GRUPDATE/staging")):
                    with self.assertRaises(OSError) as raised:
                        action()
                    self.assertIs(raised.exception, error)
                    self.assertEqual(may_be_card_fault(error), card)
        self.assertFalse(may_be_card_fault(SourceMissing("File verification failed: GRUPDATE/staging/a")))


if __name__ == "__main__":
    unittest.main(verbosity=2)
