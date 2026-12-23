"""The steps of an installation as the pilot sees them: the shared cases, the sentences about the card
against the card itself, and the window."""
from pathlib import Path
import json
import tempfile
import threading
import tkinter as tk
import unittest
from unittest.mock import patch

import i18n
from app import App, catalogue_path
from core import CardStore, Catalogue, Installer, local_release, recognise
from self_test import CATALOGUE, EDGE_CARD, ETHOS, ETHOS_CARD, SUITE, archive, populate, with_snapshots
from steps import Run, duration, end_state, grouped

FILES = sum(path != "SCRIPTS/GR/settings.lua" for path in SUITE)  # the pilot's settings are left out of a package
ENTRIES = 2  # SCRIPTS/TOOLS/gr.lua and SCRIPTS/FUNCTIONS/grbg.lua, written again on every installation
MARKS = {"open": "o", "running": ">", "done": "x", "failed": "!", "stopped": "-"}


def text(run):
    return " ".join(MARKS[step["state"]] + step["id"] + (f":{step['done']}/{step['total']}" if step["total"] else "") for step in run.steps)


class Shared(unittest.TestCase):
    def test_the_steps_follow_the_reported_events_the_same_in_both_apps(self):
        shared = json.loads(Path(__file__).resolve().parents[1].joinpath("test", "step-cases.json").read_text(encoding="utf-8"))
        for case in shared["cases"]:
            run = Run(**case["start"])
            for phase, done, total, journal, steps, state in case["events"]:
                run.observe(phase, done, total, journal)
                self.assertEqual((text(run), run.card_state()), (steps, state), f"{case['name']}: {phase}")
            self.assertEqual(run.changed and list(run.changed), case["changed"], case["name"])
            self.assertEqual(run.way, case["way"], case["name"])
        for pending, installed, began, expected, checked in shared["ends"]:
            self.assertEqual(end_state(pending, installed, began, checked), expected)
        for seconds, expected in shared["durations"]:
            self.assertEqual(duration(seconds), expected)
        for value, expected in shared["numbers"]:
            self.assertEqual(grouped(value, "."), expected)

    def test_a_report_without_a_journal_leaves_what_is_known(self):
        run = Run("resume", installed=True, journal="staging")
        run.observe("Building development package", 0, 1)
        self.assertEqual((run.journal, run.card_state()), ("staging", "unread"), "the phase read before the run may be an old one")
        self.assertEqual(text(run), ">build olocate oprepare oplace overify ofinish")


