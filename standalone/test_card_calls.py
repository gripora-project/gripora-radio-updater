"""How many calls a recognition makes to the card (each costs time over a radio's USB storage), and
the Cancel button: an action stops after the current file or step, the same as on the web page.
The numbers before are those of 0.1.5 on the same cards; the tests hold the new numbers, never a
timing."""
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch

from core import Cancelled, CardStore, Catalogue, Installer, local_release, recognise
from self_test import CATALOGUE, EDGE_CARD, LUA, archive, populate
from test_apply_moves import CODE, ENTRY, PACKAGE, put

# The tree of a tester's EdgeTX card, as in the web page's tests (test/fixtures.mjs fieldCardFiles).
FIELD_CARD = {
    "RADIO/radio.yml": "board: tx15\nsemver: 2.12.6\n", "MODELS/model00.yml": "pilot model",
    "IMAGES/logo.png": "image", "LOGS/log.csv": "log", "SCREENSHOTS/shot.png": "shot",
    "THEMES/EdgeTX/theme.yml": "theme", "CROSSFIRE/crsf.bin": "crsf", "EEPROM/eeprom.bin": "eeprom",
    "FIRMWARE/fw.bin": "fw", "BACKUP/backup.bin": "backup", "DOCS/readme.txt": "docs",
    "edgetx.sdcard.version": "v2.12", "fonts.txt": "fonts",
    "SCRIPTS/TOOLS/gr.lua": "gr tool",
    **{f"SCRIPTS/TOOLS/other{i}.lua": "tool" for i in range(1, 7)},
    "SCRIPTS/GR/gr.lua": 'luaVersion = "0.0.47"', "SCRIPTS/GR/tool.lua": "tool",
    "SCRIPTS/FUNCTIONS/grbg.lua": "bg", "SCRIPTS/MIXES/mix.lua": "mix", "SCRIPTS/TELEMETRY/telem.lua": "telem",
    "SCRIPTS/WIZARD/wizard.lua": "wizard",
    "WIDGETS/GrStats/main.lua": "widget", "WIDGETS/GrTool/main.lua": "widget",
    "TEMPLATES/1.Wizard/wizard.yml": "template", "SOUNDS/en/system/hello.wav": "hello",
}
FIELD_ETHOS = {
    "sdcard.cpuid": "marker", "radio.bin": "radio",
    "scripts/grsuite/main.lua": 'local version = {major = 2, minor = 3, revision = 0, suffix = ""}',
    "scripts/grsuite/audio/en/beep.wav": "beep", "scripts/grsuite/lib/code.lua": "code",
    "scripts/other/main.lua": "other", "models/model.bin": "model", "bitmaps/logo.bmp": "logo", "audio/en/beep.wav": "beep",
}


def _counted(name):
    def method(self, *args, **kwargs):
        if not self.inner:
            self.calls[name] = self.calls.get(name, 0) + 1
        self.inner += 1
        try:
            return getattr(CardStore, name)(self, *args, **kwargs)
        finally:
            self.inner -= 1
    return method


class CountingStore(CardStore):
    """Counts the calls recognition makes; the store's calls to itself are not counted."""
    def __init__(self, root):
        super().__init__(root)
        self.calls, self.inner = {}, 0

    kind, list, entries, read, size = (_counted(name) for name in ("kind", "list", "entries", "read", "size"))


