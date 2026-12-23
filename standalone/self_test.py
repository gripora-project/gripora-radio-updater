"""Regression and packaged executable checks for the native installer."""
import io
import json
import shutil
import os
from pathlib import Path
import tempfile
import time
import tkinter as tk
import unittest
from unittest.mock import patch
import zipfile

import core
from core import CardStore, Catalogue, Installer, local_release, prepare, recognise

CATALOGUE = Path(__file__).resolve().parents[1] / "dist" / "catalog.json"
# The Lua Scripts stand for any package in the installer tests: owned trees, entry files outside
# them (SCRIPTS/TOOLS, SCRIPTS/FUNCTIONS) and a protected settings file.
SUITE = {
    "SCRIPTS/TOOLS/gr.lua": "return '/SCRIPTS/GR/tool.lua'",
    "SCRIPTS/FUNCTIONS/grbg.lua": "background",
    "SCRIPTS/GR/gr.lua": 'luaVersion = "1.0.0"',
    "SCRIPTS/GR/lib/feature.lua": "new code",
    "SCRIPTS/GR/settings.lua": "should not overwrite",
}
LUA = {"SCRIPTS/TOOLS/gr.lua": "new entry", "SCRIPTS/GR/gr.lua": 'luaVersion = "1.0.0"',
       "SCRIPTS/GR/settings.lua": "should not overwrite", "WIDGETS/GrTool/main.lua": "new widget"}
ETHOS = {"main.lua": 'major = 1\nminor = 0\nrevision = 0\nsuffix = ""',
         "lib/code.lua": "new code", "audio/en/new.wav": "sound"}
EDGE_CARD = {
    "RADIO/radio.yml": "board: TX16S\nsemver: 2.12.2",
    "MODELS/model.yml": "pilot model",
    "SCRIPTS/TOOLS/gr.lua": "old entry",
    "SCRIPTS/TOOLS/gr.luac": "old bytecode",
    "SCRIPTS/GR/gr.lua": 'luaVersion = "0.9"',
    "SCRIPTS/GR/settings.lua": "pilot settings",
    "SCRIPTS/GR/old.lua": "old code",
    "SCRIPTS/FUNCTIONS/pilot.lua": "pilot function",
}
ETHOS_CARD = {"radio.bin": "marker", "models/model.bin": "pilot model",
              "scripts/grsuite/main.lua": "old entry", "scripts/grsuite/lib/obsolete.lua": "old code",
              "scripts/other/main.lua": "other script"}


# The snapshot a package is given in the window tests when its repository has published nothing yet
# (gripora-lua-edgetx so far). It is listed and offered, never downloaded.
SYNTHETIC_SNAPSHOTS = {
    "lua-scripts": dict(packageId="lua-scripts", tag="snapshot/0.0.5", version="0.0.5", language="all",
                        channel="snapshot", asset="gripora-lua-edgetx-snapshot-0.0.5.zip",
                        file="packages/lua-scripts/gripora-lua-edgetx-snapshot-0.0.5.zip", size=1000,
                        published="2026-11-22T09:15:16Z", sha256="0" * 63 + "1"),
    "ethos-suite": dict(packageId="ethos-suite", tag="snapshot/0.0.5", version="0.0.5", language="en",
                        channel="snapshot", asset="gripora-lua-ethos-suite-0.0.5-en.zip",
                        file="packages/ethos-suite/gripora-lua-ethos-suite-0.0.5-en.zip", size=1000,
                        published="2026-11-22T09:15:16Z", sha256="0" * 63 + "2"),
}


def with_snapshots(catalogue):
    """Adds a made-up snapshot for every package the catalogue offers nothing of, so the window tests
    have a row with a version whatever has been published."""
    offered = {row["packageId"] for row in catalogue.releases}
    for package, row in SYNTHETIC_SNAPSHOTS.items():
        if package not in offered:
            catalogue.releases = catalogue.releases + [core.release_metadata(dict(row))]
            catalogue.urls[row["file"]] = "https://example.invalid/" + row["file"]
    return catalogue