class OnTheCard(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        populate(self.root, EDGE_CARD)
        self.policies = Catalogue(CATALOGUE).policies
        self.data = archive(SUITE)
        self.release = local_release("lua-scripts", "x.zip", self.data)

    def files(self):
        return {path.relative_to(self.root).as_posix(): path.read_bytes() for path in self.root.rglob("*") if path.is_file()}

    def watched(self, run, action, broken=None):
        """Runs an action and holds every sentence about the card against the card at that event."""
        entry = self.root / "SCRIPTS/TOOLS/gr.lua"
        before, states, store = entry.read_bytes() if entry.exists() else None, [], CardStore(self.root)
        write = store.write

        def failing(path, *rest):
            if broken and broken(path):
                raise OSError("card gone")
            return write(path, *rest)
        store.write = failing

        def report(phase, done, total, _detail):
            run.observe(phase, done, total, installer.journal)
            state = run.card_state()
            states.append(state)
            path = self.root / "GRUPDATE/transaction.json"
            journal = json.loads(path.read_text(encoding="utf-8"))["phase"] if path.exists() else None
            if state == "untouched":
                self.assertIsNone(journal, phase)
            if state in ("untouched", "oldWorks", "notReplaced"):
                self.assertEqual(entry.read_bytes() if entry.exists() else None, before, f"{phase}: the old version is still complete")
            if journal == "applying":
                self.assertEqual(state, "incomplete", phase)
        installer = Installer(self.policies, store, report)
        error = None
        try:
            action(installer)
        except OSError as reason:
            error = reason
        return installer, list(dict.fromkeys(states)), error

    def test_what_the_display_says_about_the_card_is_true_of_the_card(self):
        run = Run("staged", installed=True)
        _, states, error = self.watched(run, lambda i: i.install(self.release, self.data), lambda path: path.startswith("GRUPDATE/staging/SCRIPTS/GR"))
        self.assertIsNotNone(error)
        self.assertEqual(states, ["untouched", "oldWorks"])
        run = Run("resume", installed=True, journal="staging")
        _, states, error = self.watched(run, lambda i: i.resume(self.data), lambda path: path.startswith("SCRIPTS/TOOLS/"))
        self.assertIsNotNone(error)
        self.assertEqual(states, ["oldWorks", "incomplete"])
        run.end("failed")
        self.assertEqual([step["id"] for step in run.steps if step["state"] == "failed"], ["finish"])
        run = Run("resume", journal="applying")
        installer, states, error = self.watched(run, lambda i: i.resume(None))
        self.assertIsNone(error)
        self.assertEqual(states, ["incomplete", "finished"])
        self.assertTrue(all(step["state"] == "done" for step in run.steps))
        self.assertIsNone(installer.counts, "a Resume does not know what the interrupted run found")
        self.assertEqual(installer.total, FILES)

    def test_the_summary_counts_what_the_installation_did_to_the_card(self):
        (self.root / "SCRIPTS/TOOLS/gr.luac").write_bytes(b"old bytecode")
        for again in (False, True):
            before = self.files()
            installer, _, error = self.watched(Run("staged", installed=True), lambda i: i.install(self.release, self.data))
            self.assertIsNone(error)
            after, counts = self.files(), installer.counts
            self.assertEqual(counts["added"], len(after.keys() - before.keys()))
            self.assertEqual(counts["removed"], len(before.keys() - after.keys()))
            self.assertEqual(counts["added"] + counts["replaced"] + counts["unchanged"], FILES)
            if again:
                self.assertEqual((counts["replaced"], counts["unchanged"]), (ENTRIES, FILES - ENTRIES), "only the entry files are written again")

    def test_a_finished_installation_whose_files_no_longer_check_out_is_not_called_in_place(self):
        run = Run("staged", installed=True)
        with patch.object(CardStore, "clear_tree", side_effect=OSError("card gone")):
            _, _, error = self.watched(run, lambda i: i.install(self.release, self.data))
        self.assertIsNotNone(error)
        journal = self.root / "GRUPDATE/transaction.json"
        self.assertEqual(json.loads(journal.read_text(encoding="utf-8"))["phase"], "complete")
        self.assertEqual(end_state("complete", True, True, run.checked), "end.finished", "checked by this run")
        name = next(path for path in SUITE if path.startswith("SCRIPTS/GR/lib/"))
        (self.root / name).write_bytes(b"damaged")
        run, seen = Run("resume", installed=True, journal="complete"), []
        installer = Installer(self.policies, CardStore(self.root), lambda phase, done, total, _detail: (run.observe(phase, done, total, "complete"), seen.append(run.card_state())))
        with self.assertRaises(ValueError):
            installer.resume()
        self.assertEqual(set(seen), {"checking"})
        self.assertEqual(end_state("complete", True, True, run.checked), "end.unchecked")
        run = Run("discard", installed=True, journal="ready")
        installer = Installer(self.policies, CardStore(self.root), lambda phase, done, total, _detail: run.observe(phase, done, total, "complete"))
        with self.assertRaises(ValueError):
            installer.cancel()
        self.assertEqual(end_state("complete", True, True, run.checked), "end.unchecked", "refused: finished by another run")

    def test_a_removed_file_counts_once_also_an_entry_file_inside_a_folder_of_the_package(self):
        with tempfile.TemporaryDirectory() as folder:
            root, data = Path(folder), archive(ETHOS)
            populate(root, dict(ETHOS_CARD, **{"scripts/grsuite/main.luac": "cached old main"}))
            before = {path for path in root.rglob("*") if path.is_file()}
            installer = Installer(self.policies, CardStore(root))
            installer.install(local_release("ethos-suite", "x.zip", data), data)
            self.assertEqual(installer.counts["removed"], len(before - {path for path in root.rglob("*") if path.is_file()}))

    def test_a_file_replaced_after_the_check_counts_as_replaced(self):
        self.watched(Run("staged"), lambda i: i.install(self.release, self.data))
        name = next(path for path in SUITE if path.startswith("SCRIPTS/GR/lib/"))
        path = self.root / name
        path.write_bytes(b"x" * path.stat().st_size)
        installer, _, error = self.watched(Run("staged", installed=True), lambda i: i.install(self.release, self.data))
        self.assertIsNone(error)
        self.assertEqual((installer.counts["replaced"], installer.counts["unchanged"]), (ENTRIES + 1, FILES - ENTRIES - 1))


class Window(unittest.TestCase):
    def setUp(self):
        try:
            self.root = tk.Tk()
        except tk.TclError as error:
            self.skipTest(f"no display: {error}")
        self.settings, self.card = tempfile.TemporaryDirectory(), tempfile.TemporaryDirectory()
        self.saved = patch.object(i18n, "settings_path", lambda: Path(self.settings.name) / "settings.json")
        self.saved.start()
        self.errors = []
        self.dialog = patch("app.messagebox.showerror", lambda _title, message, **_: self.errors.append(message))
        self.dialog.start()
        i18n.load("en")
        populate(Path(self.card.name), EDGE_CARD)
        self.app = App(self.root, with_snapshots(Catalogue(catalogue_path())), first=False)
        self.root.after(10, self.app.poll)
        self.app.store = CardStore(self.card.name)
        self.app.info = recognise(self.app.store)
        self.app.render()
        self.data = archive(SUITE)
        self.release = local_release("lua-scripts", "x.zip", self.data)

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
        late = [False]
        self.root.after(int(seconds * 1000), lambda: late.__setitem__(0, True))
        while not condition():
            self.assertFalse(late[0], "timed out")
            self.root.update()

    def settle(self, seconds=0.5):
        """Lets the window system answer."""
        over = []
        self.root.after(int(seconds * 1000), lambda: over.append(True))
        self.wait(lambda: over)

    def install(self, before=lambda: None):
        installer = self.app.installer()

        def run():
            self.app.tell_view("begin", **self.app.package_about(self.release), way="staged")
            before()
            installer.install(self.release, self.data)
            self.app.tell_view("summary", installer.total, installer.counts)
        self.app.worker(run, lambda _result: self.app.status.set("Installation complete."), stop=installer.stop)

    def test_the_steps_take_the_place_of_the_status_line_and_stay_with_the_summary(self):
        gate = threading.Event()
        self.install(lambda: gate.wait(10))
        self.wait(lambda: self.app.view.run is not None)
        self.assertTrue(self.app.run_box.winfo_manager())
        self.assertFalse(self.app.progress.winfo_manager())
        self.assertFalse(self.app.status_label.winfo_manager())
        self.assertIn("You can cancel.", self.app.view.state["text"])
        gate.set()
        self.wait(lambda: not self.app.busy)
        self.assertEqual(self.errors, [])
        self.assertTrue(all(step["state"] == "done" for step in self.app.view.run.steps))
        self.assertRegex(self.app.view.outcome["text"], r"\d+ files new, \d+ replaced, \d+ unchanged, \d+ removed\.\nEject the card")
        self.assertRegex(self.app.view.time["text"], r"^Took \d+:\d\d$")
        self.assertTrue(self.app.status_label.winfo_manager())
        # The outcome of one action is not shown beside the next.
        self.app.worker(lambda: None)
        self.assertIsNone(self.app.view.run)
        self.assertTrue(self.app.progress.winfo_manager())
        self.wait(lambda: not self.app.busy)

    def test_an_error_names_the_step_the_card_and_what_to_press(self):
        def broken(installer, *_):
            installer.progress("Verifying code and resources", 1, 4, "")
            raise OSError("card gone")
        with patch.object(Installer, "verify_code", broken):
            self.install()
            self.wait(lambda: not self.app.busy)
        self.assertEqual([step["id"] for step in self.app.view.run.steps if step["state"] == "failed"], ["verify"])
        self.assertIn("The software on the card is incomplete. Press \"Resume installation\"", self.app.view.outcome["text"])
        self.assertIn("card gone", self.app.status.get())

    def test_after_an_error_in_the_smallest_window_the_outcome_and_the_way_to_resume_are_in_view(self):
        self.root.geometry("900x700")
        self.root.update()

        def broken(installer, *_):
            raise OSError(22, "The device is not ready", "GRUPDATE/staging/SCRIPTS/GR/widgets/dashboard/roll_icons/dark/" + "flight_tuning_" * 5 + "icon.png")
        with patch.object(Installer, "verify_code", broken):
            self.install()
            self.wait(lambda: not self.app.busy)
        self.root.update()
        outcome, page = self.app.view.outcome, self.app.page_layout.master.master.master
        self.assertGreaterEqual(outcome.winfo_height(), outcome.winfo_reqheight())
        self.assertLessEqual(outcome.winfo_rooty() + outcome.winfo_height(), page.winfo_rooty())
        self.assertGreaterEqual(page.winfo_height(), 100, "the scrolling page with Resume keeps room")
        self.app.view.clear()
        self.root.update()
        self.assertTrue(self.app.intro.winfo_ismapped())
        self.assertLess(self.app.intro.winfo_rooty(), self.app.first_tab_row.winfo_rooty())

    def test_after_an_error_the_steps_follow_the_height_of_the_window(self):
        def broken(installer, *_):
            raise OSError("card gone")
        with patch.object(Installer, "verify_code", broken), patch.object(self.app.view, "short", lambda: short[0]):
            short = [False]
            self.install()
            self.wait(lambda: not self.app.busy)
            self.assertGreater(len(self.app.view.widgets), 1)
            seen = []
            self.root.bind("<Configure>", lambda event: seen.append(event.height) if event.widget is self.root else None, add="+")
            for short[0], height in ((True, 700), (False, 800)):
                self.settle()
                before = self.root.winfo_height()
                seen.clear()
                self.root.geometry(f"900x{height}")
                self.settle()
                after = self.root.winfo_height()
                print(f"window height {before}, asked for {height}, is {after}, events {seen}, screen {self.root.winfo_screenheight()}", end=" ... ")
                if after == before:  # a small screen may not let it change, and not every system then sends the event
                    self.root.event_generate("<Configure>")
                self.wait(lambda: (len(self.app.view.widgets) == 1) == short[0])

    def test_the_outcome_is_still_there_in_another_language(self):
        self.install()
        self.wait(lambda: not self.app.busy)
        self.app.language.set("Deutsch")
        self.app.change_language()
        self.assertIn("ersetzt", self.app.view.outcome["text"])
        self.assertRegex(self.app.view.time["text"], r"^Dauer ")

    def test_a_display_that_fails_does_not_stop_the_installation(self):
        with patch("run_view.RunView.draw", side_effect=RuntimeError("no such font")):
            self.install()
            self.wait(lambda: not self.app.busy)
        self.assertEqual(self.errors, [])
        self.assertIsNone(self.app.view.run)
        self.assertTrue(self.app.progress.winfo_manager(), "the plain status line is back")
        self.assertIn("lua-scripts", self.app.info["packages"])
        self.assertIsNone(self.app.pending)

    def test_a_display_that_cannot_even_be_taken_away_leaves_the_window_working(self):
        self.install()
        self.wait(lambda: not self.app.busy)
        self.app.view.on_shown = lambda *_: (_ for _ in ()).throw(tk.TclError("no room"))
        self.app.worker(lambda: None)
        self.wait(lambda: not self.app.busy)
        self.assertIsNone(self.app.pending)

    def test_cancel_pressed_as_the_download_ends_installs_nothing(self):
        # Gripora has published snapshots only so far: they are offered with test versions.
        with patch("app.discover_version_entries", return_value=[]):
            self.app.include_test.set(True)
            self.app.toggle_test()
            self.wait(lambda: "lua-scripts" in self.app.development and not self.app.busy)
        row = next(row for row in self.app.rows if row.policy["id"] == "lua-scripts")
        self.assertIsNotNone(row.selected())
        before = {path for path in Path(self.card.name).rglob("*")}
        put, pressed = self.app.events.put, []

        def late(event):
            if event[0] == "done" and not pressed:
                pressed.append(True)
                self.app.stop.set()
            put(event)
        with patch.object(self.app, "confirm", return_value=True), patch.object(self.app.events, "put", late), \
                patch.object(self.app.catalog, "downloadable", return_value=True), \
                patch.object(self.app.catalog, "download", return_value=b"never installed"), \
                patch.object(Installer, "install", side_effect=AssertionError("installed after Cancel")):
            for other in self.app.rows:
                other.checked.set(other is row)
            self.app.install()
            self.wait(lambda: pressed and not self.app.busy)
        self.assertEqual(self.errors, [])
        self.assertEqual(self.app.status.get(), "Cancelled. Nothing was written to the card.")
        self.assertEqual({path for path in Path(self.card.name).rglob("*")}, before)


if __name__ == "__main__":
    unittest.main(verbosity=2)