class CardCalls(unittest.TestCase):
    def card(self, files):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        put(Path(temp.name), files)
        return CountingStore(temp.name)

    def test_an_edgetx_card_is_read_from_three_listings_without_probing_ethos_markers(self):
        store = self.card(FIELD_CARD)
        info = recognise(store)
        self.assertEqual((info["system"], info["board"], info["firmware"], info["storage"]), ("EdgeTX", "tx15", "2.12.6", None))
        self.assertEqual(info["packages"], {"lua-scripts": ("0.0.47", "all")})
        # The root, SCRIPTS and SCRIPTS/TOOLS are listed and only files that are there are read
        # (radio.yml, gr.lua; the build record is looked for inside SCRIPTS/GR).
        self.assertEqual(store.calls, {"entries": 3, "read": 3})
        self.assertNotIn("kind", store.calls, "no name is looked up on its own: no Ethos marker, no layout as a file and a folder")

    def test_an_ethos_card_is_read_from_two_listings(self):
        store = self.card(FIELD_ETHOS)
        info = recognise(store)
        self.assertEqual((info["system"], info["storage"]), ("Ethos", "sdcard"))
        self.assertEqual(info["packages"], {"ethos-suite": ("2.3.0", "en")})
        # 0.1.5: 17 calls (13 lookups, 1 listing, 3 reads).
        self.assertEqual(store.calls, {"entries": 2, "read": 2, "list": 1})

    def test_an_empty_version_file_is_not_an_unreadable_one(self):
        store = self.card({**FIELD_CARD, "SCRIPTS/GR/gr.lua": ""})
        self.assertEqual(recognise(store)["packages"]["lua-scripts"], ("unknown", "all"))

    def test_the_version_inherited_from_rotorflight_names_none(self):
        # The packages carry luaVersion = "2.3.0" (core.STALE_SCRIPTS_VERSION).
        store = self.card({**FIELD_CARD, "SCRIPTS/GR/gr.lua": 'luaVersion = "2.3.0"'})
        self.assertEqual(recognise(store)["packages"]["lua-scripts"], ("unknown", "all"))

    def test_what_describes_a_package_does_not_stop_the_recognition(self):
        """After it comes the search for an unfinished installation. A file that is there and cannot be
        read still says that the package is there; a folder of that name says nothing (test/card-calls.mjs)."""
        scripts, record = "lua-scripts", "SCRIPTS/GR/gripora-build.json"
        for files, path, package, unreadable, folder in (
                (FIELD_CARD, "SCRIPTS/GR/gr.lua", scripts, ("unknown", "all"), None),
                ({**FIELD_CARD, record: "{}"}, record, scripts, ("0.0.47", "all"), ("0.0.47", "all")),
                (FIELD_ETHOS, "scripts/grsuite/main.lua", "ethos-suite", ("unknown", "en"), None)):
            uncertain = {package} if path.endswith("gripora-build.json") else set()
            with self.subTest(path):
                store = self.card(files)
                plain, lookup = store.read, store.kind

                def read(name, error=OSError("not readable")):
                    if name == path:
                        raise error
                    return plain(name)
                with patch.object(store, "read", read):
                    info = recognise(store)
                    self.assertEqual((info["packages"].get(package), info["uncertain"]), (unreadable, uncertain), "there, but not readable")
                    # The card is pulled out during that read: its name is not found any more, or no lookup works.
                    with patch.object(store, "kind", lambda name: read(name) if name == path else lookup(name)), self.assertRaises(OSError):
                        recognise(store)
                    with patch.object(store, "kind", lambda name: None if name == path else lookup(name)), self.assertRaises(OSError):
                        recognise(store)
                with patch.object(store, "read", lambda name: read(name, Cancelled("Checking the card", False))), self.assertRaises(Cancelled):
                    recognise(store)
                store = self.card({**{name: text for name, text in files.items() if name != path}, path + "/own.txt": "the pilot's"})
                info = recognise(store)
                self.assertEqual((info["packages"].get(package), info["uncertain"]), (folder, set()), "a folder of that name")

    def test_an_ethos_suite_whose_audio_folder_cannot_be_listed_has_an_uncertain_language(self):
        store = self.card(FIELD_ETHOS)
        plain = store.list

        def listing(name):
            if name == "scripts/grsuite/audio":
                raise OSError("not readable")
            return plain(name)
        with patch.object(store, "list", listing):
            info = recognise(store)
        self.assertEqual((info["packages"], info["uncertain"]), ({"ethos-suite": ("2.3.0", None)}, {"ethos-suite"}))

    def test_an_ethos_suite_whose_audio_folder_is_a_file_names_no_language(self):
        store = self.card({**{name: text for name, text in FIELD_ETHOS.items() if "grsuite/audio" not in name}, "scripts/grsuite/audio": "a file"})
        self.assertEqual(recognise(store)["packages"], {"ethos-suite": ("2.3.0", None)})

    def test_before_an_installation_the_card_is_checked_once_and_only_for_its_system(self):
        store = self.card(FIELD_CARD)
        checks = []

        def progress(phase, done, _total, _detail):
            if phase == "Checking the card":
                checks.append((done, dict(store.calls)))
        data = archive(PACKAGE)
        Installer(Catalogue(CATALOGUE).policies, store, progress).install(local_release("lua-scripts", "local.zip", data), data)
        self.assertEqual(checks, [(0, {}), (1, {"entries": 1, "read": 1})])


