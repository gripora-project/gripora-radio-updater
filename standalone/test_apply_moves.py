"""Staged files are moved into place, files the card already holds are left alone, and the
temporary files go in one walk; every interruption still resumes or cancels as before."""
import json
import os
from unittest.mock import patch
from pathlib import Path
import shutil
import tempfile
import threading
import unittest

import core
import diagnostics
from core import STAGING, CardStore, Catalogue, Installer, local_release
from self_test import CATALOGUE, EDGE_CARD, SUITE, FaultStore, archive, populate

# One entry file, so the entry is told apart from everything else.
PACKAGE = dict({path: text for path, text in SUITE.items() if path != "SCRIPTS/FUNCTIONS/grbg.lua"},
               **{f"SCRIPTS/GR/lib/module{i}.lua": f"module {i}" for i in range(8)})
ENTRY = "SCRIPTS/TOOLS/gr.lua"
PROTECTED = "SCRIPTS/GR/settings.lua"  # never installed over the pilot's file
CODE = [path for path in PACKAGE if path not in (ENTRY, PROTECTED)]


def put(root, files):
    """Exact bytes (populate() writes text, which Windows gives CRLF line ends)."""
    for path, content in files.items():
        (root / path).parent.mkdir(parents=True, exist_ok=True)
        (root / path).write_bytes(content.encode())