def with_releases(catalogue, versions=("0.0.48", "0.0.47")):
    """Adds releases to a catalogue made from its own snapshots, for the window tests that need
    them: Gripora has published snapshots only so far."""
    with_snapshots(catalogue)
    added = []
    for snapshot in {row["packageId"] + row["language"]: row for row in catalogue.releases}.values():
        for version in versions:
            asset = ("gripora-lua-edgetx-" + version + ".zip" if snapshot["packageId"] == "lua-scripts"
                     else f"gripora-lua-ethos-suite-{version}-{snapshot['language']}.zip")
            added.append(dict(snapshot, tag="release/" + version, version=version, channel="release",
                              asset=asset, file=f"packages/{snapshot['packageId']}/{asset}"))
            # Offered for download as the snapshot is (never fetched in these tests).
            catalogue.urls[added[-1]["file"]] = "https://example.invalid/" + added[-1]["file"]
    catalogue.releases = added + catalogue.releases
    return catalogue


def archive(files):
    handle = io.BytesIO()
    with zipfile.ZipFile(handle, "w", compression=zipfile.ZIP_DEFLATED) as output:
        for path, data in files.items():
            output.writestr(path, data)
    return handle.getvalue()


def populate(root, files):
    for path, data in files.items():
        dest = root / path
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_text(data, encoding="utf-8")


class FaultStore(CardStore):
    """Fails a chosen write, rename or removal, and counts what reaches the card."""
    fault = None

    def __init__(self, root):
        super().__init__(root)
        self.writes, self.written, self.moves = [], 0, []

    def write(self, path, data):
        if self.fault and self.fault(path):
            raise OSError("Injected write failure")
        self.writes.append(path)
        self.written += len(data)
        super().write(path, data)

    def move(self, source, destination):
        if self.fault and self.fault(destination):
            raise OSError("Injected move failure")
        self.moves.append(destination)
        super().move(source, destination)


class NativeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        populate(self.root, EDGE_CARD)
        self.store = FaultStore(self.root)
        self.catalogue = Catalogue(CATALOGUE)
        self.installer = Installer(self.catalogue.policies, self.store)

    def tearDown(self):
        self.temp.cleanup()

    def install(self, package, files):
        data = archive(files)
        self.installer.install(local_release(package, "local.zip", data), data)

    def test_suite_preserves_pilot_files(self):
        self.install("lua-scripts", SUITE)
        self.assertEqual(self.store.read("SCRIPTS/GR/lib/feature.lua"), b"new code")
        self.assertEqual(self.store.read("SCRIPTS/GR/settings.lua"), b"pilot settings")
        self.assertEqual(self.store.read("SCRIPTS/FUNCTIONS/pilot.lua"), b"pilot function")
        self.assertEqual(self.store.read("MODELS/model.yml"), b"pilot model")
        self.assertIsNone(self.store.kind("SCRIPTS/TOOLS/gr.luac"))
        self.assertIsNone(self.store.kind("SCRIPTS/GR/old.lua"))
        self.assertIsNone(self.installer.pending())
        self.assertEqual(recognise(self.store)["packages"]["lua-scripts"], ("1.0.0", "all"))

    def test_lua_scripts_preserve_settings(self):
        self.install("lua-scripts", LUA)
        self.assertEqual(self.store.read("SCRIPTS/GR/settings.lua"), b"pilot settings")
        self.assertIsNone(self.store.kind("SCRIPTS/GR/old.lua"))
        self.assertEqual(self.store.read("SCRIPTS/TOOLS/gr.lua"), b"new entry")

    def test_ethos(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            populate(root, ETHOS_CARD)
            store = CardStore(root)
            data = archive(ETHOS)
            Installer(self.catalogue.policies, store).install(local_release("ethos-suite", "local.zip", data), data)
            self.assertEqual(store.read("scripts/grsuite/lib/code.lua"), b"new code")
            self.assertIsNone(store.kind("scripts/grsuite/lib/obsolete.lua"))
            self.assertEqual(store.read("scripts/other/main.lua"), b"other script")
            self.assertEqual(store.read("models/model.bin"), b"pilot model")

    def test_invalid_archive_refused_without_writes(self):
        for bad in ("../MODELS/model.yml", "MODELS/model.yml", "SCRIPTS/GR/lib/FEATURE.lua"):
            with self.subTest(path=bad):
                data = archive(dict(SUITE, **{bad: "bad"}))
                with self.assertRaises(ValueError):
                    self.installer.install(local_release("lua-scripts", "local.zip", data), data)
                self.assertIsNone(self.store.kind("GRUPDATE"))
                self.assertEqual(self.store.read("SCRIPTS/TOOLS/gr.lua"), b"old entry")
        data = archive(SUITE)
        release = local_release("lua-scripts", "local.zip", data)
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            self.installer.install(release, data + b"x")

    def test_stage_failure_then_resume(self):
        data = archive(SUITE)
        release = local_release("lua-scripts", "local.zip", data)
        self.store.fault = lambda path: path.startswith("GRUPDATE/staging/") and path.endswith("feature.lua")
        with self.assertRaisesRegex(OSError, "Injected"):
            self.installer.install(release, data)
        self.assertEqual(self.installer.pending()["phase"], "staging")
        self.assertEqual(self.store.read("SCRIPTS/TOOLS/gr.lua"), b"old entry")
        self.store.fault = None
        with self.assertRaises(ValueError):
            self.installer.resume(data + b"x")
        self.installer.resume(data)
        self.assertEqual(self.store.read("SCRIPTS/GR/lib/feature.lua"), b"new code")
        self.assertIsNone(self.installer.pending())

    def test_apply_failure_resume_and_refuse_cancel(self):
        data = archive(SUITE)
        release = local_release("lua-scripts", "local.zip", data)
        self.store.fault = lambda path: path == "SCRIPTS/GR/lib/feature.lua"
        with self.assertRaisesRegex(OSError, "Injected"):
            self.installer.install(release, data)
        self.assertEqual(self.installer.pending()["phase"], "applying")
        with self.assertRaises(ValueError):
            self.installer.cancel()
        self.store.fault = None
        self.installer.resume()
        self.assertEqual(self.store.read("SCRIPTS/TOOLS/gr.lua"), SUITE["SCRIPTS/TOOLS/gr.lua"].encode())

    def test_capacity_failure_refuses_before_any_write(self):
        # The free space the system reports is what the check reads; a full card is simulated there.
        # Staging needs the space (files are then moved into place), so it is checked before the
        # first write and a full card is left exactly as it was.
        data = archive(SUITE)
        full = shutil.disk_usage(self.root)._replace(free=0)
        with patch.object(core.shutil, "disk_usage", return_value=full):
            with self.assertRaisesRegex(ValueError, "Not enough free space"):
                self.installer.install(local_release("lua-scripts", "local.zip", data), data)
        self.assertEqual(self.store.writes, [])
        self.assertIsNone(self.store.kind("GRUPDATE"))
        self.assertEqual(self.store.read("SCRIPTS/TOOLS/gr.lua"), b"old entry")

    def test_foreign_state_refused(self):
        populate(self.root, {"GRUPDATE/foreign.txt": "keep"})
        with self.assertRaisesRegex(ValueError, "Unrecognised"):
            self.install("lua-scripts", SUITE)
        self.assertEqual(self.store.read("GRUPDATE/foreign.txt"), b"keep")

    def assert_preflight_refuses(self, conflict):
        populate(self.root, {conflict: "pilot data"})
        data = archive(SUITE)
        with self.assertRaisesRegex(ValueError, "blocks"):
            self.installer.install(local_release("lua-scripts", "local.zip", data), data)
        self.assertEqual(self.installer.pending()["phase"], "ready")
        self.assertEqual(self.store.read("SCRIPTS/TOOLS/gr.lua"), b"old entry")
        self.assertEqual(self.store.read(conflict), b"pilot data")
        self.installer.cancel()
        self.assertIsNone(self.store.kind("GRUPDATE"))
        self.assertEqual(self.store.read(conflict), b"pilot data")

    def test_preflight_refuses_file_where_directory_goes(self):
        (self.root / "SCRIPTS/FUNCTIONS/pilot.lua").unlink()
        (self.root / "SCRIPTS/FUNCTIONS").rmdir()
        self.assert_preflight_refuses("SCRIPTS/FUNCTIONS")

    def test_preflight_refuses_directory_where_file_goes(self):
        self.assert_preflight_refuses("SCRIPTS/FUNCTIONS/grbg.lua/pilot.txt")

    def test_orphan_scratch_folder_does_not_block(self):
        for orphan in ("GRUPDATE/native-writes/tmpabcd", "GRUPDATE/native-writes"):
            with self.subTest(orphan=orphan):
                with tempfile.TemporaryDirectory() as directory:
                    root = Path(directory)
                    populate(root, EDGE_CARD)
                    if orphan.endswith("tmpabcd"):
                        populate(root, {orphan: "partial journal"})
                    else:
                        (root / orphan).mkdir(parents=True)
                    store = CardStore(root)
                    installer = Installer(self.catalogue.policies, store)
                    self.assertIsNone(installer.pending())
                    data = archive(SUITE)
                    installer.install(local_release("lua-scripts", "local.zip", data), data)
                    self.assertIsNone(store.kind("GRUPDATE"))

    def test_hosted_fallback_and_digest(self):
        release = self.catalogue.cached[0]
        package = CATALOGUE.parent / release["file"]
        if not package.is_file():
            self.skipTest("Real package ZIP is not cached.")
        source = json.loads(CATALOGUE.read_text(encoding="utf-8"))
        catalogue = Catalogue(CATALOGUE, "https://example.invalid/updater/")
        base = "https://example.invalid/updater/"
        def response(url, limit, timeout=20):
            if url == base + "catalog.json":
                return json.dumps(source).encode()
            if url == base + release["file"]:
                return package.read_bytes()
            if "/releases/assets/" in url:
                return json.dumps(dict(name=release["asset"], size=release["size"], digest="sha256:" + release["sha256"])).encode()
            raise OSError("GitHub offline")
        with patch("core.fetch", side_effect=response):
            self.assertEqual(len(catalogue.refresh()), len(source["releases"]))
            self.assertEqual(catalogue.source, "Hosted catalogue")
            self.assertEqual(catalogue.download(release), package.read_bytes())
    def test_real_archives(self):
        # Only packages whose repository has published something have a real ZIP (gripora-lua-edgetx
        # has not yet); the Ethos suite has one.
        published = {r["packageId"] for r in self.catalogue.cached}
        self.assertIn("ethos-suite", published)
        for package in self.catalogue.policies:
            if package not in published:
                print(f"\n{package}: no published release, no real archive to check", end="")
                continue
            release = next(r for r in self.catalogue.cached if r["packageId"] == package)
            path = CATALOGUE.parent / release["file"]
            if not path.is_file():
                self.skipTest("Real package ZIPs are not cached.")
            records, _, _ = prepare(self.catalogue.policies[package], release, path.read_bytes())
            self.assertGreater(len(records), 10)
            if os.environ.get("REAL_PACKAGES") == "1":
                with tempfile.TemporaryDirectory() as directory:
                    root = Path(directory)
                    populate(root, ETHOS_CARD if package == "ethos-suite" else EDGE_CARD)
                    store = CardStore(root)
                    installer = Installer(self.catalogue.policies, store)
                    installer.install(release, path.read_bytes())
                    self.assertIsNone(installer.pending())
                    self.assertIn(package, recognise(store)["packages"])
                    protected_path = "models/model.bin" if package == "ethos-suite" else "MODELS/model.yml"
                    self.assertEqual(store.read(protected_path), b"pilot model")


def smoke(catalogue_path, result):
    """Run from the actual windowed executable on a disposable directory."""
    from app import App
    catalog = Catalogue(catalogue_path)
    root = tk.Tk()
    root.withdraw()
    try:
        app = App(root, catalog)
        root.update_idletasks()
        if len(app.rows) != len(catalog.policies):
            raise RuntimeError("Package UI missing.")
        if "version unknown" in root.title():
            raise RuntimeError("Version label missing from the package.")
        import i18n
        if i18n.t("card.title") == "card.title" or any(not i18n.folder().joinpath(code + ".json").is_file() for code in i18n.languages):
            raise RuntimeError("Translations missing from the package.")
        if not catalogue_path.with_name("images").joinpath("favicon-192.png").is_file():
            raise RuntimeError("Icon missing from the package.")
        import ethos_usb
        import tls
        if not ethos_usb.available():
            raise RuntimeError("USB HID support missing from the package: " + str(ethos_usb.IMPORT_ERROR))
        if not tls.ACTIVE.startswith("operating system"):
            raise RuntimeError("System certificate store not in use: " + tls.ACTIVE)
    finally:
        root.destroy()
    catalog.refresh()
    # The Lua Scripts where they are published, else the Ethos suite (gripora-lua-edgetx has no
    # release yet); a release where there is one, else a snapshot.
    package = next(p for p in ("lua-scripts", "ethos-suite") if any(r["packageId"] == p for r in catalog.releases))
    offered = [r for r in catalog.releases if r["packageId"] == package]
    release = next((r for r in offered if r["channel"] == "release"), offered[0])
    data = catalog.download(release)
    with tempfile.TemporaryDirectory() as directory:
        card = Path(directory)
        populate(card, EDGE_CARD if package == "lua-scripts" else ETHOS_CARD)
        store = CardStore(card)
        installer = Installer(catalog.policies, store)
        installer.install(release, data)
        if package == "lua-scripts":
            assert store.read("SCRIPTS/GR/settings.lua") == b"pilot settings"
            assert store.read("MODELS/model.yml") == b"pilot model"
        else:
            assert store.read("models/model.bin") == b"pilot model"
        assert installer.pending() is None
        assert package in recognise(store)["packages"]
    result.write_text(json.dumps(dict(metadata=len(catalog.releases), installed=release["asset"],
                                      source=catalog.source, checks="UI, direct HTTPS, archive, install, protected data, journal cleanup")),
                      encoding="utf-8")


def smoke_development(catalogue_path, result):
    """Drive the actual Tkinter branch dialog on a disposable native card."""
    from app import App
    catalog = Catalogue(catalogue_path)
    root = tk.Tk()
    root.withdraw()
    errors, completed = [], []
    deadline = time.monotonic() + 150
    with tempfile.TemporaryDirectory() as directory:
        card = Path(directory)
        populate(card, EDGE_CARD)
        app = App(root, catalog)
        app.store = CardStore(card)
        app.info = recognise(app.store)
        app.render()
        targets = ["master"]
        stage = "open"
        chosen = None
        dialog = None

        def step():
            nonlocal stage, chosen, dialog
            try:
                if errors:
                    raise RuntimeError(errors[0])
                if time.monotonic() > deadline:
                    raise RuntimeError(f"Development UI test timed out at {stage}.")
                if not app.busy:
                    if stage == "open":
                        if not targets:
                            root.quit()
                            return
                        app.open_development()
                        dialog = app.development_dialog
                        dialog.window.withdraw()
                        package_name = next(name for name, key in dialog.packages.items() if key == "lua-scripts")
                        dialog.package.set(package_name)
                        dialog.load_branches()
                        stage = "select"
                    elif stage == "select" and dialog.branches:
                        target = targets[0]
                        label = next(label for label, branch in dialog.branches.items() if branch.name == target)
                        if not dialog.current_branch or dialog.current_branch.name != target:
                            dialog.branch.set(label)
                            dialog.choose_branch()
                        chosen = dialog.branches[label]
                        stage = "build"
                    elif stage == "build" and dialog.current_branch == chosen and dialog.languages:
                        dialog.language.set("all")
                        dialog.build(True)
                        stage = "installed"
                    elif stage == "installed" and dialog.closed:
                        info = recognise(app.store)
                        if (chosen.commit[:12] not in info["packages"]["lua-scripts"][0]
                                or Installer(catalog.policies, app.store).pending() is not None
                                or app.store.read("SCRIPTS/GR/settings.lua") != b"pilot settings"
                                or app.store.read("MODELS/model.yml") != b"pilot model"):
                            raise RuntimeError("Development UI installation verification failed.")
                        completed.append({"branch": targets.pop(0), "commit": chosen.commit})
                        stage = "open"
                root.after(100, step)
            except Exception as error:
                errors.append(str(error))
                root.quit()

        try:
            with patch("tkinter.messagebox.askyesno", return_value=True), \
                 patch("tkinter.messagebox.showerror", side_effect=lambda title, message, **kwargs: errors.append(message)):
                root.after(500, step)
                root.mainloop()
            if errors or len(completed) != 1:
                raise RuntimeError("; ".join(errors) or "The development installation did not complete.")
            assert app.store.read("SCRIPTS/GR/gr.lua") is not None
            result.write_text(json.dumps({"installed": completed, "checks": "actual branch dialog, pinned HTTPS source download, build, install, protected data, journal cleanup"}), encoding="utf-8")
        finally:
            root.destroy()

if __name__ == "__main__":
    unittest.main(verbosity=2)
