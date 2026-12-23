"""Downloads: tried again after a lost connection only, and the last verified ZIP of each package kept."""
import http.client
import io
import os
from pathlib import Path
import ssl
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import HTTPError, URLError

import core
from core import Cancelled, Catalogue, fetch, sha
from self_test import CATALOGUE, LUA, archive
from zip_cache import ZipCache

DATA = archive(LUA)
RELEASE = dict(packageId="lua-scripts", tag="release/2.3.0", version="2.3.0", language="all", channel="release",
               asset="gripora-lua-edgetx-2.3.0.zip", file="packages/lua-scripts/gripora-lua-edgetx-2.3.0.zip",
               size=len(DATA), sha256=sha(DATA))


class Downloads(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.catalogue = Catalogue(CATALOGUE)
        self.catalogue.releases = [RELEASE]
        self.catalogue.urls = {RELEASE["file"]: "https://github.com/x.zip"}
        self.catalogue.zips = ZipCache(self.folder.name)
        self.calls, self.slept = 0, []
        sleep = patch.object(core.time, "sleep", self.slept.append)
        sleep.start()
        self.addCleanup(sleep.stop)

    def download(self, *answers, **options):
        """Each request gets the next answer, the last one again: bytes, or an error to raise."""
        self.calls = 0

        def answer(url, limit, timeout=20):
            found = answers[min(self.calls, len(answers) - 1)]
            self.calls += 1
            if isinstance(found, Exception):
                raise found
            return found
        with patch.object(core, "fetch", answer):
            return self.catalogue.download(RELEASE, **options)

    def test_a_lost_connection_is_tried_again_up_to_three_tries(self):
        self.assertEqual(self.download(URLError(ConnectionResetError()), TimeoutError(), DATA), DATA)
        self.assertEqual((self.calls, self.slept), (3, [1, 3]))
        self.catalogue.zips.clear()
        with self.assertRaises(http.client.HTTPException):
            self.download(http.client.IncompleteRead(b""))
        self.assertEqual(self.calls, 3)

    def test_an_answer_or_a_wrong_sha_256_is_never_tried_again(self):
        damaged = DATA[:40] + bytes([DATA[40] ^ 1]) + DATA[41:]
        for answer in (HTTPError("u", 503, "x", {}, io.BytesIO()), HTTPError("u", 404, "x", {}, io.BytesIO()), damaged, DATA[:-1],
                       ValueError("Download exceeds its allowed size."), URLError(ssl.SSLCertVerificationError("refused"))):
            with self.subTest(answer=str(answer)[:40]):
                with self.assertRaises((ValueError, OSError)):
                    self.download(answer, DATA)
                self.assertEqual((self.calls, self.slept), (1, []))
                self.assertIsNone(self.catalogue.zips.get(RELEASE), "nothing unverified is kept")

    def test_cancel_ends_a_download_before_its_next_try(self):
        def stop():
            raise Cancelled("Downloading", False)
        with self.assertRaises(Cancelled):
            self.download(ConnectionResetError(), DATA, retrying=stop)
        self.assertEqual((self.calls, self.slept), (1, []))

    def test_cancel_during_the_pause_ends_the_download_too(self):
        def stop():
            if self.slept:
                raise Cancelled("Downloading", False)
        with self.assertRaises(Cancelled):
            self.download(ConnectionResetError(), DATA, retrying=stop)
        self.assertEqual((self.calls, len(self.slept)), (1, 1))

    def test_a_connection_that_ends_early_is_a_lost_connection(self):
        class Response(io.BytesIO):
            headers = {"Content-Length": "10"}

            def geturl(self):
                return "https://github.com/x.zip"
        with patch.object(core, "urlopen", lambda *_, **__: Response(b"12345")):
            with self.assertRaises(ConnectionError) as raised:
                fetch("https://github.com/x.zip", 100)
        self.assertTrue(core.connection_lost(raised.exception))
        with patch.object(core, "urlopen", lambda *_, **__: Response(b"1234567890")):
            self.assertEqual(fetch("https://github.com/x.zip", 100), b"1234567890")

    def test_a_kept_zip_is_used_only_while_its_sha_256_matches(self):
        self.download(DATA)
        self.assertEqual(self.download(ConnectionResetError()), DATA)
        self.assertEqual(self.calls, 0)
        self.catalogue.zips.path(RELEASE).write_bytes(DATA[:-1] + b"x")
        self.assertEqual(self.download(DATA), DATA)
        self.assertEqual(self.calls, 1, "damaged where it was kept: downloaded again")
        self.assertEqual(self.catalogue.kept(RELEASE), DATA)

    def test_the_last_zip_of_each_package_stays_and_clear_leaves_other_files(self):
        zips, other = self.catalogue.zips, Path(self.folder.name) / "note.txt"
        other.write_text("not ours")
        zips.put(RELEASE, DATA)
        zips.put(dict(RELEASE, packageId="ethos-suite"), DATA)
        zips.put(dict(RELEASE, sha256="0" * 64), b"newer")
        self.assertIsNone(zips.get(RELEASE))
        self.assertEqual(len(list(zips.folder.glob("*.zip"))), 2)
        zips.clear()
        self.assertEqual(list(zips.folder.iterdir()), [other])

    def test_two_running_apps_that_keep_different_versions_leave_one_of_them(self):
        zips, other, replace, nested = self.catalogue.zips, ZipCache(self.folder.name), os.replace, []

        def between(source, target):
            replace(source, target)
            if not nested:
                nested.append(True)
                other.put(dict(RELEASE, sha256="0" * 64), b"newer")
        with patch("zip_cache.os.replace", between):
            zips.put(RELEASE, DATA)
        self.assertEqual(len(list(zips.folder.glob("*.zip"))), 1)
        self.assertIsNone(self.catalogue.kept(RELEASE), "the other version is not taken for this one")
        self.assertEqual(len(list(zips.folder.glob("*.zip"))), 1, "nor removed")

    def test_a_zip_that_could_not_be_kept_leaves_only_the_one_before(self):
        before = self.catalogue.zips.path(RELEASE)
        before.write_bytes(b"the one before")
        with patch("zip_cache.os.replace", side_effect=OSError("disk full")):
            self.assertEqual(self.download(DATA), DATA)
        self.assertEqual(list(Path(self.folder.name).iterdir()), [before])
        self.assertEqual(before.read_bytes(), b"the one before")

    def test_a_folder_that_cannot_be_used_does_not_fail_the_download(self):
        blocked = Path(self.folder.name) / "file"
        blocked.write_text("x")
        self.catalogue.zips = ZipCache(blocked / "zips")
        self.assertEqual(self.download(DATA), DATA)


if __name__ == "__main__":
    unittest.main(verbosity=2)
