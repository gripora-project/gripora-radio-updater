"""Install from a local ZIP: the package is detected from the ZIP, the SHA-256 is optional, the
version comes from the package itself.
The same rule as the web page (src/local.ts, test/local-zip.mjs)."""
import gc
import io
from pathlib import Path
import tempfile
import time
import tkinter as tk
import unittest
from unittest.mock import patch
import zipfile

import i18n
from app import App, catalogue_path
from core import (UNKNOWN_VERSION, CardStore, Catalogue, Installer, LocalZipError, detect_packages, package_version,
                  recognise, release_metadata, sha)
from development import examine_local_zip
from self_test import CATALOGUE, EDGE_CARD, ETHOS, LUA, SUITE, archive, populate


def names(data):
    with zipfile.ZipFile(io.BytesIO(data)) as handle:
        return [item.filename for item in handle.infolist() if not item.is_dir()]


def ethos_zip(root=""):
    return archive({root + path: text for path, text in ETHOS.items()})


def published():
    """A published release of the Lua Scripts as the catalogue would list it, and its ZIP, so these
    checks need no downloaded package."""
    data = archive(dict(LUA, **{"SCRIPTS/GR/gr.lua": 'luaVersion = "9.8.7"'}))
    return release_metadata(dict(packageId="lua-scripts", tag="release/9.8.7", version="9.8.7", language="all",
        channel="release", asset="gripora-lua-edgetx-9.8.7.zip", file="packages/lua-scripts/gripora-lua-edgetx-9.8.7.zip",
        size=len(data), sha256=sha(data))), data


# Named real releases, read when a catalogue sync has downloaded them.
REAL = [("ethos-suite", "packages/ethos-suite/gripora-lua-ethos-suite-0.0.5-en.zip", "0.0.5")]


def published_ethos_zip(key="org.gripora.ethos-suite", files=("grsuite/**",), folder="grsuite"):
    """The layout of the published Gripora Ethos ZIPs: the manifest at the ZIP root, beside grsuite/."""
    manifest = '{"manifestVersion": 1, "key": "%s", "folder": "%s", "files": %s}' % (key, folder, str(list(files)).replace("'", '"'))
    return archive(dict({"grsuite/" + path: text for path, text in ETHOS.items()}, **{"ethos_lua_manifest.json": manifest}))


class PackageVersion(unittest.TestCase):
    def test_each_package_type_names_its_version(self):
        self.assertEqual(package_version("lua-scripts", archive(dict(LUA, **{
            "SCRIPTS/GR/gr.lua": 'luaVersion = "2.3.0-RC3"'}))), "2.3.0-RC3")
        for root in ("", "grsuite/", "scripts/grsuite/"):
            with self.subTest(root=root):
                files = {root + path: text for path, text in ETHOS.items()}
                files[root + "main.lua"] = 'major = 2\nminor = 3\nrevision = 1\nsuffix = "20260908"'
                self.assertEqual(package_version("ethos-suite", archive(files)), "2.3.1-20260908")
        # The published Ethos releases name the whole version in the suffix ("2.3.1-20260908" beside
        # revision 0); such a suffix is the version.
        files = dict(ETHOS, **{"main.lua": 'version = {major = 2, minor = 3, revision = 0, suffix = "2.3.1-20260908"}'})
        self.assertEqual(package_version("ethos-suite", archive(files)), "2.3.1-20260908")
        self.assertEqual(package_version("ethos-suite", published_ethos_zip()), "1.0.0")

    def test_the_version_inherited_from_rotorflight_names_none(self):
        self.assertIsNone(package_version("lua-scripts", archive(dict(LUA, **{"SCRIPTS/GR/gr.lua": 'luaVersion = "2.3.0"'}))))
        self.assertEqual(package_version("lua-scripts", archive(dict(LUA, **{"SCRIPTS/GR/gr.lua": 'luaVersion = "2.3.0.1"'}))), "2.3.0.1")

    def test_the_real_releases_name_their_own_version(self):
        found = [(package, CATALOGUE.parent / file, version) for package, file, version in REAL if (CATALOGUE.parent / file).is_file()]
        if not found:
            self.skipTest("no release ZIP downloaded")
        for package, path, version in found:
            with self.subTest(path=path.name):
                self.assertEqual(package_version(package, path.read_bytes()), version)

    def test_unreadable_versions_are_none(self):
        cases = {
            "lua-scripts": archive(dict(LUA, **{"SCRIPTS/GR/gr.lua": "no version here"})),
            "ethos-suite": archive(dict(ETHOS, **{"main.lua": "return {}"})),
        }
        for package, data in cases.items():
            with self.subTest(package=package):
                self.assertIsNone(package_version(package, data))
        self.assertIsNone(package_version("lua-scripts", b"not a zip"))
        self.assertIsNone(package_version("lua-scripts", archive(dict(LUA, **{"SCRIPTS/GR/gr.lua": 'luaVersion = "../x"'}))),
                          "a name the record cannot hold is no version")