class Cancel(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        populate(self.root, EDGE_CARD)
        self.store = CardStore(self.root)
        self.policies = Catalogue(CATALOGUE).policies
        self.data = archive(PACKAGE)
        self.release = local_release("lua-scripts", "local.zip", self.data)

    def tearDown(self):
        self.temp.cleanup()

    def installer_cancelled_at(self, phase, done):
        stop = threading.Event()
        after = []

        def progress(at, count, _total, _detail):
            if stop.is_set():
                after.append(at)
            elif at == phase and count == done:
                stop.set()
        return Installer(self.policies, self.store, progress, stop), after

    def test_cancelled_while_the_card_is_checked_writes_nothing(self):
        stop = threading.Event()
        stop.set()
        with self.assertRaises(Cancelled) as raised:
            Installer(self.policies, self.store, stop=stop).install(self.release, self.data)
        self.assertEqual((raised.exception.phase, raised.exception.written), ("Checking the card", False))
        self.assertIsNone(self.store.kind("GRUPDATE"))

    def test_cancelled_before_staging_leaves_nothing_on_the_card(self):
        installer, _ = self.installer_cancelled_at("Comparing with the card", 2)
        with self.assertRaises(Cancelled) as raised:
            installer.install(self.release, self.data)
        self.assertEqual((raised.exception.phase, raised.exception.written), ("Comparing with the card", False))
        self.assertIsNone(self.store.kind("GRUPDATE"))

    def test_cancelled_during_staging_stops_after_the_file_and_resumes(self):
        installer, after = self.installer_cancelled_at("Staging package", 2)
        with self.assertRaises(Cancelled) as raised:
            installer.install(self.release, self.data)
        self.assertEqual((raised.exception.phase, raised.exception.written), ("Staging package", True))
        self.assertEqual(after, [], "nothing more is done once the current file is")
        self.assertEqual(Installer(self.policies, self.store).pending()["phase"], "staging")
        Installer(self.policies, self.store).resume(self.data)
        for path in CODE + [ENTRY]:
            self.assertEqual(self.store.read(path), PACKAGE[path].encode(), path)
        self.assertIsNone(self.store.kind("GRUPDATE"))

    def test_cancel_as_the_last_step_ends_is_a_finished_installation(self):
        installer, _ = self.installer_cancelled_at("Installation complete", 1)
        installer.install(self.release, self.data)
        self.assertIsNone(self.store.kind("GRUPDATE"))

    def test_cancelled_before_the_second_package_is_written_says_so(self):
        """The window installs several packages with one Installer."""
        stop, checks = threading.Event(), []

        def progress(phase, done, _total, _detail):
            if phase == "Checking the card" and done == 0:
                checks.append(phase)
                if len(checks) == 2:
                    stop.set()
        installer = Installer(self.policies, self.store, progress, stop)
        installer.install(self.release, self.data)
        lua = archive(LUA)
        with self.assertRaises(Cancelled) as raised:
            installer.install(local_release("lua-scripts", "lua.zip", lua), lua)
        self.assertFalse(raised.exception.written)
        self.assertIsNone(self.store.kind("GRUPDATE"))

    def test_a_discard_that_has_begun_to_remove_files_runs_to_its_end(self):
        installer, _ = self.installer_cancelled_at("Staging package", 3)
        with self.assertRaises(Cancelled):
            installer.install(self.release, self.data)
        installer, _ = self.installer_cancelled_at("Removing temporary files", 0)
        stop = installer.stop
        installer.cancel()
        self.assertTrue(stop.is_set())
        self.assertIsNone(self.store.kind("GRUPDATE"))

    def test_cancelled_while_applying_resumes_without_the_zip(self):
        installer, _ = self.installer_cancelled_at("Installing code and resources", 1)
        with self.assertRaises(Cancelled) as raised:
            installer.install(self.release, self.data)
        self.assertEqual((raised.exception.phase, raised.exception.written), ("Installing code and resources", True))
        self.assertEqual(Installer(self.policies, self.store).pending()["phase"], "applying")
        Installer(self.policies, self.store).resume()
        for path in CODE + [ENTRY]:
            self.assertEqual(self.store.read(path), PACKAGE[path].encode(), path)
        self.assertEqual(self.store.read("SCRIPTS/GR/settings.lua"), b"pilot settings")


if __name__ == "__main__":
    unittest.main(verbosity=2)
