"""Regression tests for the pinned, source-derived development channel."""
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import zipfile

from core import Catalogue, Installer, LocalZipError, detect_packages, policy_for_release, prepare, recognise, sha
from development import (Branch, SourceTree, build_archive, discover_branches,
                         discover_languages, download_and_build, examine_local_zip)
from self_test import CATALOGUE, EDGE_CARD, FaultStore, populate

SHA = "1234567890abcdef1234567890abcdef12345678"
BRANCH = Branch("feature/test-branch", SHA)
LUA = {
    "src/SCRIPTS/TOOLS/gr.lua": "return 1",
    "src/SCRIPTS/GR/gr.lua": 'luaVersion = "2.3.0.1"',
    "src/SCRIPTS/GR/settings.lua": "new default",
}
ETHOS = {
    "src/grsuite/main.lua": 'local version = {major = 2, minor = 3, revision = 1, suffix = ""}',
    "src/grsuite/lib/build_info.lua": 'build_info.version = {major = 2, minor = 3, revision = 1, suffix = ""}',
    "src/grsuite/i18n/en.json": json.dumps({"foo": {"english": "Hello"}}),
    "src/grsuite/lib/code.lua": 'return "@i18n(foo)@", "@i18n(missing)@"',
    "src/grsuite/audio/en/beep.wav": b"tone",
}
def source_archive(package, files, commit=SHA):
    prefix = {"lua-scripts": "gripora-lua-edgetx", "ethos-suite": "gripora-lua-ethos-suite"}[package] + "-" + commit + "/"
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for name, value in files.items():
            archive.writestr(prefix + name, value)
    return output.getvalue()


