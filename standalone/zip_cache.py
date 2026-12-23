"""The last downloaded ZIP of each package, kept in the user's cache folder so that a second
installation or a Resume need not download it again. Its bytes are as trusted as those of a
download: the caller checks size and SHA-256 every time, which also tells another version of the
package apart: each package has one place, so two running apps never remove both ZIPs. Nothing here may fail a download: a folder
that cannot be used only means that the ZIP is fetched. The web page: src/zip-cache.ts."""
import os
from pathlib import Path
import sys
import tempfile

from diagnostics import debug


def cache_folder():
    if sys.platform == "win32":
        return Path(os.environ.get("LOCALAPPDATA") or Path.home()) / "Gripora Radio Updater" / "zips"
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Caches" / "Gripora Radio Updater" / "zips"
    return Path(os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache") / "gripora-updater" / "zips"


class ZipCache:
    def __init__(self, folder=None):
        self.folder = Path(folder) if folder else cache_folder()

    def path(self, release):
        return self.folder / f"{release['packageId']}.zip"

    def get(self, release):
        try:
            with open(self.path(release), "rb") as handle:
                data = handle.read(release["size"] + 1)
            return data if len(data) == release["size"] else None
        except OSError:
            return None

    def put(self, release, data):
        """Keeps a verified ZIP in the place of the package's previous one."""
        part = None
        try:
            self.folder.mkdir(parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(dir=self.folder, suffix=".part", delete=False) as handle:
                part = Path(handle.name)
                handle.write(data)
            os.replace(part, self.path(release))
            debug(f"Kept for the next time: {release['asset']}")
        except OSError as error:
            debug(f"ZIP not kept: {error}")
            try:
                if part:
                    part.unlink(missing_ok=True)
            except OSError:
                pass  # "Clear cache" removes it

    def clear(self):
        """Removes the kept ZIPs, and nothing else that may lie in the folder."""
        for pattern in ("*.zip", "*.part"):
            for kept in self.folder.glob(pattern):
                kept.unlink(missing_ok=True)