class Examine(unittest.TestCase):
    def setUp(self):
        self.catalogue = Catalogue(CATALOGUE)
        self.policies = self.catalogue.policies
        self.published, self.published_data = published()
        self.releases = self.catalogue.releases + [self.published]

    def test_empty_hash_and_a_published_release_is_that_release(self):
        release, data = self.published, self.published_data
        found, check = examine_local_zip(self.policies, "EdgeTX", "renamed.zip", data, "", self.releases)
        self.assertEqual(check, "official")
        self.assertEqual(found, release)
        self.assertNotIn("unverified", found)
        self.assertEqual(examine_local_zip(self.policies, "EdgeTX", "renamed.zip", data, release["sha256"], self.releases)[1],
                         "official", "with its SHA-256 entered it is that release just the same")

    def refused(self, key, tab, data, expected="", releases=None, **values):
        with self.assertRaises(LocalZipError) as refused:
            examine_local_zip(self.policies, tab, "chosen.zip", data, expected, self.releases if releases is None else releases)
        self.assertEqual(refused.exception.key, key)
        if values:
            self.assertEqual(refused.exception.values, values)

    def test_the_package_of_a_published_release_is_taken_from_the_catalogue_whatever_its_layout(self):
        # A published release is that release even where the layout alone would name another
        # package: the former Package select would have taken it as whatever the pilot picked there.
        data = ethos_zip("grsuite/")
        listed = release_metadata(dict(self.published, tag="release/9.9.0", version="9.9.0", asset="gripora-lua-edgetx-9.9.0.zip",
                                       file="packages/lua-scripts/gripora-lua-edgetx-9.9.0.zip", size=len(data), sha256=sha(data)))
        self.assertEqual(detect_packages(self.policies, names(data)), ["ethos-suite"])
        found, check = examine_local_zip(self.policies, "EdgeTX", "chosen.zip", data, "", [listed])
        self.assertEqual((found["packageId"], check), ("lua-scripts", "official"))
        # A published Ethos release on the EdgeTX tab is refused with the tab it belongs to.
        ethos = ethos_zip("scripts/grsuite/")
        release = release_metadata(dict(packageId="ethos-suite", tag="release/2.3.1", version="2.3.1", language="en", channel="release",
                                        asset="gripora-lua-ethos-suite-2.3.1-en.zip",
                                        file="packages/ethos-suite/gripora-lua-ethos-suite-2.3.1-en.zip", size=len(ethos), sha256=sha(ethos)))
        self.refused("error.localOtherTab", "EdgeTX", ethos, releases=[release], name="Gripora Suite for Ethos", system="Ethos")

    def test_the_package_is_detected_from_the_layout_of_a_zip_that_is_no_published_release(self):
        # The case of a pilot who chose the Lua Scripts ZIP while the former Package select said another package.
        data = archive(dict(LUA, **{"SCRIPTS/GR/gr.lua": 'luaVersion = "2.3.0.1"'}))
        found, check = examine_local_zip(self.policies, "EdgeTX", "gripora-lua-edgetx-2.3.0.1.zip", data, "", self.releases)
        self.assertEqual((found["packageId"], found["version"], check), ("lua-scripts", "2.3.0.1", "unverified"))
        found, _ = examine_local_zip(self.policies, "Ethos", "ethos.zip", published_ethos_zip(), "", self.releases)
        self.assertEqual((found["packageId"], found["version"]), ("ethos-suite", "1.0.0"))
        for root in ("", "grsuite/", "scripts/grsuite/"):
            with self.subTest(root=root):
                found, _ = examine_local_zip(self.policies, "Ethos", "ethos.zip", ethos_zip(root), "", self.releases)
                self.assertEqual((found["packageId"], found["version"]), ("ethos-suite", "1.0.0"))

    def test_a_package_of_the_other_system_is_refused_with_the_tab_it_belongs_to(self):
        self.refused("error.localOtherTab", "EdgeTX", ethos_zip(), name="Gripora Suite for Ethos", system="Ethos")
        self.refused("error.localOtherTab", "Ethos", archive(LUA), name="Gripora Lua Scripts", system="EdgeTX")
        self.refused("error.hashMismatch", "EdgeTX", ethos_zip(), "0" * 64)  # the entered SHA-256 first, as before

    def test_a_zip_that_is_no_known_package_or_more_than_one_is_refused_naming_what_was_found(self):
        self.refused("error.localUnknown", "EdgeTX", archive({"README.md": "x", "SCRIPTS/TOOLS/other.lua": "y"}),
                     packages="Gripora Lua Scripts, Gripora Suite for Ethos", found="README.md, SCRIPTS")
        self.refused("error.localUnknown", "EdgeTX", archive({"SCRIPTS/TOOLS/gr.lua": "tool"}))  # half of the Lua Scripts
        self.refused("error.localUnknown", "Ethos", archive({"main.lua": "a", "grsuite/main.lua": "b"}))  # two Ethos roots
        self.refused("error.localAmbiguous", "EdgeTX", archive(dict(ETHOS, **LUA)),
                     packages="Gripora Lua Scripts, Gripora Suite for Ethos")
        self.refused("error.localUnreadable", "EdgeTX", b"not a zip at all, long enough to be read")

    def test_the_real_releases_are_detected_as_their_own_package(self):
        found = [(package, CATALOGUE.parent / file) for package, file, _ in REAL if (CATALOGUE.parent / file).is_file()]
        if not found:
            self.skipTest("no release ZIP downloaded")
        for package, path in found:
            with self.subTest(path=path.name):
                self.assertEqual(detect_packages(self.policies, names(path.read_bytes())), [package])

    def test_empty_hash_and_no_match_is_marked_unverified(self):
        data = archive(dict(LUA, **{"SCRIPTS/GR/gr.lua": 'luaVersion = "9.9.9"'}))
        found, check = examine_local_zip(self.policies, "EdgeTX", "mine.zip", data, "", self.releases)
        self.assertEqual(check, "unverified")
        self.assertIs(found["unverified"], True)
        self.assertEqual((found["channel"], found["version"], found["language"]), ("local", "9.9.9", "all"))
        self.assertEqual(release_metadata(dict(found)), found, "the journal accepts the record")

    def test_an_entered_hash_must_match_exactly(self):
        data = archive(LUA)
        for expected, key in (("0" * 64, "error.hashMismatch"), ("xyz", "error.hashFormat")):
            with self.subTest(expected=expected), self.assertRaises(LocalZipError) as refused:
                examine_local_zip(self.policies, "EdgeTX", "mine.zip", data, expected, self.releases)
            self.assertEqual(refused.exception.key, key)
        found, check = examine_local_zip(self.policies, "EdgeTX", "mine.zip", data, " " + sha(data).upper() + " ",
                                         self.releases)
        self.assertEqual(check, "checksum")
        self.assertNotIn("unverified", found)
        self.assertEqual(found["version"], "1.0.0")

    def test_a_hash_copied_from_github_with_its_prefix_is_read_as_the_bare_checksum(self):
        data = archive(LUA)
        digest = sha(data)
        for entered in ("sha256:" + digest, " SHA256: " + digest.upper(), "sha256:" + digest[:32] + " " + digest[32:]):
            with self.subTest(entered=entered):
                _, check = examine_local_zip(self.policies, "EdgeTX", "mine.zip", data, entered, self.releases)
                self.assertEqual(check, "checksum")
        for entered, key in (("sha256:" + "0" * 64, "error.hashMismatch"), ("sha256:" + digest[:57], "error.hashFormat")):
            with self.subTest(entered=entered), self.assertRaises(LocalZipError) as refused:
                examine_local_zip(self.policies, "EdgeTX", "mine.zip", data, entered, self.releases)
            self.assertEqual(refused.exception.key, key)

    def test_an_unreadable_version_is_recorded_as_unknown(self):
        data = archive(dict(ETHOS, **{"main.lua": "return {}"}))
        found, _ = examine_local_zip(self.policies, "Ethos", "mine.zip", data, "", self.releases)
        self.assertEqual(found["version"], UNKNOWN_VERSION)
        release_metadata(dict(found))

    def test_the_flag_and_unknown_belong_to_local_zips_only(self):
        release = self.published
        for change in ({"unverified": True}, {"version": UNKNOWN_VERSION}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                release_metadata(dict(release, **change))
        with self.assertRaises(ValueError):
            release_metadata(dict(release, channel="local", tag="local", file="", unverified=False))


class LocalZipWindow(unittest.TestCase):
    """The desktop window's local-ZIP steps with the dialogs answered by the test."""
    def setUp(self):
        try:
            self.root = tk.Tk()
        except tk.TclError as error:
            self.skipTest(f"no display: {error}")
        self.root.withdraw()
        self.settings = tempfile.TemporaryDirectory()
        self.card = tempfile.TemporaryDirectory()
        self.files = tempfile.TemporaryDirectory()
        populate(Path(self.card.name), EDGE_CARD)
        catalogue = Catalogue(catalogue_path())
        self.questions = []
        self.answer = True
        self.patches = [
            patch.object(i18n, "settings_path", lambda: Path(self.settings.name) / "settings.json"),
            patch.object(catalogue, "refresh", lambda: catalogue.releases),
            patch("app.detect.find_cards", return_value=[]),
            patch("app.detect.usb_hint", return_value=None),
            patch("app.update_check.check", return_value=None),
            patch("tkinter.messagebox.askyesno", side_effect=self.ask),
            patch("tkinter.messagebox.showerror", side_effect=lambda title, message, **kwargs: self.errors.append(message)),
        ]
        self.errors = []
        for item in self.patches:
            item.start()
        i18n.load("en")
        self.app = App(self.root, catalogue)
        self.app.store = CardStore(self.card.name)
        self.app.info = recognise(self.app.store)
        self.app.render()
        started = time.monotonic()
        self.settle(lambda: time.monotonic() - started > 0.6)

    def tearDown(self):
        if hasattr(self, "root"):
            self.root.destroy()
            del self.app, self.root
            gc.collect()
            for item in reversed(self.patches):
                item.stop()
            i18n.load("en")
            for folder in (self.card, self.settings, self.files):
                folder.cleanup()

    def ask(self, title, message, **kwargs):
        self.questions.append((message, kwargs))
        return self.answer

    def settle(self, until=lambda: True, seconds=30):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            self.root.update()
            if not self.app.busy and until():
                return
            time.sleep(0.02)
        self.fail("the window did not settle: " + self.app.status.get())

    def install(self, data, expected):
        path = Path(self.files.name) / "chosen.zip"
        path.write_bytes(data)
        with patch("tkinter.filedialog.askopenfilename", return_value=str(path)), \
             patch("tkinter.simpledialog.askstring", return_value=expected):
            self.app.install_local()
            if expected is not None:  # Cancel at the prompt ends it there
                self.settle(lambda: bool(self.questions) or bool(self.errors))
            self.settle()

    def log(self):
        return self.app.log.get("1.0", "end")

    def test_no_match_warns_and_cancel_installs_nothing(self):
        self.answer = False
        before = self.app.store.read("SCRIPTS/GR/old.lua")
        self.install(archive(dict(LUA, **{"SCRIPTS/GR/gr.lua": 'luaVersion = "9.9.9"'})), "")
        self.assertEqual(len(self.questions), 1)
        message, options = self.questions[0]
        self.assertTrue(message.startswith(i18n.t("local.unverified")), message)
        self.assertIn("9.9.9", message)
        self.assertEqual(options.get("default"), "no", "No is the default answer")
        self.assertIn("Package: Gripora Lua Scripts\nVersion: 9.9.9", self.app.local_found.get())
        self.assertIn(i18n.t("local.unverified"), self.app.local_found.get())
        self.assertIn(i18n.t("local.cancelled"), self.log())
        self.assertNotIn("verified and installed", self.log())
        self.assertIsNone(self.app.store.read("GRUPDATE/transaction.json"))
        self.assertEqual(self.app.store.read("SCRIPTS/GR/old.lua"), before, "nothing on the card changed")
        self.assertIsNone(Installer(self.app.catalog.policies, self.app.store).pending())

    def test_no_match_confirmed_installs_and_never_says_verified(self):
        self.install(archive(dict(LUA, **{"SCRIPTS/GR/gr.lua": 'luaVersion = "9.9.9"'})), "")
        self.assertEqual(self.errors, [])
        self.assertIn("9.9.9", self.app.store.read("SCRIPTS/GR/gr.lua").decode())
        self.assertIn(i18n.t("local.doneUnverified"), self.log())
        self.assertNotIn("verified and installed", self.log())

    def test_a_published_release_without_hash_installs_as_that_release(self):
        release, data = published()
        self.app.catalog.releases = self.app.catalog.releases + [release]
        self.install(data, "")
        message, options = self.questions[0]
        self.assertNotIn(i18n.t("local.unverified"), message)
        self.assertIn(release["version"], message)
        self.assertIn(i18n.t("local.checkOfficial"), self.app.local_found.get())
        self.assertIn(i18n.t("local.done"), self.log())
        self.assertIn(release["version"], self.app.store.read("SCRIPTS/GR/gr.lua").decode())

    def test_a_wrong_hash_is_refused_before_any_question(self):
        self.install(archive(LUA), "0" * 64)
        self.assertEqual(self.questions, [])
        self.assertEqual(self.errors, [i18n.t("error.hashMismatch")])
        self.assertIsNone(self.app.store.read("GRUPDATE/transaction.json"))

    def test_cancel_at_the_checksum_prompt_does_nothing(self):
        self.install(archive(LUA), None)
        self.assertEqual((self.questions, self.errors, self.app.local_found.get()), ([], [], ""))

    def test_a_tab_switch_clears_what_was_found(self):
        self.app.local_found.set("Version: 1.2.0")
        self.app.choose_tab("Ethos")
        self.assertEqual(self.app.local_found.get(), "", "the findings were checked against the other tab")
        self.assertEqual(str(self.app.local_button["state"]), "disabled", "an EdgeTX card takes no ZIP on the Ethos tab")

    def test_the_detected_package_is_shown_and_named_in_the_question(self):
        # A Lua Scripts ZIP with no package to choose: the case the former Package select refused only at the install.
        self.answer = False
        self.install(archive(dict(LUA, **{"SCRIPTS/GR/gr.lua": 'luaVersion = "2.3.0.1"'})), "")
        self.assertEqual(self.errors, [])
        self.assertTrue(self.app.local_found.get().startswith("Package: Gripora Lua Scripts\nVersion: 2.3.0.1\n"),
                        self.app.local_found.get())
        self.assertIn("Gripora Lua Scripts 2.3.0.1", self.questions[0][0])
        self.assertIn("Local ZIP: Gripora Lua Scripts 2.3.0.1.", self.log())

    def test_a_suite_zip_is_detected_and_installed(self):
        self.install(archive(SUITE), "")
        self.assertEqual(self.errors, [])
        self.assertIn("Gripora Lua Scripts 1.0.0", self.questions[0][0])
        self.assertEqual(recognise(self.app.store)["packages"]["lua-scripts"][0], "1.0.0")

    def test_an_ethos_zip_on_the_edgetx_tab_is_refused_with_the_tab_before_any_question(self):
        self.install(archive(ETHOS), "")
        self.assertEqual(self.questions, [])
        self.assertEqual(self.errors, [i18n.t("error.localOtherTab", name="Gripora Suite for Ethos", system="Ethos")])
        self.assertIn("switch to the Ethos tab", self.errors[0])
        self.assertEqual(self.app.local_found.get(), "")
        self.assertIsNone(self.app.store.read("GRUPDATE/transaction.json"))

    def test_an_unknown_zip_is_refused_before_any_question(self):
        self.install(archive({"README.md": "x"}), "")
        self.assertEqual(self.questions, [])
        self.assertEqual(len(self.errors), 1)
        self.assertTrue(self.errors[0].startswith("This ZIP is not a package the updater knows"), self.errors[0])
        self.assertIn("README.md", self.errors[0])
        self.assertIsNone(self.app.store.read("GRUPDATE/transaction.json"))

    def test_an_unreadable_version_shows_unknown(self):
        data = archive(dict(LUA, **{"SCRIPTS/GR/gr.lua": "no version"}))
        self.answer = False
        self.install(data, sha(data))
        self.assertIn("Version: unknown", self.app.local_found.get())
        self.assertIn(i18n.t("local.checkChecksum"), self.app.local_found.get())
        self.assertNotIn(i18n.t("local.unverified"), self.questions[0][0])


if __name__ == "__main__":
    unittest.main(verbosity=2)
