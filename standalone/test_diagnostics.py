"""The desktop app's debug log: the same switch, waiting notices and step lines as the web page
(src/trace.ts, test/trace.mjs)."""
import gc
from pathlib import Path
import re
import tempfile
import time
import tkinter as tk
import unittest
from unittest.mock import patch

import diagnostics
import i18n
from app import App, catalogue_path
from core import CardStore, Catalogue, Installer, local_release
from self_test import EDGE_CARD, LUA, archive, populate


class Steps(unittest.TestCase):
    def setUp(self):
        self.lines = []
        diagnostics.set_sink(self.lines.append)

    def tearDown(self):
        diagnostics.set_sink(None)
        diagnostics.set_verbose(False)
        diagnostics.set_slow_thresholds(5.0, 10.0)

    def test_a_step_that_does_not_return_is_named_while_it_is_still_running(self):
        diagnostics.set_slow_thresholds(0.05, 0.1)

        def slow():
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline and sum(line.startswith("Still waiting: read RADIO/radio.yml") for line in self.lines) < 2:
                time.sleep(0.02)
        diagnostics.traced("read RADIO/radio.yml", slow)
        waiting = [line for line in self.lines if line.startswith("Still waiting: read RADIO/radio.yml")]
        self.assertGreaterEqual(len(waiting), 2, self.lines)
        self.assertRegex(waiting[0], r"^Still waiting: read RADIO/radio\.yml \(\d+ s\)$")

    def test_a_quick_step_writes_nothing_unless_the_debug_log_is_on(self):
        diagnostics.traced("list SCRIPTS", lambda: 1)
        self.assertEqual(self.lines, [])
        diagnostics.set_verbose(True)
        self.assertEqual(diagnostics.traced("list SCRIPTS", lambda: 1), 1)
        self.assertRegex(self.lines[0], r"^list SCRIPTS \| \d+ ms$")

    def test_a_failed_step_keeps_its_error_and_names_it(self):
        diagnostics.set_verbose(True)

        def missing():
            raise FileNotFoundError("gone")

        def denied():
            raise PermissionError("denied")
        with self.assertRaises(FileNotFoundError):
            diagnostics.traced("read x", missing)
        with self.assertRaises(PermissionError):
            diagnostics.traced("write x", denied)
        self.assertRegex(self.lines[0], r"^read x \| not there after \d+ ms$")
        self.assertRegex(self.lines[1], r"^write x \| failed after \d+ ms: denied$")

    def test_an_installation_names_every_step_with_its_file_or_count(self):
        catalogue = Catalogue(catalogue_path())
        data = archive(dict(LUA, **{"SCRIPTS/GR/gr.lua": 'luaVersion = "1.0.0"'}))
        with tempfile.TemporaryDirectory() as directory:
            populate(Path(directory), EDGE_CARD)
            diagnostics.set_verbose(True)
            Installer(catalogue.policies, CardStore(directory)).install(local_release("lua-scripts", "fixture.zip", data, "1.0.0"), data)
        log = "\n".join(self.lines)
        for pattern in (r"^Install lua-scripts 1\.0\.0 \(fixture\.zip, \d+ bytes\)$", r"^checking the card \| \d+ ms$",
                        r"^read RADIO/radio\.yml \| \d+ ms$", r"^Unpacked \d+ files; package layout checked \(lua-scripts\)$",
                        r"^Archive: \d+ files, 1 protected left out; SHA-256 and size match$", r"^Unchanged: \d+ of \d+ files$",
                        r"^Journal: phase staging \(\d+ files\)$", r"^stage SCRIPTS/GR/gr\.lua: written \(\d+ bytes\)$",
                        r"^Staging package: \d+ files \| \d+ ms$", r"^Space check: \d+ bytes needed",
                        r"^Journal: phase applying", r"^remove obsolete SCRIPTS/GR/old\.lua$", r"^place SCRIPTS/GR/gr\.lua: moved$",
                        r"^restore entry SCRIPTS/TOOLS/gr\.lua: copied$", r"^Verifying installation: \d+ files \| \d+ ms$",
                        r"^Journal: phase complete", r"^Cleanup: \d+ temporary files$"):
            self.assertRegex(log, re.compile(pattern, re.M))
        self.assertNotIn("pilot settings", log, "no file contents")


class DebugSwitch(unittest.TestCase):
    def setUp(self):
        try:
            self.root = tk.Tk()
        except tk.TclError as error:
            self.skipTest(f"no display: {error}")
        self.root.withdraw()
        self.settings = tempfile.TemporaryDirectory()
        self.patches = [patch.object(i18n, "settings_path", lambda: Path(self.settings.name) / "settings.json"),
                        patch("tkinter.messagebox.showwarning"), patch("tkinter.messagebox.showerror")]
        for item in self.patches:
            item.start()
        i18n.load("en", remember=True)
        self.app = App(self.root, Catalogue(catalogue_path()), first=False)

    def tearDown(self):
        if hasattr(self, "root"):
            self.root.destroy()
            del self.app, self.root
            gc.collect()
            for item in reversed(self.patches):
                item.stop()
            diagnostics.set_verbose(False)
            i18n.load("en")
            self.settings.cleanup()

    def test_off_by_default_remembered_and_labelled(self):
        self.assertFalse(self.app.debug_log.get())
        self.assertFalse(diagnostics.is_verbose())
        self.assertEqual(str(self.app.debug_toggle["text"]), "Debug log: record every step in detail (for a problem report)")
        self.app.debug_log.set(True)
        self.app.toggle_debug()
        self.assertTrue(diagnostics.is_verbose())
        self.assertIs(i18n.setting("debugLog"), True)
        self.assertEqual(i18n.setting("language"), "en", "the other settings are kept")
        self.assertIn("Debug log on", self.app.log.get("1.0", "end"))
        for widget in self.root.winfo_children():
            widget.destroy()
        self.app = App(self.root, Catalogue(catalogue_path()), first=False)
        self.assertTrue(self.app.debug_log.get(), "remembered in the settings file")
        self.assertTrue(diagnostics.is_verbose())

    def test_step_lines_reach_the_activity_log(self):
        self.app.debug_log.set(True)
        self.app.toggle_debug()
        diagnostics.debug("Journal: phase staging (3 files)")
        deadline = time.monotonic() + 2
        while "Journal: phase staging" not in self.app.log.get("1.0", "end") and time.monotonic() < deadline:
            self.app.poll()
            self.root.update()
            time.sleep(0.02)
        self.assertIn("Journal: phase staging (3 files)", self.app.log.get("1.0", "end"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