class DevelopmentTests(unittest.TestCase):
    def setUp(self):
        self.policies = Catalogue(CATALOGUE).policies

    def test_branch_default_and_pinned_locales(self):
        def response(url, _limit):
            if "/git/trees/" in url:
                self.assertIn(SHA, url)
                return json.dumps({"tree": [{"path": p, "type": "blob"} for p in ETHOS], "truncated": False}).encode()
            if "/branches?" in url:
                return json.dumps([{"name": BRANCH.name, "commit": {"sha": SHA}},
                                   {"name": "master", "commit": {"sha": "a" * 40}}]).encode()
            return b'{"default_branch":"master"}'
        with patch("development.fetch", side_effect=response):
            branches = discover_branches("ethos-suite")
            self.assertTrue(branches[0].default)
            self.assertEqual(branches[1], BRANCH)
            self.assertEqual(discover_languages("ethos-suite", BRANCH), ["en"])

    def test_exact_commit_archive_and_traversal(self):
        with zipfile.ZipFile(io.BytesIO(source_archive("lua-scripts", LUA, "a" * 40))) as archive:
            with self.assertRaisesRegex(ValueError, "selected commit"):
                SourceTree(archive, "lua-scripts", SHA)
        malicious = dict(LUA, **{"src/SCRIPTS/GR/../../MODELS/pilot.yml": "bad"})
        with self.assertRaises(ValueError):
            build_archive(self.policies, "lua-scripts", BRANCH, "all", source_archive("lua-scripts", malicious))

    def test_source_download_uses_sha_only(self):
        class Response(io.BytesIO):
            def geturl(self):
                return "https://codeload.github.com/gripora-project/gripora-lua-edgetx/zip/" + SHA
        data = source_archive("lua-scripts", LUA)
        with patch("development.urlopen", return_value=Response(data)) as get:
            release, generated = download_and_build(self.policies, "lua-scripts", BRANCH, "all")
        self.assertIn("/zip/" + SHA, get.call_args.args[0].full_url)
        self.assertNotIn(BRANCH.name, get.call_args.args[0].full_url)
        self.assertEqual(release["sourceBuild"]["commit"], SHA)
        self.assertGreater(len(generated), 0)

    def test_repeatable_build_local_zip_and_resume(self):
        source = source_archive("lua-scripts", LUA)
        release, data = build_archive(self.policies, "lua-scripts", BRANCH, "all", source)
        rebuilt, repeated = build_archive(self.policies, "lua-scripts", BRANCH, "all", source)
        self.assertEqual((release, data), (rebuilt, repeated))
        self.assertEqual(examine_local_zip(self.policies, "EdgeTX", release["asset"], data, sha(data)), (release, "checksum"))
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            populate(root, EDGE_CARD)
            store = FaultStore(root)
            installer = Installer(self.policies, store)
            store.fault = lambda path: path.startswith("GRUPDATE/staging/") and path.endswith("gr.lua")
            with self.assertRaises(OSError):
                installer.install(release, data)
            self.assertEqual(installer.pending()["release"]["sourceBuild"]["commit"], SHA)
            store.fault = None
            installer.resume(repeated)
            self.assertIn(SHA[:12], recognise(store)["packages"]["lua-scripts"][0])
            self.assertEqual(store.read("SCRIPTS/GR/settings.lua"), b"pilot settings")
            self.assertIsNone(installer.pending())

    def test_local_zip_entered_sha256_must_match(self):
        release, data = build_archive(self.policies, "lua-scripts", BRANCH, "all", source_archive("lua-scripts", LUA))
        for expected, key in (("0" * 64, "error.hashMismatch"), ("not a hash", "error.hashFormat"), ("a" * 63, "error.hashFormat")):
            with self.subTest(expected=expected), self.assertRaises(LocalZipError) as refused:
                examine_local_zip(self.policies, "EdgeTX", release["asset"], data, expected)
            self.assertEqual(refused.exception.key, key)
        self.assertEqual(examine_local_zip(self.policies, "EdgeTX", release["asset"], data,
                                           sha(data).upper()), (release, "checksum"))
        # Without a SHA-256 the exported build keeps its provenance and is marked unverified.
        unchecked, check = examine_local_zip(self.policies, "EdgeTX", release["asset"], data, "  ")
        self.assertEqual(check, "unverified")
        self.assertEqual(unchecked, dict(release, unverified=True))

    def test_ethos_warning_and_runtime_version(self):
        release, data = build_archive(self.policies, "ethos-suite", BRANCH, "en", source_archive("ethos-suite", ETHOS))
        warning = release["sourceBuild"]["translationWarnings"]
        self.assertEqual(warning, {"keys": 1, "occurrences": 1, "examples": ["missing"]})
        records, contents, _ = prepare(policy_for_release(self.policies, release), release, data)
        self.assertGreater(len(records), 0)
        self.assertIn(b'Hello', contents["scripts/grsuite/lib/code.lua"])
        self.assertIn(b'@i18n(missing)@', contents["scripts/grsuite/lib/code.lua"])
        self.assertIn(SHA[:12].encode(), contents["scripts/grsuite/lib/build_info.lua"])

    def test_ethos_build_carries_the_gripora_manifest(self):
        release, data = build_archive(self.policies, "ethos-suite", BRANCH, "en", source_archive("ethos-suite", ETHOS))
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            manifest = json.loads(archive.read("ethos_lua_manifest.json"))
            names = archive.namelist()
        self.assertEqual((manifest["key"], manifest["folder"], manifest["files"]),
                         ("org.gripora.ethos-suite", "grsuite", ["**"]))
        self.assertEqual(detect_packages(self.policies, names), ["ethos-suite"])

    def test_lua_scripts_build_names_its_commit(self):
        release, data = build_archive(self.policies, "lua-scripts", BRANCH, "all", source_archive("lua-scripts", LUA))
        self.assertEqual(release["sourceBuild"]["layout"], "gr")
        self.assertTrue(release["version"].startswith("2.3.0.1-feature-test-branch-" + SHA[:12]), release["version"])
        _, contents, _ = prepare(policy_for_release(self.policies, release), release, data)
        self.assertIn(release["version"].encode(), contents["SCRIPTS/GR/gr.lua"])
        self.assertNotIn("SCRIPTS/GR/settings.lua", contents, "the pilot's settings are never installed over")


if __name__ == "__main__":
    unittest.main(verbosity=2)
