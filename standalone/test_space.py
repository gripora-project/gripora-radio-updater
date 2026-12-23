"""The free-space check before an install writes its first file to the card."""
from collections import namedtuple
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import core
import i18n
from app import App
from core import Catalogue, CardStore, Installer, cluster_size, space_needed
from development import build_archive
from self_test import CATALOGUE, EDGE_CARD, populate
from test_development import BRANCH, LUA, SHA, source_archive

Usage = namedtuple("Usage", "total used free")


class SpaceTests(unittest.TestCase):
    def test_sizes_round_up_to_whole_clusters(self):
        self.assertEqual(space_needed([1, 4096, 4097, 0], 4096), 4096 + 4096 + 8192)

    def test_cluster_size_is_reported(self):
        with tempfile.TemporaryDirectory() as directory:
            self.assertGreater(cluster_size(directory), 0)

    def test_short_card_is_refused_with_the_missing_megabytes_before_any_write(self):
        policies = Catalogue(CATALOGUE).policies
        release, data = build_archive(policies, "lua-scripts", BRANCH, "all", source_archive("lua-scripts", LUA))
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            populate(root, EDGE_CARD)
            store = CardStore(root)
            with patch.object(core.shutil, "disk_usage", return_value=Usage(10**9, 10**9, 0)):
                with self.assertRaisesRegex(ValueError, r"Not enough free space on the card: \d+ MB more are needed\."):
                    Installer(policies, store).install(release, data)
            old = store.read("SCRIPTS/GR/gr.lua")
            self.assertNotIn(SHA[:12].encode(), old)
            self.assertIsNone(store.kind("GRUPDATE"), "nothing was written, so there is nothing to resume")
            Installer(policies, store).install(release, data)
            self.assertIn(SHA[:12].encode(), store.read("SCRIPTS/GR/gr.lua"))

    def test_the_pilots_text_names_what_is_needed_and_what_is_missing(self):
        mib = 1024 * 1024
        error = core.SpaceError(30 * mib + 1, 10 * mib)
        self.assertEqual(str(error), "Not enough free space on the card: 21 MB more are needed.")
        i18n.load("de")
        self.addCleanup(i18n.load, "en")
        text = App.error_text(error)
        self.assertEqual(text, i18n.t("error.space", needed="31", missing="21"))
        self.assertIn("es fehlen 21 MB", text)


if __name__ == "__main__":
    unittest.main()