class Moves(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        populate(self.root, EDGE_CARD)
        self.store = FaultStore(self.root)
        self.events = []
        self.policies = Catalogue(CATALOGUE).policies
        self.installer = Installer(self.policies, self.store, lambda *event: self.events.append(event))
        self.data = archive(PACKAGE)
        self.release = local_release("lua-scripts", "local.zip", self.data)

    def tearDown(self):
        self.temp.cleanup()

    def assert_installed(self):
        for path in CODE + [ENTRY]:
            self.assertEqual(self.store.read(path), PACKAGE[path].encode(), path)
        self.assertEqual(self.store.read(PROTECTED), b"pilot settings")
        self.assertIsNone(self.installer.pending())
        self.assertIsNone(self.store.kind("GRUPDATE"))

    def phases(self):
        return list(dict.fromkeys(event[0] for event in self.events))

    def test_code_is_moved_entries_are_copied(self):
        self.installer.install(self.release, self.data)
        self.assert_installed()
        destinations = [path for path in self.store.writes if not path.startswith("GRUPDATE/")]
        self.assertEqual(destinations, ["SCRIPTS/TOOLS/gr.lua"], "only the entry file is written in place")
        self.assertEqual(sorted(self.store.moves), sorted(CODE), "everything else is renamed from staging")
        self.assertIn("Removing temporary files", self.phases())
        # The final verification still reads every file in place.
        self.assertLess(self.phases().index("Verifying installation"), self.phases().index("Removing temporary files"))

    def interrupt_after(self, moves):
        count = [0]

        def fault(path):
            if path in CODE:
                count[0] += 1
                return count[0] > moves
            return False
        self.store.fault = fault
        with self.assertRaisesRegex(OSError, "Injected move"):
            self.installer.install(self.release, self.data)
        self.store.fault = None
        self.assertEqual(self.installer.pending()["phase"], "applying")
        moved = [path for path in CODE if self.store.kind(f"{STAGING}/{path}") is None]
        self.assertEqual(len(moved), moves, "some files are in place, the rest still staged")

    def test_interrupted_move_resumes_without_the_zip(self):
        self.interrupt_after(3)
        with self.assertRaisesRegex(ValueError, "modified"):
            self.installer.cancel()
        self.installer.resume()
        self.assert_installed()

    def test_interrupted_move_repairs_with_the_zip_without_staging_moved_files_again(self):
        self.interrupt_after(4)
        self.store.writes.clear()
        self.installer.resume(self.data)
        self.assert_installed()
        staged = [path for path in self.store.writes if path.startswith(STAGING + "/")]
        self.assertEqual(staged, [], "files already in place and files still staged are not written again")

    def test_a_stop_while_the_journal_goes_to_applying_removes_no_entry_file(self):
        before, write, stop = self.store.read(ENTRY), self.store.write, threading.Event()

        def pressed(path, data, *rest):
            write(path, data, *rest)
            if path == core.STATE and b'"phase":"applying"' in data:
                stop.set()
        self.installer.stop = stop
        with patch.object(self.store, "write", pressed), self.assertRaises(core.Cancelled):
            self.installer.install(self.release, self.data)
        self.assertEqual(self.store.read(ENTRY), before, "the old version still starts")
        self.assertEqual(self.installer.pending()["phase"], "applying")
        stop.clear()
        self.installer.resume()
        self.assert_installed()

    def test_interrupted_entry_copy_resumes(self):
        self.store.fault = lambda path: path == "SCRIPTS/TOOLS/gr.lua"
        with self.assertRaisesRegex(OSError, "Injected write"):
            self.installer.install(self.release, self.data)
        self.store.fault = None
        # Every code file was moved; the entry file's staged copy is still there for the resume.
        self.assertEqual(self.store.read(f"{STAGING}/SCRIPTS/TOOLS/gr.lua"), PACKAGE["SCRIPTS/TOOLS/gr.lua"].encode())
        self.installer.resume()
        self.assert_installed()

    def test_a_damaged_staged_entry_stops_the_resume_before_anything_is_removed(self):
        # Interrupted after the entries were restored (the journal never reached "complete").
        original = self.installer.save

        def save(tx, phase):
            if phase == "complete":
                raise OSError("Card removed before the last journal write")
            original(tx, phase)
        self.installer.save = save
        with self.assertRaisesRegex(OSError, "last journal write"):
            self.installer.install(self.release, self.data)
        self.installer.save = original
        self.assertEqual(self.installer.pending()["phase"], "applying")
        (self.root / STAGING / ENTRY).write_bytes(b"damaged")
        with self.assertRaisesRegex(ValueError, "File verification failed"):
            self.installer.resume()
        # The entry in place is the only good copy: it must not have been removed.
        self.assertEqual(self.store.read(ENTRY), PACKAGE[ENTRY].encode())
        self.installer.resume(self.data)  # the original ZIP repairs the staged entry
        self.assert_installed()

    def test_a_file_lost_after_its_move_stops_the_resume(self):
        self.interrupt_after(2)
        moved = next(path for path in CODE if self.store.kind(f"{STAGING}/{path}") is None)
        (self.root / moved).write_bytes(b"damaged")
        with self.assertRaisesRegex(ValueError, "File verification failed"):
            self.installer.resume()
        self.installer.resume(self.data)  # the original ZIP repairs it
        self.assert_installed()

    def test_same_version_again_stages_only_the_entry(self):
        self.installer.install(self.release, self.data)
        self.store.writes.clear()
        self.store.moves.clear()
        self.store.written = 0
        self.events.clear()
        self.installer.install(self.release, self.data)
        self.assert_installed()
        content = [path for path in self.store.writes if not path.startswith("GRUPDATE/transaction.json")]
        self.assertEqual(sorted(content), sorted([f"{STAGING}/SCRIPTS/TOOLS/gr.lua", "SCRIPTS/TOOLS/gr.lua"]))
        self.assertEqual(self.store.moves, [])
        unchanged = [event for event in self.events if event[0] == "Unchanged files"]
        self.assertEqual(unchanged, [("Unchanged files", len(CODE), len(CODE) + 1, "")])

    def test_unchanged_files_are_in_the_journal_and_verified_in_place(self):
        put(self.root, {path: PACKAGE[path] for path in CODE[:3]})
        self.store.fault = lambda path: path.startswith(STAGING + "/") and path.endswith("module5.lua")
        with self.assertRaises(OSError):
            self.installer.install(self.release, self.data)
        self.store.fault = None
        journal = json.loads(self.store.read("GRUPDATE/transaction.json"))
        self.assertEqual(sorted(journal["unchanged"]), sorted(CODE[:3]))
        self.assertIsNone(self.store.kind(f"{STAGING}/{CODE[0]}"), "an unchanged file is not staged")
        # Changed on the card after planning: it is staged on the repair and the install completes.
        (self.root / CODE[0]).write_bytes(b"edited meanwhile")
        self.installer.resume(self.data)
        self.assert_installed()

    def count_reads(self):
        reads, original = {}, self.store.read

        def read(path, *args, **kwargs):
            reads[path] = reads.get(path, 0) + 1
            return original(path, *args, **kwargs)
        self.store.read = read
        self.addCleanup(setattr, self.store, "read", original)
        return reads

    def test_in_one_run_an_unchanged_file_is_read_once(self):
        """In the final check (0.1.6: six times, 0.1.7: twice)."""
        same, fresh = CODE[:5], CODE[5:]
        put(self.root, {path: PACKAGE[path] for path in same})
        reads = self.count_reads()
        self.installer.install(self.release, self.data)
        self.assertEqual([reads.get(path) for path in same], [1] * len(same))
        # Written and read back in staging, then read at its place after the move.
        self.assertEqual([(reads.get(f"{STAGING}/{path}"), reads.get(path)) for path in fresh], [(1, 1)] * len(fresh))
        self.assert_installed()

    def test_a_resume_reads_every_file_again(self):
        self.interrupt_after(3)
        self.events.clear()
        reads = self.count_reads()
        self.installer.resume()
        phases = self.phases()
        self.assertLess(phases.index("Verifying staging"), phases.index("Installing code and resources"))
        for path in CODE:
            self.assertGreaterEqual(reads.get(path, 0), 1, path)
        self.assert_installed()

    def test_a_file_of_the_same_size_with_other_contents_is_replaced_by_the_final_check(self):
        put(self.root, {CODE[0]: PACKAGE[CODE[0]], CODE[1]: "#" * len(PACKAGE[CODE[1]].encode())})
        lines = []
        diagnostics.set_sink(lines.append)
        self.addCleanup(diagnostics.set_sink, None)
        self.installer.install(self.release, self.data)
        self.assert_installed()
        self.assertNotIn(f"{STAGING}/{CODE[1]}", self.store.writes)
        self.assertNotIn(CODE[0], self.store.writes)
        self.assertLess(self.store.writes.index(CODE[1]), self.store.writes.index(ENTRY), "written before the entries")
        self.assertIn("Replaced after the check: 1 files of the same size with other contents", lines)

    def test_the_space_to_replace_a_file_of_the_same_size_is_checked_before_the_entries_go(self):
        # One file taken for unchanged is larger than all other files together, and holds other contents.
        large = "SCRIPTS/GR/lib/large.lua"
        data = archive(dict(PACKAGE, **{large: "x" * 4_000_000}))
        release = local_release("lua-scripts", "local.zip", data)
        put(self.root, {large: "#" * 4_000_000})
        before = self.store.read(ENTRY)
        usage = core.shutil.disk_usage(self.root)
        with patch.object(core.shutil, "disk_usage", return_value=usage._replace(free=3_900_000)):
            with self.assertRaisesRegex(ValueError, "Not enough free space"):
                self.installer.install(release, data)
        self.assertIsNone(self.store.kind("GRUPDATE"), "refused before the first write")
        # The space runs out after staging: refused before an entry file is removed.
        answers = [usage, usage._replace(free=3_900_000)]
        with patch.object(core.shutil, "disk_usage", side_effect=lambda _: answers.pop(0)):
            with self.assertRaisesRegex(ValueError, "Not enough free space"):
                self.installer.install(release, data)
        self.assertEqual(self.store.read(ENTRY), before, "the installed version still starts")
        self.assertEqual(self.installer.pending()["phase"], "ready")
        self.installer.cancel()
        self.installer.install(release, data)
        self.assertEqual(self.store.read(large), b"x" * 4_000_000)

    def test_an_unchanged_file_damaged_during_the_run_is_written_again_from_the_package(self):
        put(self.root, {CODE[0]: PACKAGE[CODE[0]]})
        original = self.installer.save

        def save(tx, phase):
            original(tx, phase)
            if phase == "ready":
                (self.root / CODE[0]).write_bytes(b"edited meanwhile")
        self.installer.save = save
        self.installer.install(self.release, self.data)
        self.installer.save = original
        self.assert_installed()

    def test_resume_finds_a_file_of_the_same_size_and_asks_for_the_zip(self):
        put(self.root, {CODE[0]: "#" * len(PACKAGE[CODE[0]].encode())})
        self.store.fault = lambda path: path == CODE[3]
        with self.assertRaises(OSError):
            self.installer.install(self.release, self.data)
        self.store.fault = None
        self.assertEqual(self.installer.pending()["phase"], "applying")
        with self.assertRaisesRegex(ValueError, "File verification failed"):
            self.installer.resume()
        self.installer.resume(recover=lambda: self.data)
        self.assert_installed()

    def test_entry_files_are_never_left_unstaged(self):
        put(self.root, {ENTRY: PACKAGE[ENTRY]})
        self.installer.install(self.release, self.data)
        self.assertIn(f"{STAGING}/SCRIPTS/TOOLS/gr.lua", self.store.writes)
        self.assert_installed()

    def test_journal_rejects_unchanged_entries_and_unknown_paths(self):
        tx = dict(format=1, phase="ready", release=self.release, protectedCount=0,
                  files=[dict(path=path, size=len(PACKAGE[path]), sha256="0" * 64) for path in CODE + [ENTRY]])
        self.installer.validate_tx(dict(tx, unchanged=CODE[:2]))
        for bad in (["SCRIPTS/TOOLS/gr.lua"], ["MODELS/model.yml"], [CODE[0], CODE[0]], "text"):
            with self.subTest(unchanged=bad), self.assertRaises(ValueError):
                self.installer.validate_tx(dict(tx, unchanged=bad))

    def test_interrupted_cleanup_resumes(self):
        original = Path.unlink
        calls = [0]

        def unlink(path, *args, **kwargs):
            if STAGING.split("/")[1] in path.parts:
                calls[0] += 1
                if calls[0] == 1:
                    raise OSError("Card removed during cleanup")
            return original(path, *args, **kwargs)
        Path.unlink = unlink
        try:
            with self.assertRaisesRegex(OSError, "cleanup"):
                self.installer.install(self.release, self.data)
        finally:
            Path.unlink = original
        self.assertEqual(self.installer.pending()["phase"], "complete")
        self.installer.resume()
        self.assert_installed()

    def test_recursive_removal_stays_inside_the_updater_trees(self):
        (self.root / "GRUPDATE/staging/SCRIPTS").mkdir(parents=True)
        for path in ("SCRIPTS", "GRUPDATE", "GRUPDATE/staging/SCRIPTS"):
            with self.subTest(path=path):
                with self.assertRaisesRegex(ValueError, "Refusing"):
                    self.store.walk_tree(path)
                with self.assertRaisesRegex(ValueError, "Refusing"):
                    self.store.remove(path, True)
        self.assertEqual(self.store.read("MODELS/model.yml"), b"pilot model")


    def test_a_missing_file_is_recovered_from_the_original_zip_when_one_can_be_had(self):
        self.interrupt_after(3)
        moved = next(path for path in CODE if self.store.kind(f"{STAGING}/{path}") is None)
        (self.root / moved).unlink()
        with self.assertRaisesRegex(ValueError, "File verification failed"):
            self.installer.resume()
        asked = []
        self.installer.resume(recover=lambda: asked.append(1) or self.data)
        self.assertEqual(asked, [1])
        self.assert_installed()

    def test_a_recovered_zip_must_match_the_journal(self):
        self.interrupt_after(3)
        moved = next(path for path in CODE if self.store.kind(f"{STAGING}/{path}") is None)
        (self.root / moved).unlink()
        other = archive(dict(PACKAGE, **{CODE[0]: "something else"}))
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            self.installer.resume(recover=lambda: other)
        self.assertEqual(self.installer.pending()["phase"], "applying")

    def test_recovery_is_not_asked_for_when_every_file_is_there(self):
        self.interrupt_after(3)
        self.installer.resume(recover=lambda: self.fail("the ZIP is not needed"))
        self.assert_installed()

    def test_a_resume_checks_the_space_for_the_entry_copies_first(self):
        self.interrupt_after(3)
        staged = sorted(p for p in (self.root / STAGING).rglob("*") if p.is_file())
        full = core.shutil.disk_usage(self.root)._replace(free=0)
        with patch.object(core.shutil, "disk_usage", return_value=full):
            with self.assertRaisesRegex(ValueError, "Not enough free space"):
                self.installer.resume()
        self.assertEqual(sorted(p for p in (self.root / STAGING).rglob("*") if p.is_file()), staged, "nothing was moved")
        self.installer.resume()
        self.assert_installed()

    def test_moved_files_are_verified_before_the_entries_return(self):
        original = CardStore.move

        def damaging(store, source, destination):
            original(store, source, destination)
            if destination == CODE[0]:
                (self.root / destination).write_bytes(b"damaged by the card")
        with patch.object(CardStore, "move", damaging):
            with self.assertRaisesRegex(ValueError, "File verification failed"):
                self.installer.install(self.release, self.data)
        self.assertNotIn(ENTRY, self.store.writes, "the entry is not restored over unverified code")
        phases = self.phases()
        self.assertLess(phases.index("Verifying code and resources"), len(phases))
        self.assertNotIn("Restoring entry files", phases)


class EmptyCard(unittest.TestCase):
    """A card without the package: every file is written straight to its place."""
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        put(self.root, {"RADIO/radio.yml": "semver: 2.12.6\nboard: tx16s\n", "MODELS/model.yml": "pilot model", "SCRIPTS/TOOLS/other.lua": "other tool"})
        self.store = FaultStore(self.root)
        self.events = []
        self.installer = Installer(Catalogue(CATALOGUE).policies, self.store, lambda *event: self.events.append(event))
        self.data = archive(PACKAGE)
        self.release = local_release("lua-scripts", "local.zip", self.data)

    def assert_installed(self):
        for path in CODE + [ENTRY]:
            self.assertEqual(self.store.read(path), PACKAGE[path].encode(), path)
        self.assertIsNone(self.store.kind("GRUPDATE"))
        self.assertEqual(self.store.read("SCRIPTS/TOOLS/other.lua"), b"other tool")

    def content(self):
        return [path for path in self.store.writes if not path.startswith("GRUPDATE/transaction.json")]

    def test_every_file_is_written_once_to_its_place_the_entries_last(self):
        self.installer.install(self.release, self.data)
        self.assert_installed()
        self.assertEqual(sorted(self.content()), sorted(CODE + [ENTRY]))
        self.assertEqual(self.content()[-1], ENTRY)
        self.assertEqual(self.store.moves, [])
        phases = list(dict.fromkeys(event[0] for event in self.events))
        self.assertLess(phases.index("Verifying code and resources"), phases.index("Restoring entry files"))

    def test_an_interruption_is_finished_with_the_zip_and_keeps_what_is_in_place(self):
        self.store.fault = lambda path: path == CODE[4]
        with self.assertRaises(OSError):
            self.installer.install(self.release, self.data)
        self.store.fault = None
        self.assertEqual(self.installer.pending()["phase"], "applying")
        self.assertIsNone(self.store.kind(ENTRY), "nothing starts the incomplete package")
        with self.assertRaisesRegex(ValueError, "modified"):
            self.installer.cancel()
        with self.assertRaisesRegex(ValueError, "File verification failed"):
            self.installer.resume()
        placed = [path for path in CODE if self.store.kind(path)]
        self.assertTrue(placed)
        self.store.writes.clear()
        self.installer.resume(recover=lambda: self.data)
        self.assert_installed()
        for path in placed:
            self.assertNotIn(path, self.store.writes)
            self.assertNotIn(f"{STAGING}/{path}", self.store.writes)

    def test_the_entry_files_are_counted_twice_in_the_space_check(self):
        cluster = core.cluster_size(self.root)
        once = core.space_needed([len(PACKAGE[path].encode()) for path in CODE + [ENTRY]], cluster)
        usage = core.shutil.disk_usage(self.root)
        with patch.object(core.shutil, "disk_usage", return_value=usage._replace(free=once)):
            with self.assertRaisesRegex(ValueError, "Not enough free space"):
                self.installer.install(self.release, self.data)
        self.assertIsNone(self.store.kind("GRUPDATE"))

    def test_anything_of_the_package_on_the_card_keeps_the_way_through_staging(self):
        for path in (ENTRY, ENTRY + "c", "SCRIPTS/GR/left.lua"):
            with self.subTest(path=path):
                put(self.root, {path: "left over"})
                self.store.writes.clear()
                self.installer.install(self.release, self.data)
                self.assertTrue(any(written.startswith(STAGING) for written in self.store.writes))
                self.assert_installed()
                if path == ENTRY:
                    # An empty folder named like a file of the package.
                    shutil.rmtree(self.root / "SCRIPTS/GR")
                    (self.root / ENTRY).unlink()
                    (self.root / CODE[0]).mkdir(parents=True)
                    self.installer.install(self.release, self.data)
                    self.assert_installed()
                shutil.rmtree(self.root / "SCRIPTS/GR")
                (self.root / ENTRY).unlink()


def junction(link, target):
    """A directory link: a junction on Windows (no privilege needed), a symlink elsewhere."""
    if os.name == "nt":
        import _winapi
        _winapi.CreateJunction(str(target), str(link))
    else:
        os.symlink(target, link, target_is_directory=True)


class LinkSwaps(unittest.TestCase):
    """A folder replaced by a link or junction after it was checked never redirects a removal."""
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        base = Path(self.temp.name)
        self.root, self.outside = base / "card", base / "outside"
        put(self.root, {"GRUPDATE/staging/SCRIPTS/x.lua": "staged"})
        put(self.outside, {"x.lua": "the pilot's file elsewhere"})
        self.store = CardStore(self.root)

    def tearDown(self):
        self.temp.cleanup()

    def swap(self):
        folder = self.root / "GRUPDATE/staging/SCRIPTS"
        (folder / "x.lua").unlink()
        folder.rmdir()
        junction(folder, self.outside)

    def test_cleanup_refuses_a_folder_swapped_after_the_walk(self):
        files, folders = self.store.walk_tree("GRUPDATE/staging")
        self.swap()
        with self.assertRaisesRegex(ValueError, "link or mount"):
            self.store.clear_tree("GRUPDATE/staging", files, folders)
        self.assertEqual((self.outside / "x.lua").read_text(), "the pilot's file elsewhere")

    def test_a_folder_swapped_after_a_lookup_is_refused_on_the_next(self):
        self.assertIsNotNone(self.store.resolve("GRUPDATE/staging/SCRIPTS/x.lua"))
        self.swap()
        with self.assertRaisesRegex(ValueError, "link or mount"):
            self.store.remove("GRUPDATE/staging/SCRIPTS/x.lua")
        self.assertEqual((self.outside / "x.lua").read_text(), "the pilot's file elsewhere")


if __name__ == "__main__":
    unittest.main(verbosity=2)
