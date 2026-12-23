"""Native installer using the reviewed catalogue and web-compatible journal."""
import contextlib
import hashlib
import http.client
import io
import json
import os
from pathlib import Path
import re
import shutil
import ssl
import stat
import tempfile
import time
from urllib.error import HTTPError
from urllib.parse import unquote, urlsplit, urljoin
from urllib.request import Request, urlopen
import zipfile
import zlib

from diagnostics import debug, is_verbose, note, traced
from i18n import t

MAX_ARCHIVE = 128 * 1024 * 1024
MAX_FILES = 20_000
MAX_EXPANDED = 256 * 1024 * 1024
MAX_STATE = 8 * 1024 * 1024
WORKSPACE = "GRUPDATE"
STATE = f"{WORKSPACE}/transaction.json"
STAGING = f"{WORKSPACE}/staging"
RESERVE = f"{WORKSPACE}/reserve.bin"
SCRATCH = f"{WORKSPACE}/native-writes"
CHANNELS = ("release", "candidate", "snapshot", "local")
# Every release with a verified digest stays selectable (going back to an older one);
# release candidates and snapshots keep only the newest. Same as src/github.ts.
RETENTION = {"release": float("inf"), "candidate": 1, "snapshot": 1}
RELEASE_PAGES = 3  # 100 releases a page
PHASES = ("staging", "ready", "applying", "complete")
TAG = re.compile(r"(release|snapshot)/([0-9][0-9A-Za-z.-]{0,80})")
HASH = re.compile(r"[0-9a-f]{64}")
LANGUAGE = re.compile(r"(?:all|[a-z]{2}(?:-[a-z]{2})?)")
POLICY_KEYS = ("lua-scripts", "ethos-suite")
VERSION = re.compile(r"[0-9][0-9A-Za-z.-]{0,80}")
UNKNOWN_VERSION = "unknown"  # recorded for a local ZIP whose own files name no version
def sha(data):
    return hashlib.sha256(data).hexdigest()


def valid_path(path, root=False):
    if path == "" and root:
        return path
    if not isinstance(path, str) or not path or len(path) > 1024:
        raise ValueError(f"Invalid card path: {path}")
    if path.startswith("/") or re.search(r'[\x00-\x1f\x7f<>:"|?*\\]', path):
        raise ValueError(f"Invalid card path: {path}")
    for part in path.split("/"):
        if (not part or part in (".", "..") or len(part) > 255 or
                part.endswith((" ", ".")) or
                re.match(r"^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)", part, re.I)):
            raise ValueError(f"Invalid card path component: {part}")
    return path


def within(path, tree):
    return path.lower() == tree.lower() or path.lower().startswith(tree.lower() + "/")


def unique_paths(paths):
    files, components = set(), {}
    for path in paths:
        valid_path(path)
        key = path.lower()
        if key in files:
            raise ValueError(f"Duplicate filename: {path}")
        files.add(key)
        parts = path.split("/")
        for i in range(1, len(parts) + 1):
            component = "/".join(parts[:i])
            previous = components.setdefault(component.lower(), component)
            if component != previous:
                raise ValueError(f"Case collision: {component} / {previous}")
    for path in paths:
        parts = path.lower().split("/")
        if any("/".join(parts[:i]) in files for i in range(1, len(parts))):
            raise ValueError(f"File/directory collision: {path}")


def protected(policy, path):
    return any(within(path, tree) for tree in policy["protectedPaths"])


def entry_file(policy, path):
    return any(path.lower() == name.lower() for name in policy["entryFiles"])


def permitted(policy, path):
    return not protected(policy, path) and (
        entry_file(policy, path) or any(
            path.lower() != tree.lower() and within(path, tree)
            for tree in policy["replaceTrees"] + policy["mergeTrees"]))


def validate_package_paths(policy, paths):
    unique_paths(paths)
    names = {path.lower() for path in paths}
    for path in paths:
        if not permitted(policy, path) or path.lower().endswith(".luac"):
            raise ValueError(f"File outside the permitted package layout: {path}")
    for required in policy["requiredFiles"]:
        if required.lower() not in names:
            raise ValueError(f"Package lacks {required}")


# What a package row offers and preselects: the same rule as src/selection.ts, checked
# against the same cases in test/selection-cases.json.
CHANNEL_ORDER = {"release": 0, "candidate": 1, "snapshot": 2, "local": 3}
TEST_ONLY_HINT = "packages.hintTestOnly"   # translation keys (i18n/<code>.json)
NOTHING_HINT = "packages.hintNothing"


def _published(release):
    from datetime import datetime, timezone
    try:
        stamp = datetime.fromisoformat((release.get("published") or "1970-01-01").replace("Z", "+00:00"))
        return (stamp if stamp.tzinfo else stamp.replace(tzinfo=timezone.utc)).timestamp()
    except ValueError:
        return 0.0


def _natural(version):
    return [(0, int(part), "") if part.isdigit() else (1, 0, part.lower()) for part in re.split(r"(\d+)", version or "") if part]


def sort_releases(releases):
    """Releases first, then release candidates and snapshots; newest first within each."""
    ordered = sorted(releases, key=lambda r: _natural(r.get("version")), reverse=True)
    ordered.sort(key=_published, reverse=True)
    ordered.sort(key=lambda r: CHANNEL_ORDER.get(r.get("channel"), 9))
    return ordered


def visible_releases(releases, include_test):
    """Without "Include test versions" a row offers releases only."""
    return [r for r in sort_releases(releases) if include_test or r.get("channel") == "release"]


def empty_hint(releases, include_test):
    if visible_releases(releases, include_test):
        return ""
    return TEST_ONLY_HINT if releases else NOTHING_HINT


def version_label(release, words=None):
    words = words or {"candidate": "release candidate", "snapshot": "snapshot"}
    channel = release.get("channel")
    return release["version"] + (f" ({words[channel]})" if channel in ("candidate", "snapshot") else "")


def _rank(version):
    """What a version's text says about its age: its numbers and the candidate's number (none: after every
    candidate). None for a text without a rank: a dated snapshot (its number names a coming release, not
    what was published before it), a development build, a version that cannot be read. The Lua Scripts
    wrote "2.0 - 240229" up to 2.1.0; there the date only follows the number."""
    match = re.fullmatch(r"([0-9]+(?:\.[0-9]+)*)(?:[-.]RC([0-9]+)| - [0-9]{6})?", version, re.I) if version and len(version) <= 81 else None
    if not match:
        return None
    numbers = [int(part) for part in match[1].split(".")]
    while numbers and numbers[-1] == 0:
        numbers.pop()  # 2.3 and 2.3.0 are the same version
    return numbers, (0, int(match[2])) if match[2] else (1, 0)


def compare_versions(a, b):
    """Above 0 when a is the newer version, below 0 when it is the older one, 0 for the same one, None
    when that is not known."""
    x, y = _rank(a), _rank(b)
    return None if x is None or y is None else (x > y) - (x < y)


def _is_newer(a, b):
    return (compare_versions(a, b) or 0) > 0


def _newest(releases):
    """The highest version, whatever its date; of those without a rank the first in the list, and only
    if there is no other."""
    best = None
    for release in releases:
        if _rank(release["version"]) and (best is None or _is_newer(release["version"], best["version"])):
            best = release
    return best or next(iter(releases), None)


def _target_for(offered, version=None, visible=None):
    """The version of `offered` meant for a card that holds `version`: the newest release. Test versions
    count only where no release is offered or the card's version is newer than all of them, so a release
    never moves to a test version by itself. A version without a rank stays where it is offered.
    visible: every version shown, of which `offered` may be those in one language."""
    release, highest = (_newest([r for r in rows if r.get("channel") == "release"]) for rows in (offered, offered if visible is None else visible))
    if version and not _rank(version):
        return next((r for r in offered if r["version"] == version), None) or release or (None if highest else _newest(offered))
    return release if highest and not _is_newer(version, highest["version"]) else _newest(offered)


def _in_language(visible, language):
    """The versions in the card's language; all of them when the card names none."""
    return [r for r in visible if r.get("language") in (language, "all")] if language else visible


def standing(visible, installed=None):
    """How the version on the card stands to those offered: (state, target, elsewhere, test).
    state: "none", "update", "current", "newer" (than all of them), "incomparable" (one of the two has no
    rank), "unreadable" (the card names no version), "uncertain" (something else about the package could not be
    read) or "language" (none meant for the card is in its language).
    target: the version meant for the card, in its language. elsewhere: a newer version that is not
    offered in that language. test: a newer test version beside an up-to-date release, while test
    versions are shown."""
    if not installed or not visible:
        return "none", None, None, None
    version, own = installed.get("version"), _in_language(visible, installed.get("language"))
    target, overall = _target_for(own, version, visible), _target_for(visible, version)
    if not target:
        return "language", None, overall, None
    elsewhere = overall if _is_newer(overall["version"], target["version"]) and _is_newer(overall["version"], version) else None
    if installed.get("uncertain"):
        return "uncertain", target, elsewhere, None
    # Every version text starts with a digit; anything else says that there is none.
    if not version or not re.match(r"[0-9]", version):
        return "unreadable", target, elsewhere, None
    order = compare_versions(target["version"], version)
    # The same text is the same version; without a rank it is the newest one only where nothing else is
    # offered as a release.
    same = order == 0 or (order is None and target["version"] == version and target is _newest(own)
                          and not any(r.get("channel") == "release" for r in visible))
    if not same:
        return "incomparable" if order is None else "update" if order > 0 else "newer", target, elsewhere, None
    return "current", target, elsewhere, _newest([r for r in own if r.get("channel") != "release" and _is_newer(r["version"], version)])


def preferred_release(visible, installed=None, picked=None, remembered=None):
    """The version picked by hand, else the one meant for the card in the installed language, else the
    newest version in the language the pilot once chose for this package (`remembered`), else in English.
    A version without the remembered language is not passed over for an older one that has it."""
    version, language = (installed or {}).get("version"), (installed or {}).get("language")
    best = _target_for(visible, version)
    english = [r for r in visible if r.get("language") in ("en", "all")]
    return (next((r for r in visible if picked is not None and r.get("file") == picked), None)
            or (_target_for(_in_language(visible, language), version, visible) if language else None)
            or next((r for r in visible if r.get("tag") == best.get("tag") and r.get("language") == remembered), None)
            or next((r for r in visible if r.get("tag") == best.get("tag") and r.get("language") == "en"), None)
            # What is on the card is not offered an older version for the sake of English.
            or (best if installed else _target_for(english, version, visible)) or best)


def install_reason(card, tab, pending, offline, ticked, ready):
    """Why "Install selected packages" cannot be pressed, as a translation key; "" when it can. card:
    the system of the chosen card, None without one; ticked: a package of the open tab is ticked;
    ready: at least one of those can be had right now."""
    if card is None:
        return "reason.noCard"
    if pending:
        return "reason.pending"
    if card == "unknown":
        return "reason.unknownCard"
    if card != tab:
        return "reason.otherCard"
    if offline:
        return "reason.offline"
    if not ticked:
        return "reason.nothingTicked"
    return "" if ready else "reason.notReady"


def ticked(installed, state, shown, tick=None):
    """Whether a package is ticked, and whether the pilot's own tick still counts: (ticked, kept).
    shown: what the row shows, {"id": a version's tag or a development build's branch, "language": "" while
    that is looked up, "development": bool}. tick: {"on": bool, "given": what the row showed when the pilot
    set it or took it away}, or None.
    Without a tick of the pilot's, a package on the card is ticked, unless what the list offers could be a
    step back, is in another language or is a development build. A tick taken away stays away. A tick the
    pilot set holds for what it was given for; for a package that is not on the card also for another
    version in the same language."""
    if tick and not tick["on"]:
        return False, True
    if tick:
        given = tick["given"]
        language = given["language"] == shown["language"]
        development = given.get("development", False), shown.get("development", False)
        if given["id"] == shown["id"] and development[0] == development[1] and (language or not given["language"] or not shown["language"]):
            return True, True
        if not installed and language and not any(development):
            return True, True
    return bool(installed) and not shown.get("development", False) and state not in ("newer", "incomparable", "uncertain", "language"), False


def channel(tag):
    match = TAG.fullmatch(tag)
    if not match:
        return None
    if match[1] == "snapshot":
        return "snapshot"
    return "candidate" if re.search(r"(?:^|[-.])RC\d+", match[2], re.I) else "release"


def match_asset(package, tag, asset):
    match = TAG.fullmatch(tag)
    if not match:
        return None
    version = match[2]
    if package == "lua-scripts":
        prefix = "gripora-lua-edgetx-" + ("snapshot-" if tag.startswith("snapshot/") else "")
        return (version, "all") if asset == prefix + version + ".zip" else None
    prefix = f"gripora-lua-ethos-suite-{version}-"
    if asset.startswith(prefix) and asset.endswith(".zip"):
        language = asset[len(prefix):-4]
        if re.fullmatch(r"[a-z]{2}(?:-[a-z]{2})?", language):
            return version, language
    return None


def integer(value, lowest, highest):
    return type(value) is int and lowest <= value <= highest


DEVELOPMENT_LAYOUTS = {
    "lua-scripts": ("gr",),
    "ethos-suite": ("ethos-legacy", "ethos-source"),
}
DEVELOPMENT_BUILDER = "rf-development-1"


def validate_source_build(package, value):
    if (not isinstance(value, dict) or value.get("format") != 1
            or value.get("layout") not in DEVELOPMENT_LAYOUTS.get(package, ())
            or not isinstance(value.get("repository"), str)
            or not re.fullmatch(r"gripora-project/[a-z0-9-]+", value["repository"])
            or not isinstance(value.get("branch"), str) or not 1 <= len(value["branch"]) <= 255
            or re.search(r"[\x00-\x1f\x7f]", value["branch"])
            or not isinstance(value.get("commit"), str) or not re.fullmatch(r"[0-9a-f]{40}", value["commit"])
            or not isinstance(value.get("builder"), str) or not re.fullmatch(r"[a-z0-9-]{1,60}", value["builder"])
            or not isinstance(value.get("version"), str) or not re.fullmatch(r"[0-9][0-9A-Za-z.-]{0,80}", value["version"])
            or not isinstance(value.get("language"), str) or not LANGUAGE.fullmatch(value["language"])):
        raise ValueError("Invalid development build provenance.")
    warnings = value.get("translationWarnings")
    if warnings is not None and (
            package != "ethos-suite" or value["layout"] != "ethos-source" or not isinstance(warnings, dict)
            or not integer(warnings.get("keys"), 1, 200_000)
            or not integer(warnings.get("occurrences"), warnings["keys"], 1_000_000)
            or not isinstance(warnings.get("examples"), list) or not 1 <= len(warnings["examples"]) <= 12
            or any(not isinstance(key, str) or not 1 <= len(key) <= 255 or re.search(r"[\x00-\x1f\x7f]", key)
                   for key in warnings["examples"])):
        raise ValueError("Invalid development translation warnings.")
    return value


def policy_for_release(policies, release):
    policy = policies[release_metadata(release)["packageId"]]
    metadata = release.get("sourceBuild")
    if metadata is None:
        return policy
    if metadata["repository"] != policy["repository"]:
        raise ValueError("Development repository differs from the reviewed policy.")
    return policy

def release_metadata(row):
    if not isinstance(row, dict):
        raise ValueError("Invalid release metadata.")
    package = row.get("packageId")
    if (package not in POLICY_KEYS or
            not all(isinstance(row.get(k), str) for k in
                    ("tag", "version", "language", "channel", "asset", "file", "sha256")) or
            not (VERSION.fullmatch(row["version"]) or (row["version"] == UNKNOWN_VERSION and row.get("channel") == "local")) or
            not LANGUAGE.fullmatch(row["language"]) or row["channel"] not in CHANNELS or
            not integer(row.get("size"), 1, MAX_ARCHIVE) or not HASH.fullmatch(row["sha256"])):
        raise ValueError("Invalid release metadata.")
    asset = valid_path(row["asset"])
    if "/" in asset or not asset.lower().endswith(".zip"):
        raise ValueError("Invalid ZIP asset name.")
    if row["channel"] == "local":
        if row["tag"] != "local" or row["file"] != "":
            raise ValueError("Invalid local ZIP metadata.")
    elif (match_asset(package, row["tag"], asset) != (row["version"], row["language"]) or
          channel(row["tag"]) != row["channel"] or row["file"] != f"packages/{package}/{asset}"):
        raise ValueError("Invalid catalogue asset mapping.")
    if "unverified" in row and (row["unverified"] is not True or row["channel"] != "local"):
        raise ValueError("Invalid local ZIP metadata.")
    if "githubAssetId" in row and not integer(row["githubAssetId"], 1, 2**53 - 1):
        raise ValueError("Invalid GitHub asset ID.")
    if "sourceBuild" in row:
        source = validate_source_build(package, row["sourceBuild"])
        if (row["channel"] != "local" or row["version"] != source["version"]
                or row["language"] != source["language"] or "githubAssetId" in row):
            raise ValueError("Invalid development release metadata.")
    return row


NOTES_MAX = 8000  # release notes are kept to this many characters; the release page has the rest


def clean_notes(raw):
    """A release body as plain text: LF line ends, trimmed, cut at NOTES_MAX (src/release-notes.ts).
    It is only ever shown as text, never as HTML or Markdown."""
    if not isinstance(raw, str):
        return ""
    text = raw.replace("\r\n", "\n").replace("\r", "\n").strip()
    return text[:NOTES_MAX].rstrip() + "\n…" if len(text) > NOTES_MAX else text


def validate_notes(rows):
    """The release notes of a catalogue, as {(package, tag): body}."""
    if rows is None:
        return {}
    if not isinstance(rows, list) or len(rows) > 3000:
        raise ValueError("Invalid release notes.")
    notes = {}
    for row in rows:
        if (not isinstance(row, dict) or row.get("packageId") not in POLICY_KEYS or not isinstance(row.get("tag"), str)
                or not TAG.fullmatch(row["tag"]) or not isinstance(row.get("body"), str) or len(row["body"]) > NOTES_MAX + 2
                or (row["packageId"], row["tag"]) in notes):
            raise ValueError("Invalid release notes.")
        notes[(row["packageId"], row["tag"])] = clean_notes(row["body"])
    return notes


def release_page(policy, tag):
    return f"https://github.com/{policy['repository']}/releases/tag/{tag}"


def changelog_page(policy):
    """The package's changelog; all three repositories keep Releases.md at the top."""
    return f"https://github.com/{policy['repository']}/blob/master/Releases.md"


def notes_for(notes, package, tag):
    """("notes", body), ("empty", "") when the release has none, ("missing", "") when the catalogue lacks them."""
    if (package, tag) not in notes:
        return "missing", ""
    body = notes[(package, tag)]
    return ("notes", body) if body else ("empty", "")


class Catalogue:
    def __init__(self, path, hosted_url=None):
        self.directory = Path(path).parent
        self.hosted_url = hosted_url
        source = json.loads(Path(path).read_text(encoding="utf-8"))
        self.policies = {policy["id"]: policy for policy in source["packages"]}
        if tuple(self.policies) != POLICY_KEYS:
            raise ValueError("Bundled catalogue is missing reviewed package policies.")
        self.cached = [release_metadata(row) for row in source["releases"]]
        self.releases = self.cached
        self.notes = validate_notes(source.get("notes"))
        self.source = "Bundled packages" if (self.directory / "packages").is_dir() else "Offline catalogue"
        self.urls = {}
        self.zips = None  # the ZIPs kept from earlier downloads (zip_cache.ZipCache), set by the app

    def refresh(self):
        try:
            return self.refresh_github()
        except Exception:
            if not self.hosted_url:
                raise
            return self.refresh_hosted()

    def refresh_github(self):  # noqa: C901 -- mirrors discoverOfficialAssets in src/github.ts
        releases, urls, notes = [], {}, {}
        for package, policy in self.policies.items():
            records = []
            for page in range(1, RELEASE_PAGES + 1):
                address = f"https://api.github.com/repos/{policy['repository']}/releases?per_page=100&page={page}"
                listed = json.loads(fetch(address, 16 * 1024 * 1024))
                if not isinstance(listed, list):
                    raise ValueError("Unexpected GitHub release listing.")
                records += listed
                if len(listed) < 100:
                    break
            counts = dict.fromkeys(CHANNELS[:3], 0)
            seen = set()
            previous = len(releases)
            for record in sorted(records, key=lambda row: row.get("published_at") or "", reverse=True):
                tag = record.get("tag_name")
                track = channel(tag) if isinstance(tag, str) else None
                if record.get("draft") or not track or tag in seen or counts[track] >= RETENTION[track]:
                    continue
                found = []
                for asset in record.get("assets", []):
                    name = asset.get("name", "")
                    identity = match_asset(package, tag, name)
                    digest = asset.get("digest")
                    if not identity or not isinstance(digest, str) or not digest.startswith("sha256:"):
                        continue
                    row = release_metadata(dict(packageId=package, tag=tag, version=identity[0],
                        language=identity[1], channel=track, asset=name,
                        file=f"packages/{package}/{name}", size=asset.get("size"), sha256=digest[7:],
                        githubAssetId=asset.get("id"), published=record.get("published_at") or record.get("created_at")))
                    url = asset.get("browser_download_url", "")
                    parsed = urlsplit(url)
                    expected = f"/{policy['repository']}/releases/download/{tag}/{name}"
                    if parsed.scheme != "https" or parsed.netloc != "github.com" or parsed.query or parsed.fragment or unquote(parsed.path) != expected:
                        raise ValueError("Unexpected official asset URL.")
                    urls[row["file"]] = url
                    found.append(row)
                if found:
                    seen.add(tag)
                    counts[track] += 1
                    releases.extend(found)
                    notes[(package, tag)] = clean_notes(record.get("body"))
            # A repository that has published nothing yet offers nothing; one whose releases all
            # fail to match (a renamed asset, a missing digest) is an error.
            if len(releases) == previous and any(not record.get("draft") for record in records):
                raise ValueError(f"No verified GitHub assets for {package}.")
        self.releases, self.urls, self.notes = releases, urls, notes
        self.source = "GitHub releases"
        return releases

    def refresh_hosted(self):
        parsed = urlsplit(self.hosted_url)
        if (parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password
                or parsed.query or parsed.fragment):
            raise ValueError("Hosted catalogue must be an HTTPS directory.")
        base = self.hosted_url.rstrip("/") + "/"
        source = json.loads(fetch(urljoin(base, "catalog.json"), 8 * 1024 * 1024))
        policies = {policy["id"]: policy for policy in source["packages"]}
        if source.get("format") != 1 or policies != self.policies:
            raise ValueError("Hosted catalogue ownership differs from the reviewed policy.")
        releases = [release_metadata(row) for row in source["releases"]]
        files = {row["file"] for row in releases}
        if len(releases) > 3000 or len(files) != len(releases) or "" in files:
            raise ValueError("Invalid hosted catalogue.")
        self.notes = validate_notes(source.get("notes"))
        self.releases = releases
        self.urls = {row["file"]: urljoin(base, row["file"]) for row in releases}
        self.source = "Hosted catalogue"
        return releases

    def downloadable(self, release):
        if release not in self.releases:
            return False
        return release["file"] in self.urls or (
            self.source == "Bundled packages" and (self.directory / release["file"]).is_file())

    def kept(self, release):
        """The kept ZIP of a release, only if its size and SHA-256 match the release again."""
        data = self.zips.get(release) if self.zips else None
        if data is None:
            return None
        try:
            assert_archive(release, data)
        except ValueError:
            debug(f"The kept ZIP is not {release['asset']} (another version, or damaged): not used")
            return None
        note(t("status.fromCache", asset=release["asset"]))
        return data

    def download(self, release, retrying=lambda *_: None):
        """The verified ZIP of a release: the kept one or a download. `retrying` is called before and
        after the pause before a lost download is tried again; an error it raises ends the download."""
        release_metadata(release)
        if not self.downloadable(release):
            raise ValueError("Refresh GitHub releases or choose the original local ZIP.")
        remote = release["file"] in self.urls
        kept = self.kept(release) if remote else None
        if kept is not None:
            data = kept
        elif remote:
            data = traced(f"download {release['asset']}", lambda: fetch_archive(self.urls[release["file"]], release, retrying))
        else:
            def bundled():
                with (self.directory / release["file"]).open("rb") as handle:
                    return handle.read(release["size"] + 1)
            data = traced(f"read the bundled {release['asset']}", bundled)
        assert_archive(release, data)
        debug(f"{'Kept' if kept is not None else 'Download'} {release['asset']}: {len(data)} bytes; size and SHA-256 match the catalogue")
        if self.source == "Hosted catalogue" and "githubAssetId" in release:
            policy = self.policies[release["packageId"]]
            address = f"https://api.github.com/repos/{policy['repository']}/releases/assets/{release['githubAssetId']}"
            try:
                official = json.loads(fetch(address, 1024 * 1024))
            except (OSError, ValueError):
                official = None
            if official is not None and (official.get("name") != release["asset"] or
                    official.get("size") != release["size"] or
                    (official.get("digest") and official["digest"] != "sha256:" + release["sha256"])):
                raise ValueError("GitHub release metadata differs from the hosted catalogue.")
            debug("GitHub digest: " + ("matches" if official is not None and official.get("digest") else "not published or not reachable"))
        if remote and kept is None and self.zips:
            self.zips.put(release, data)
        return data


def fetch(url, limit, timeout=20):
    request = Request(url, headers={"User-Agent": "Gripora-Updater", "Accept": "application/vnd.github+json"})
    token = os.environ.get("GITHUB_TOKEN")
    if token and urlsplit(url).scheme == "https" and urlsplit(url).hostname == "api.github.com":
        # Only set by the CI, whose shared runners hit the anonymous rate limit. An
        # unredirected header is never copied onto a redirect, so the token stays here.
        request.add_unredirected_header("Authorization", "Bearer " + token)
    with urlopen(request, timeout=timeout) as response:
        if urlsplit(response.geturl()).scheme != "https":
            raise ValueError("Download redirected outside HTTPS.")
        data = response.read(limit + 1)
        declared = response.headers.get("Content-Length") if getattr(response, "headers", None) else None
    if len(data) > limit:
        raise ValueError("Download exceeds its allowed size.")
    # read() returns what it has when the connection ends early, without an error.
    if declared and declared.isdigit() and len(data) < int(declared):
        raise ConnectionError(f"the connection ended after {len(data)} of {declared} bytes")
    return data


RETRY_PAUSES = (1, 3)  # seconds before the second and the third try of a download


def connection_lost(error):
    """Whether a download ended because of the network: no answer, a broken or a stalled connection.
    An HTTP answer, a refused certificate, a wrong size and a wrong SHA-256 are not."""
    if isinstance(error, HTTPError) or isinstance(getattr(error, "reason", error), ssl.SSLCertVerificationError):
        return False
    return isinstance(error, (OSError, http.client.HTTPException))


def fetch_archive(url, release, retrying=lambda *_: None):
    """One release ZIP, tried again after a lost connection only (the web page's fetchArchive)."""
    for attempt in range(1, len(RETRY_PAUSES) + 2):
        try:
            return fetch(url, release["size"], timeout=120)
        except Exception as error:
            if not connection_lost(error) or attempt > len(RETRY_PAUSES):
                raise
            note(t("status.downloadRetry", asset=release["asset"], error=error, attempt=attempt + 1, tries=len(RETRY_PAUSES) + 1))
            retrying()
            time.sleep(RETRY_PAUSES[attempt - 1])
            retrying()  # Cancel may have been pressed during the pause


def assert_archive(release, data):
    if len(data) != release["size"] or sha(data) != release["sha256"]:
        raise ValueError("Archive size or SHA-256 does not match the selected release.")


class LocalZipError(ValueError):
    """A refusal of a local ZIP, named by its message key and the values it names (shared with the
    web page)."""
    def __init__(self, key, **values):
        super().__init__(key)
        self.key = key
        self.values = values


def normalise_hash(value):
    """A checksum as GitHub shows it ("sha256:<hex>", its copy button keeps the prefix), any case,
    with stray spaces, reads as the bare lower-case hex (the same rule as the web page)."""
    value = value.strip()
    if value[:7].lower() == "sha256:":
        value = value[7:]
    return "".join(value.split()).lower()


def verify_expected_sha256(data, expected):
    """Check a local ZIP against the SHA-256 the pilot entered. The field is optional: True when
    one was entered and matches, False when it was left empty; anything else is refused."""
    expected = normalise_hash(expected) if isinstance(expected, str) else ""
    if not expected:
        return False
    if not HASH.fullmatch(expected):
        raise LocalZipError("error.hashFormat")
    if sha(data) != expected:
        raise LocalZipError("error.hashMismatch")
    return True


def local_release(package, filename, data, version="0", unverified=False):
    return release_metadata(dict(packageId=package, tag="local", version=version, language="all",
        channel="local", asset=Path(filename).name, file="", size=len(data), sha256=sha(data),
        **({"unverified": True} if unverified else {})))


def official_release(releases, data):
    """The published release a local ZIP is, of any package (same SHA-256 and size), or None."""
    digest = sha(data)
    return next((r for r in releases if r["sha256"] == digest and r["size"] == len(data)), None)


# The Ethos package key a manifest must carry.
ETHOS_KEYS = ("org.gripora.ethos-suite",)
ETHOS_FOLDER = "grsuite"


def find_ethos_root(names):
    """The one folder of an Ethos ZIP that holds main.lua (names lower case): "", grsuite/ or
    scripts/grsuite/; None when there is none or more than one."""
    roots = [root for root in ("", "grsuite/", "scripts/grsuite/") if root + "main.lua" in names]
    return roots[0] if len(roots) == 1 else None


def ethos_root(names):
    """The one folder of an Ethos ZIP that holds main.lua (names lower case): "", grsuite/ or scripts/grsuite/."""
    root = find_ethos_root(names)
    if root is None:
        raise ValueError("Ethos ZIP must contain a single recognised package root.")
    return root


def detect_packages(policies, paths):
    """The packages a ZIP's layout matches: those whose required files it holds, after the same
    root folder normalisation the installer applies to that package (an Ethos ZIP's package root
    becomes scripts/grsuite/). The same rule as the web page (src/policies.ts detectPackages)."""
    names = {path.lower() for path in paths}
    found = []
    for package, policy in policies.items():
        present = names
        if package == "ethos-suite":
            root = find_ethos_root(names)
            if root is None:
                continue
            present = {"scripts/grsuite/" + name[len(root):] for name in names if name.startswith(root)}
        if all(required.lower() in present for required in policy["requiredFiles"]):
            found.append(package)
    return found


def package_version(package, data):
    """The version a package ZIP names in its own files, read as on a card (recognise()); None
    when it names none or the file cannot be read. Only that one file is unpacked."""
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            entries = {item.filename.lower(): item for item in archive.infolist() if not item.is_dir()}

            def text(path):
                item = entries.get(path.lower())
                if item is None or item.file_size > 1024 * 1024:
                    return None
                return archive.read(item).decode("utf-8", errors="replace")

            if package == "lua-scripts":
                found = scripts_version(text("SCRIPTS/GR/gr.lua"))
            else:
                found = ethos_version(text(ethos_root(set(entries)) + "main.lua"))
    except (zipfile.BadZipFile, zlib.error, ValueError, OSError, RuntimeError, NotImplementedError):
        return None
    return found if found and VERSION.fullmatch(found) else None


def prepare(policy, release, data):
    release_metadata(release)
    assert_archive(release, data)
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        entries = archive.infolist()
        if not 0 < len(entries) <= MAX_FILES or sum(e.file_size for e in entries) > MAX_EXPANDED:
            raise ValueError("Unsupported ZIP size.")
        files = []
        directories = []
        for item in entries:
            name = item.orig_filename
            mode = (item.external_attr >> 16) & 0o170000
            if (item.flag_bits & 0x41 or item.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
                    or mode not in (0, stat.S_IFDIR, stat.S_IFREG)):
                raise ValueError(f"Unsupported ZIP entry: {name}")
            if item.is_dir():
                directories.append(valid_path(name[:-1]))
                if item.file_size:
                    raise ValueError("ZIP directory contains data.")
            else:
                files.append((valid_path(name), item))
        unique_paths([name for name, _ in files])
        if {p.lower() for p in directories} & {p.lower() for p, _ in files}:
            raise ValueError("ZIP file/directory collision.")
        prefix = ""
        if policy["id"] == "ethos-suite":
            prefix = ethos_root({name.lower() for name, _ in files})
            # A manifest sits in the package root (files "**"), or, in the published Gripora
            # ZIPs, at the ZIP root beside grsuite/ (files "grsuite/**"); the latter is not installed.
            outer = "ethos_lua_manifest.json" if prefix == ETHOS_FOLDER + "/" else None
            for name, item in files:
                lower = name.lower()
                if lower == outer or lower == prefix + "ethos_lua_manifest.json":
                    manifest = json.loads(archive.read(item))
                    pattern = [ETHOS_FOLDER + "/**"] if lower == outer else ["**"]
                    if (manifest.get("manifestVersion") != 1 or manifest.get("key") not in ETHOS_KEYS
                            or manifest.get("folder") != ETHOS_FOLDER or manifest.get("files") != pattern):
                        raise ValueError("Unsupported Ethos package manifest.")
                elif not lower.startswith(prefix):
                    raise ValueError("Files outside the Ethos package root.")
            files = [(name, item) for name, item in files if name.lower() != outer]
        selected, protected_count = [], 0
        for name, item in files:
            path = "scripts/grsuite/" + name[len(prefix):] if policy["id"] == "ethos-suite" else name
            if protected(policy, path):
                protected_count += 1
            else:
                selected.append((path, item))
        validate_package_paths(policy, [path for path, _ in selected])
        records, contents = [], {}
        for path, item in selected:
            contents[path] = archive.read(item)
            records.append(dict(path=path, size=len(contents[path]), sha256=sha(contents[path])))
        debug(f"Unpacked {len(records)} files; package layout checked ({policy['id']})")
        return records, contents, protected_count


TREES = ("grupdate/staging", "grupdate/native-writes")  # the only trees removed recursively


class SourceMissing(ValueError):
    """A file of the package is neither in staging nor in place; raised before any change."""


@contextlib.contextmanager
def from_card():
    """Marks a system error of a card access as one (card_fault.py); it stays the same error."""
    try:
        yield
    except OSError as error:
        error.from_card = True
        raise


def _card_step(describe, missing=False):
    """Each card access is one traced step, named as on the web page (src/browser-store.ts);
    `missing`: a None answer reads as "not there", as the web page's NotFoundError does."""
    def wrap(method):
        @from_card()
        def run(self, *args, **kwargs):
            return traced(describe(*args), lambda: method(self, *args, **kwargs), (lambda value: value is None) if missing else None)
        run.__name__, run.__doc__ = method.__name__, method.__doc__
        return run
    return wrap


class CardStore:
    """Resolve each component within one selected volume; never follow links."""
    def __init__(self, root):
        self.root = Path(root).resolve(strict=True)
        self.identity = self.root.lstat()
        if not stat.S_ISDIR(self.identity.st_mode):
            raise ValueError("Choose a directory.")

    def check_root(self):
        current = self.root.lstat()
        if not stat.S_ISDIR(current.st_mode) or (current.st_dev, current.st_ino) != (self.identity.st_dev, self.identity.st_ino):
            raise ValueError("The selected card has changed. Select it again.")

    def check_entry(self, path):
        info = path.lstat()
        if (info.st_dev != self.identity.st_dev or not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode))
                or getattr(info, "st_file_attributes", 0) & 0x400):
            raise ValueError(f"Unsupported link or mount on card: {path.name}")
        return info

    def resolve(self, relative, create_parent=False):
        valid_path(relative, True)
        self.check_root()
        current, parent_is_dir = self.root, True  # check_root() found the root a directory
        parts = relative.split("/") if relative else []
        for index, name in enumerate(parts):
            last = index == len(parts) - 1
            if not parent_is_dir:
                raise ValueError(f"A file blocks a directory: {relative}")
            exact = current / name
            try:
                info = self.check_entry(exact)
            except FileNotFoundError:
                matches = [p for p in current.iterdir() if p.name.lower() == name.lower()]
                if len(matches) > 1:
                    raise ValueError(f"Ambiguous casing: {name}")
                if matches:
                    exact = matches[0]
                    info = self.check_entry(exact)
                elif create_parent and not last:
                    exact.mkdir()
                    info = self.check_entry(exact)
                else:
                    return None if not last or not create_parent else exact
            parent_is_dir = stat.S_ISDIR(info.st_mode)
            current = exact
        return current

    def check_chain(self, item):
        """Check an absolute path below the root component by component, right before it is
        removed: every folder on the way a real directory, nothing a link, mount or junction,
        everything on the card's volume. Returns the item's own lstat."""
        self.check_root()
        current, info = self.root, None
        parts = item.relative_to(self.root).parts
        for index, name in enumerate(parts):
            current = current / name
            info = self.check_entry(current)
            if index < len(parts) - 1 and not stat.S_ISDIR(info.st_mode):
                raise ValueError(f"A file blocks a directory: {current.name}")
        return info

    @_card_step(lambda path: f"look up {path or 'card root'}", missing=True)
    def kind(self, path):
        resolved = self.resolve(path)
        if resolved is None:
            return None
        return "directory" if stat.S_ISDIR(self.check_entry(resolved).st_mode) else "file"

    @_card_step(lambda path: f"list {path or 'card root'}")
    def list(self, path):
        resolved = self.resolve(path)
        if resolved is None:
            return []
        names = {}
        for item in resolved.iterdir():
            valid_path(item.name)
            if item.name.lower() in names:
                raise ValueError(f"Ambiguous casing: {item.name}")
            names[item.name.lower()] = (item.name, "directory" if stat.S_ISDIR(self.check_entry(item).st_mode) else "file")
        return list(names.values())

    @_card_step(lambda path: f"list {path or 'card root'}")
    def entries(self, path):
        """The names in a folder and what each is, for recognition (CardView): unlike list(), a name
        in other casing twice is kept (a lookup of it is refused only without an exact hit), and a
        link, a mount or an unusable name is marked "other" rather than refused, as a lookup of
        another name never looks at it."""
        resolved = self.resolve(path)
        if resolved is None:
            return []
        result = []
        for item in resolved.iterdir():
            try:
                valid_path(item.name)
                kind = "directory" if stat.S_ISDIR(self.check_entry(item).st_mode) else "file"
            except ValueError:
                kind = "other"
            result.append((item.name, kind))
        return result

    @_card_step(lambda path: f"size of {path}", missing=True)
    def size(self, path):
        """The size of a regular file without reading it; None when there is none."""
        resolved = self.resolve(path)
        if resolved is None:
            return None
        info = self.check_entry(resolved)
        return info.st_size if stat.S_ISREG(info.st_mode) else None

    @_card_step(lambda path: f"read {path}", missing=True)
    def read(self, path):
        resolved = self.resolve(path)
        if resolved is None:
            return None
        info = self.check_entry(resolved)
        if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_EXPANDED:
            raise ValueError(f"Unsupported file read: {path}")
        with resolved.open("rb") as handle:
            result = handle.read(info.st_size + 1)
        if len(result) != info.st_size:
            raise ValueError(f"File changed during read: {path}")
        return result

    @_card_step(lambda path, data: f"write {path} ({len(data)} bytes)")
    def write(self, path, data):
        if len(data) > MAX_EXPANDED:
            raise ValueError("Unsupported file size.")
        destination = self.resolve(path, True)
        if destination.exists() and not stat.S_ISREG(self.check_entry(destination).st_mode):
            raise ValueError(f"A directory blocks a file: {path}")
        scratch = self.resolve(f"{SCRATCH}/temporary", True).parent
        with tempfile.NamedTemporaryFile(dir=scratch, delete=False) as handle:
            temporary = Path(handle.name)
            try:
                handle.write(data)
                handle.flush()
                os.fsync(handle.fileno())
            except BaseException:
                handle.close()
                temporary.unlink(missing_ok=True)
                raise
        try:
            self.check_root()
            os.replace(temporary, destination)
        finally:
            temporary.unlink(missing_ok=True)

    @_card_step(lambda source, destination: f"move {source} to {destination}")
    def move(self, source, destination):
        """Rename a file into place on the same card: no data is copied, and the rename either
        happens or not. An existing file at the destination is replaced, as write() replaces it."""
        origin = self.resolve(source)
        if origin is None or not stat.S_ISREG(self.check_entry(origin).st_mode):
            raise ValueError(f"Missing file to move: {source}")
        target = self.resolve(destination, True)
        if target.exists() and not stat.S_ISREG(self.check_entry(target).st_mode):
            raise ValueError(f"A directory blocks a file: {destination}")
        self.check_root()
        os.replace(origin, target)

    @_card_step(lambda path, recursive=False: f"remove {path}")
    def remove(self, path, recursive=False):
        resolved = self.resolve(path)
        if resolved is None:
            return
        if recursive and path.lower() not in TREES:
            raise ValueError("Refusing recursive removal outside updater staging.")
        if self.kind(path) == "directory":
            if recursive:
                self.clear_tree(path)
            resolved.rmdir()
        else:
            resolved.unlink()

    @from_card()
    def walk_tree(self, path):
        """Every file and folder below one of the updater's own trees, found in a single walk;
        each entry is checked as resolve() checks a path (no link, no mount, the card's volume).
        Returns (files, folders), folders deepest first."""
        if path.lower() not in TREES:
            raise ValueError("Refusing recursive removal outside updater staging.")
        resolved = self.resolve(path)
        if resolved is None:
            return [], []
        if not stat.S_ISDIR(self.check_entry(resolved).st_mode):
            raise ValueError(f"Expected a directory: {path}")
        files, folders, pending = [], [], [resolved]
        while pending:
            current = pending.pop()
            with os.scandir(current) as entries:
                for entry in entries:
                    item = Path(entry.path)
                    # lstat, not entry.stat(): on Windows a directory entry carries no device number.
                    info = self.check_entry(item)
                    if stat.S_ISDIR(info.st_mode):
                        folders.append(item)
                        pending.append(item)
                    else:
                        files.append(item)
        folders.sort(key=lambda folder: len(folder.parts), reverse=True)
        return files, folders

    @from_card()
    def clear_tree(self, path, files=None, folders=None, tick=lambda: None):
        """Empty one of the updater's own trees (walked by walk_tree) and keep the tree itself."""
        if files is None:
            files, folders = self.walk_tree(path)
        # Each entry is checked again right before it goes (see check_chain): a folder replaced by
        # a link or junction since the walk can never send a removal outside the card folder.
        for item in files:
            if not stat.S_ISREG(self.check_chain(item).st_mode):
                raise ValueError(f"Unexpected entry in updater staging: {item.name}")
            traced(f"remove {item.relative_to(self.root).as_posix()}", item.unlink)
            tick()
        for folder in folders:
            if not stat.S_ISDIR(self.check_chain(folder).st_mode):
                raise ValueError(f"Unexpected entry in updater staging: {folder.name}")
            folder.rmdir()


class SpaceError(ValueError):
    """The card has too little free space; `key` and `values` name the pilot's text (i18n)."""
    def __init__(self, needed, free):
        def megabytes(size):
            return -(-size // (1024 * 1024))
        super().__init__(f"Not enough free space on the card: {megabytes(needed - free)} MB more are needed.")
        self.key, self.values = "error.space", {"needed": megabytes(needed), "missing": megabytes(needed - free)}


def cluster_size(root):
    """The card's allocation unit in bytes; 32 KiB, the largest common FAT32 cluster, when the
    system does not say."""
    try:
        if os.name == "nt":
            import ctypes
            sectors, sector_bytes, free_clusters, clusters = (ctypes.c_ulong() for _ in range(4))
            drive = os.path.splitdrive(str(root))[0] + "\\"
            if ctypes.windll.kernel32.GetDiskFreeSpaceW(drive, ctypes.byref(sectors), ctypes.byref(sector_bytes),
                                                        ctypes.byref(free_clusters), ctypes.byref(clusters)):
                return sectors.value * sector_bytes.value or 32768
        else:
            info = os.statvfs(root)
            return info.f_frsize or info.f_bsize or 32768
    except (OSError, AttributeError, ValueError):
        pass
    return 32768


def space_needed(sizes, cluster):
    """Bytes a set of files takes on the card, each rounded up to whole clusters."""
    return sum(-(-size // cluster) * cluster for size in sizes)


# Stands for the text of a version file that is there and cannot be read; no pattern finds a version in it.
UNREADABLE = "\0"


def read_text(store, path):
    data = store.read(path)
    return None if data is None else data.decode("utf-8", errors="replace")


def _value(text, pattern):
    match = re.search(pattern, text or "", re.M)
    return match[1] if match else None


# The version a package names in its own files, read the same way from a card and from a ZIP.
# Gripora Lua Scripts keep the luaVersion inherited from Rotorflight, 2.3.0, whatever their
# own version, until their package build writes the real one: it names none.
STALE_SCRIPTS_VERSION = "2.3.0"


def scripts_version(gr_lua):
    """Gripora Lua Scripts: SCRIPTS/GR/gr.lua (luaVersion)."""
    found = _value(gr_lua, r'luaVersion\s*=\s*"([^"]+)"')
    return None if found == STALE_SCRIPTS_VERSION else found


def ethos_version(main_lua):
    """Gripora Suite for Ethos: scripts/grsuite/main.lua (major, minor, revision and a suffix; else config.Version).
    The published releases write the whole version into the suffix (suffix = "2.3.1-20260908" beside
    revision = 0); a suffix that is a version of its own is the version."""
    parts = [_value(main_lua, rf"\b{k}\s*=\s*(\d+)") for k in ("major", "minor", "revision")]
    suffix = _value(main_lua, r'\bsuffix\s*=\s*"([^"]*)"') or ""
    if all(parts) and re.match(r"\d+\.\d+", suffix):
        return suffix
    if all(parts):
        return ".".join(parts) + ("-" + suffix.lstrip("-") if suffix else "")
    return _value(main_lua, r'config\.Version\s*=\s*"([^"]+)"')


class Cancelled(Exception):
    """An action stopped by the pilot (Cancel), after the current file or step (the web page's
    Cancelled). `phase`: the step it stopped in; `written`: whether the installation had begun to
    write to the card (then its journal stays, and Resume finishes it)."""
    def __init__(self, phase, written):
        super().__init__(f"Cancelled by the user: {phase}")
        self.phase, self.written = phase, written


def entry_in(entries, name):
    """The entry a listing holds for a name: the exact name first, else the one entry that differs
    only in casing (the web page's entryIn); two such entries without an exact one are refused."""
    for entry in entries:
        if entry[0] == name:
            return entry
    matches = [entry for entry in entries if entry[0].lower() == name.lower()]
    if len(matches) > 1:
        raise ValueError(f"Ambiguous casing: {name}")
    return matches[0] if matches else None


class CardView:
    """What a recognition knows from the folders it listed (the web page's CardView): the card root
    always, then SCRIPTS and SCRIPTS/TOOLS (or scripts on Ethos). A name in a listed folder is
    answered from the listing; anything else is looked up on the card, and only when the answer is
    not already known. Each call to a card over a radio's USB storage costs time."""
    def __init__(self, store, stop=None):
        self.store, self.stop, self.listed = store, stop, {}

    def go(self):
        if self.stop is not None and self.stop.is_set():
            raise Cancelled("Checking the card", False)

    def known(self, path):
        """What the listings say a path is: "file", "directory", None (not there), or ... when no
        listing covers it."""
        parts = path.split("/")
        for index, name in enumerate(parts):
            listing = self.listed.get("/".join(parts[:index]).lower())
            if listing is None:
                return ...
            entry = entry_in(listing, name)
            if entry is None:
                return None
            if entry[1] == "other":
                raise ValueError(f"Unsupported link or mount on card: {entry[0]}")
            if index == len(parts) - 1:
                return entry[1]
            if entry[1] != "directory":
                return None
        return ...

    def list(self, path):
        if path.lower() in self.listed:
            return self.listed[path.lower()]
        known = self.known(path) if path else "directory"
        if known is None or known == "file":
            return []
        self.go()
        self.listed[path.lower()] = self.store.entries(path)
        return self.listed[path.lower()]

    def kind(self, path):
        known = self.known(path)
        if known is not ...:
            return known
        self.go()
        return self.store.kind(path)

    def text(self, path):
        if self.known(path) is None:
            return None
        self.go()
        return read_text(self.store, path)

    def describing(self, path, expected, read, not_there, unreadable):
        """A read that only describes a package. If it fails and the card still has the name, it is this file
        or folder alone: the recognition goes on, and with it the search for an unfinished installation. If
        the name is not found any more or the lookup fails, the card may be gone, and the error stands."""
        try:
            return read(path)
        except Cancelled:
            raise
        except Exception as error:
            self.go()
            try:
                kind = self.store.kind(path)
            except Exception:
                kind = None
            if kind is None:
                raise
            note(f"{path} could not be read, the recognition goes on without it: {error}")
            return unreadable if kind == expected else not_there

    def evidence(self, path):
        """A file's text; None when there is no such file, UNREADABLE when there is one that cannot be read."""
        return self.describing(path, "file", self.text, None, UNREADABLE)

    def names(self, path):
        """The names in a folder; none when there is no such folder, None when there is one that cannot be listed."""
        self.go()
        return self.describing(path, "directory", self.store.list, [], None)


def identify(store, stop=None):
    """Which radio's card this is, from the card root's listing and RADIO/radio.yml alone, without
    the packages: what an installation checks before it writes (the web page's identify)."""
    return _identify(CardView(store, stop))


def _identify(card):
    # Every question about the card root is answered from this one listing.
    card.list("")
    radio = card.text("RADIO/radio.yml")
    hints = sum(card.kind(name) == "directory" for name in
                ("IMAGES", "LOGS", "MODELS", "RADIO", "SCREENSHOTS", "SOUNDS", "TEMPLATES", "THEMES", "WIDGETS"))
    scripts = card.kind("SCRIPTS") == "directory"
    markers = {name: card.kind(name) == "file" for name in ("radio.bin", "radio.cpuid", "sdcard.cpuid", "flash.cpuid", "INFO_UF2.TXT")}
    marker = any(markers[name] for name in ("radio.bin", "radio.cpuid", "sdcard.cpuid", "flash.cpuid"))
    ethos = marker and (scripts or (markers["radio.bin"] and
                                    any(card.kind(name) == "directory" for name in ("models", "bitmaps"))))
    system = "EdgeTX" if radio is not None else "Ethos" if ethos else "EdgeTX" if scripts and hints >= 3 else "unknown"
    storage = next((name for name in ("sdcard", "radio", "flash") if markers[name + ".cpuid"]), None)
    return dict(system=system, storage=storage, firmwareDrive=radio is None and markers["INFO_UF2.TXT"], scripts=scripts,
                board=_value(radio, r'^board:[ \t]*["\x27]?([\w-]+)'),
                firmware=_value(radio, r'^semver:[ \t]*["\x27]?([0-9A-Za-z_.+-]+)'), packages={})


def recognise(store, stop=None):
    card = CardView(store, stop)
    result = _identify(card)
    system = result["system"]
    packages = result["packages"]
    # Packages of which something could not be read (the language, the build, which of two layouts runs):
    # they are not compared and not ticked by themselves.
    uncertain = result["uncertain"] = set()
    if system == "EdgeTX":
        # SCRIPTS and SCRIPTS/TOOLS are listed once: they say whether the Lua Scripts are there at
        # all, so none of their names is looked up on its own.
        card.list("SCRIPTS")
        card.list("SCRIPTS/TOOLS")
        folder = card.kind("SCRIPTS/GR") == "directory"
        scripts_text = card.evidence("SCRIPTS/GR/gr.lua") if folder else None
        # A gr.lua is the package's.
        if scripts_text is not None:
            packages["lua-scripts"] = (scripts_version(scripts_text) or "unknown", "all")
    if system == "Ethos":
        card.list("scripts")
        main = card.evidence("scripts/grsuite/main.lua")
        if main is not None:
            audio = card.names("scripts/grsuite/audio")
            if audio is None:
                uncertain.add("ethos-suite")
            languages = [name for name, kind in audio or ()
                         if kind == "directory" and re.fullmatch(r"[a-z]{2}(?:-[a-z]{2})?", name)]
            packages["ethos-suite"] = (ethos_version(main) or "unknown",
                                       languages[0] if len(languages) == 1 else None)
    # Development provenance is written inside the package's owned directory.
    # Only recognised build records may override the displayed installed label.
    roots = {
        "lua-scripts": ["SCRIPTS/GR"] if system == "EdgeTX" else [],
        "ethos-suite": ["scripts/grsuite"] if system == "Ethos" else [],
    }
    for package, directories in roots.items():
        labels = []
        for directory in directories:
            if card.known(directory) in (None, "file"):
                continue
            record = card.evidence(directory + "/gripora-build.json")
            if record == UNREADABLE and package in packages:
                uncertain.add(package)
            if not record:
                continue
            try:
                meta = validate_source_build(package, json.loads(record))
            except (ValueError, TypeError):
                continue
            labels.append(meta)
        if labels:
            packages[package] = (" / ".join(meta["version"] for meta in labels), labels[0]["language"])
    return result


class Installer:
    def __init__(self, policies, store, progress=lambda *_: None, stop=None):
        """`stop`: a threading.Event the Cancel button sets; the installation then stops after the
        current file or step. Every file done and every new phase passes through progress(), as on
        the web page, so that is where it stops. Before the journal is written nothing is left on the
        card; after it, the journal stays and Resume finishes the installation."""
        self.policies, self.store, self.stop = policies, store, stop
        self.phase, self.written = "Checking the card", False
        self.discarding = False  # removing prepared files: once begun, that runs to its end
        self.journal = None  # the phase of the journal on the card; None before the first is written
        # What an installation in one go did: files added, replaced, unchanged, removed. A Resume does
        # not know what the interrupted run found on the card and leaves None. total: the package's files.
        self.counts, self.total = None, 0

        def report(phase, done, total, detail):
            self.phase = phase
            progress(phase, done, total, detail)
            self.check_cancel()
        self.progress = report

    def check_cancel(self):
        # Pressed as the last step ended: the installation is complete, there is nothing to stop.
        if self.stop is not None and self.stop.is_set() and self.phase != "Installation complete":
            raise Cancelled(self.phase, self.written)

    def validate_tx(self, tx):
        if (not isinstance(tx, dict) or tx.get("format") != 1 or tx.get("phase") not in PHASES or
                not integer(tx.get("protectedCount"), 0, MAX_FILES) or not isinstance(tx.get("files"), list) or
                not 0 < len(tx["files"]) <= MAX_FILES):
            raise ValueError("Unrecognised updater state.")
        release = release_metadata(tx.get("release"))
        total = 0
        for record in tx["files"]:
            if (not isinstance(record, dict) or not isinstance(record.get("path"), str) or
                    not integer(record.get("size"), 0, MAX_EXPANDED) or
                    not isinstance(record.get("sha256"), str) or not HASH.fullmatch(record["sha256"])):
                raise ValueError("Invalid updater file record.")
            total += record["size"]
        if total > MAX_EXPANDED:
            raise ValueError("Unsupported updater state size.")
        policy = policy_for_release(self.policies, release)
        validate_package_paths(policy, [record["path"] for record in tx["files"]])
        # Files taken for unchanged when the installation was planned (the card held one of the same
        # size): they are neither staged nor moved, and verified in place like every other file.
        unchanged = tx.get("unchanged", [])
        paths = {record["path"] for record in tx["files"]}
        if (not isinstance(unchanged, list) or len(set(unchanged)) != len(unchanged)
                or any(not isinstance(path, str) or path not in paths or entry_file(policy, path) for path in unchanged)):
            raise ValueError("Invalid updater file record.")
        return tx

    def pending(self):
        kind = self.store.kind(WORKSPACE)
        if kind is None:
            return None
        if kind != "directory":
            raise ValueError("The card already contains a file named GRUPDATE.")
        state = self.store.read(STATE)
        if state is None:
            entries = self.store.list(WORKSPACE)
            if not entries:
                return None
            # Interrupted while the first journal was written: the scratch folder
            # only ever holds temporary copies, and the next cleanup removes it.
            if (entries == [("native-writes", "directory")]
                    and all(kind == "file" for _, kind in self.store.list(SCRATCH))):
                return None
            raise ValueError("Unrecognised GRUPDATE folder. Leave it intact.")
        if len(state) > MAX_STATE:
            raise ValueError("Updater state exceeds its size limit.")
        return self.validate_tx(json.loads(state))

    def save(self, tx, phase):
        self.written = True
        next_state = dict(tx, phase=phase)
        self.validate_tx(next_state)
        data = json.dumps(next_state, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        if len(data) > MAX_STATE:
            raise ValueError("Updater state exceeds its size limit.")
        self.store.write(STATE, data)
        if self.store.read(STATE) != data:
            raise ValueError("Updater state verification failed.")
        tx["phase"] = self.journal = phase
        debug(f"Journal: phase {phase} ({len(tx['files'])} files)")

    def policy(self, release):
        """The card's system, checked once per action from the card root's listing and
        RADIO/radio.yml (identify): the packages on the card are not needed to write one."""
        policy = policy_for_release(self.policies, release)
        self.progress("Checking the card", 0, 1, "")
        try:
            card = traced("checking the card", lambda: identify(self.store, self.stop))
        except Cancelled:
            self.check_cancel()
            raise
        if card["system"] != policy["system"]:
            raise ValueError(f"Select the root of a {policy['system']} radio card.")
        self.progress("Checking the card", 1, 1, "")
        return policy

    def matches(self, path, record):
        data = self.store.read(path)
        return data is not None and len(data) == record["size"] and sha(data) == record["sha256"]

    def holds(self, path, record):
        """Whether the card holds a file of the record's size at path. Its bytes are not read here:
        the final check reads every file, and replaces one that has the size and other contents."""
        return self.store.size(path) == record["size"]

    def verify(self, path, record):
        if not self.matches(path, record):
            raise ValueError(f"File verification failed: {path}")

    def write(self, path, data, record):
        self.store.write(path, data)
        self.verify(path, record)

    def group(self, records, phase, action, counted=lambda _record: True):
        """counted: the files this step has work with; the others report uncounted, since
        every report is a point where Cancel stops."""
        total = sum(1 for record in records if counted(record))
        self.progress(phase, 0, total, "")

        def run():
            done = 0
            for record in records:
                counts = counted(record)
                action(record)
                done += counts
                self.progress(phase, done, total, record["path"])
        traced(f"{phase}: {len(records)} files", run)

    def unchanged(self, policy, records):
        """The files taken for unchanged, by name and size, and how many of the package's names the
        card holds at all. Entry files are always written: the installation removes them before it
        restores them, last."""
        found, present = [], []
        folders = {}

        def compare(record):
            path = record["path"]
            folder = path.rsplit("/", 1)[0] if "/" in path else ""
            if folder.lower() not in folders:
                try:  # one listing per folder; a missing folder or a file in its way holds nothing
                    folders[folder.lower()] = {name.lower() for name, kind in self.store.list(folder) if kind == "file"}
                except (OSError, ValueError):
                    folders[folder.lower()] = set()
            if path.rsplit("/", 1)[-1].lower() in folders[folder.lower()]:
                present.append(path)
                if not entry_file(policy, path) and self.holds(path, record):
                    found.append(path)

        self.group(records, "Comparing with the card", compare)
        self.progress("Unchanged files", len(found), len(records), "")
        debug(f"Unchanged: {len(found)} of {len(records)} files")
        return found, len(present)

    def source(self, tx, record):
        """Where a file of the package is right now: "staged" (verified in staging) or "placed"
        (verified at its destination: unchanged from the start, or moved there while applying).
        Anything else stops the installation before another card write."""
        path = record["path"]
        if self.matches(f"{STAGING}/{path}", record):
            debug(f"locate {path}: staged")
            return "staged"
        # Never an entry file: apply removes the entries again before it restores them from staging.
        if (not entry_file(policy_for_release(self.policies, tx["release"]), path)
                and (tx["phase"] == "applying" or path in tx.get("unchanged", ())) and self.matches(path, record)):
            debug(f"locate {path}: in place")
            return "placed"
        raise SourceMissing(f"File verification failed: {STAGING}/{path}")

    def stage(self, tx, records, contents, fresh=False):
        """Put what is not on the card yet into staging and return where every file now is; the
        caller applies from that answer. What is staged was read back. fresh: a new installation,
        which has nothing in staging and leaves the files taken for unchanged to the final check; a
        resume reads every file, since the card may have changed since the interruption."""
        if {rec["path"]: rec for rec in records} != {rec["path"]: rec for rec in tx["files"]}:
            raise ValueError("Choose exactly the original package ZIP to resume staging.")
        unchanged = set(tx.get("unchanged", ()))
        policy = policy_for_release(self.policies, tx["release"])
        where = {}

        def stage_file(record):
            path = record["path"]
            if not fresh and self.matches(f"{STAGING}/{path}", record):
                where[path] = "staged"
                debug(f"stage {path}: already staged")
                return
            # Already in place: unchanged from the start, or moved there before an interruption.
            # An entry file always needs its staged copy.
            if (not entry_file(policy, path) and (path in unchanged or tx["phase"] == "applying")
                    and (fresh or self.matches(path, record))):
                where[path] = "placed"
                debug(f"stage {path}: already in place")
                return
            self.write(f"{STAGING}/{path}", contents[path], record)
            where[path] = "staged"
            debug(f"stage {path}: written ({record['size']} bytes)")

        self.group(records, "Staging package", stage_file, lambda record: not (fresh and record["path"] in unchanged))
        if tx["phase"] == "staging":
            self.save(tx, "ready")
        return where

    def check_destinations(self, tx, policy, stale):
        """Refuse file/directory conflicts at any destination before the first change."""
        removed = {path.lower() for path in stale}
        checked = set()
        for record in tx["files"]:
            parts = record["path"].split("/")
            clear = True
            for i in range(1, len(parts)):
                prefix = "/".join(parts[:i])
                if prefix.lower() in checked:
                    continue
                kind = self.store.kind(prefix)
                if kind == "file":
                    if prefix.lower() in removed:
                        clear = False
                        break
                    raise ValueError(f"A file blocks a directory: {prefix}")
                checked.add(prefix.lower())
                if kind is None:
                    clear = False
                    break
            path = record["path"]
            if clear and self.store.kind(path) == "directory" and not (
                    any(within(path, tree) for tree in policy["replaceTrees"])
                    and all(child.lower() in removed for child in self.files_in(path))):
                raise ValueError(f"A directory blocks a file: {path}")

    def files_in(self, path):
        if self.store.kind(path) is None:
            return []
        if self.store.kind(path) != "directory":
            raise ValueError(f"Expected a directory: {path}")
        files = []
        for name, kind in self.store.list(path):
            child = path + "/" + name
            files.extend(self.files_in(child) if kind == "directory" else [child])
        return files

    def prune_empty(self, path, policy):
        if protected(policy, path) or self.store.kind(path) != "directory":
            return
        for name, kind in self.store.list(path):
            if kind == "directory":
                self.prune_empty(path + "/" + name, policy)
        if not self.store.list(path):
            self.store.remove(path)

    def cleanup(self):
        # The temporary files go in one walk per tree, with progress: on a radio's slow USB storage
        # this step alone took minutes while the status still showed the last verified file.
        trees = [(path, self.store.walk_tree(path)) for path in (STAGING, SCRATCH)]
        total = sum(len(files) for _, (files, _) in trees)
        done = [0]

        def tick():
            done[0] += 1
            if done[0] % 25 == 0 or done[0] == total:
                self.progress("Removing temporary files", done[0], total, "")

        self.progress("Removing temporary files", 0, total, "")
        debug(f"Cleanup: {total} temporary files")
        for path, (files, folders) in trees:
            self.store.clear_tree(path, files, folders, tick)
            self.store.remove(path)
        self.store.remove(RESERVE)  # written by older versions of the web page
        if any(name.lower() not in ("transaction.json", "transaction.json.crswap") for name, _ in self.store.list(WORKSPACE)):
            raise ValueError("Unexpected files remain in GRUPDATE; inspect them before clearing.")
        self.store.remove(STATE + ".crswap")
        self.store.remove(STATE)
        if not self.store.list(WORKSPACE):
            self.store.remove(WORKSPACE)

    def finish(self, tx, records=None):
        """records: what this action has not verified in place yet; every file when it starts here."""
        self.group(tx["files"] if records is None else records, "Verifying installation", lambda record: self.verify(record["path"], record))
        if tx["phase"] != "complete":
            self.save(tx, "complete")
        self.cleanup()
        self.progress("Installation complete", 1, 1, "")

    def check_space(self, records, phase):
        """The system says how much is free; writing and reading back a file of the needed size
        told the same and took long on a radio's slow USB storage."""
        total = sum(record["size"] for record in records)
        self.progress(phase, 0, total, "")
        with from_card():
            free = shutil.disk_usage(self.store.root).free
            needed = space_needed([record["size"] for record in records], cluster_size(self.store.root))
        debug(f"Space check: {needed} bytes needed for {len(records)} files, {free} bytes free")
        if free < needed:
            raise SpaceError(needed, free)
        self.progress(phase, total, total, "")

    def repair_reserve(self, records, unchanged):
        """What the final check may need to replace files taken for unchanged: a replacement is
        written as a temporary file while the old one is still there, one at a time."""
        presumed = set(unchanged)
        return sorted((record for record in records if record["path"] in presumed), key=lambda record: -record["size"])[:1]

    def verify_code(self, tx, policy, contents=None):
        """Every code and resource file, read where it now is. One that was taken for unchanged by
        its size and holds other contents is written from the package here (contents, while the ZIP
        is at hand) and read back; any other mismatch stops the installation before the entry files
        return."""
        presumed = set(tx.get("unchanged", ()))
        replaced = []

        def check(record):
            path = record["path"]
            if contents is None or path not in presumed:
                self.verify(path, record)
            elif not self.matches(path, record):
                self.write(path, contents[path], record)
                replaced.append(path)
                debug(f"replace {path}: same size, other contents")
        self.group([record for record in tx["files"] if not entry_file(policy, record["path"])],
                   "Verifying code and resources", check)
        if self.counts:
            self.counts["unchanged"] -= len(replaced)
            self.counts["replaced"] += len(replaced)
        if replaced:
            note(f"Replaced after the check: {len(replaced)} files of the same size with other contents")

    def nothing_installed(self, policy):
        """Whether the card holds nothing of this package yet: no entry file and none of the folders it owns."""
        if any(self.store.kind(entry + suffix) for entry in policy["entryFiles"] for suffix in ("", "c", ".crswap", "c.crswap")):
            return False
        return not any(self.store.kind(tree) for tree in policy["replaceTrees"])

    def write_directly(self, tx, policy, contents):
        """A card without this package: there is no working installation to keep until the new one
        is complete, so every file is written straight to its place instead of to staging first. The
        journal says "applying" before the first of them; Resume after an interruption keeps what is
        in place and needs the original ZIP for the rest."""
        debug("Nothing of this package is on the card: files are written straight to their place")
        self.check_destinations(tx, policy, [])
        unchanged = set(tx.get("unchanged", ()))

        def write(record):
            path = record["path"]
            if not permitted(policy, path):
                raise ValueError(f"Refusing to install outside the package: {path}")
            if path in unchanged:
                debug(f"place {path}: skipped, already in place")
                return
            self.write(path, contents[path], record)
            debug(f"place {path}: written ({record['size']} bytes)")
        self.save(tx, "applying")
        self.group([record for record in tx["files"] if not entry_file(policy, record["path"])], "Installing code and resources", write,
                   lambda record: record["path"] not in unchanged)
        self.verify_code(tx, policy, contents)
        starts = [record for record in tx["files"] if entry_file(policy, record["path"])]
        self.group(starts, "Restoring entry files", write)
        self.finish(tx, starts)

    def apply(self, tx, where=None, contents=None):
        """The card was checked at the start of this action. where: where this action's staging left
        every file; without it (a resume from the journal alone) every file is looked for. contents:
        the package's files, while its ZIP is at hand."""
        policy = policy_for_release(self.policies, tx["release"])
        if tx["phase"] == "complete":
            self.finish(tx)
            return
        if tx["phase"] not in ("ready", "applying"):
            raise ValueError("The package has not been fully staged.")
        if where is None:
            where = {}

            def locate(record):
                where[record["path"]] = self.source(tx, record)

            self.group(tx["files"], "Verifying staging", locate)
        entries = [entry + suffix for entry in policy["entryFiles"] for suffix in ("", "c", ".crswap", "c.crswap")]
        wanted = {record["path"].lower() for record in tx["files"]}
        removed = set()
        for path in entries:
            kind = self.store.kind(path)
            if kind == "directory":
                raise ValueError(f"A directory blocks an entry file: {path}")
            if kind == "file" and path.lower() not in wanted:  # bytecode, a browser's leftovers
                removed.add(path.lower())
        stale = [path for tree in policy["replaceTrees"] for path in self.files_in(tree)
                 if not protected(policy, path) and path.lower() not in wanted]
        removed.update(path.lower() for path in stale)  # an entry file inside a folder of the package is in both
        self.check_destinations(tx, policy, stale)
        # Staged files are moved into place, which takes no new space; the entry files are copied
        # (their staged copies are kept until the end), so their space is checked before any of
        # them is removed, on a resume too. So is the space the final check needs to replace a file
        # (only while the package is at hand).
        reserve = self.repair_reserve(tx["files"], tx.get("unchanged", ())) if contents is not None else []
        self.check_space([record for record in tx["files"] if entry_file(policy, record["path"])] + reserve, "Checking allocation")
        if tx["phase"] == "ready":
            self.save(tx, "applying")
        # Cancel stops here for the last time before anything installed is removed.
        self.progress("Removing obsolete package files", 0, len(stale), "")
        for path in entries:
            if is_verbose() and self.store.kind(path) is not None:  # one more lookup, only for the debug log
                debug(f"remove entry {path}")
            self.store.remove(path)
            if self.store.kind(path) is not None:
                raise ValueError(f"Could not remove the previous entry: {path}")
        debug(f"Obsolete package files: {len(stale)}")
        for i, path in enumerate(stale, 1):
            if not permitted(policy, path):
                raise ValueError(f"Refusing to remove an unowned file: {path}")
            self.store.remove(path)
            debug(f"remove obsolete {path}")
            self.progress("Removing obsolete package files", i, len(stale), path)
        if self.counts:
            self.counts["removed"] = len(removed)
        for tree in policy["replaceTrees"]:
            self.prune_empty(tree, policy)

        def place(record):
            # A rename on the same card: nothing is copied. Staging was verified above and the
            # file is verified again in place at the end. A file already in place stays as it is.
            if where[record["path"]] == "staged":
                self.store.move(f"{STAGING}/{record['path']}", record["path"])
                where[record["path"]] = "placed"
                debug(f"place {record['path']}: moved")
            else:
                debug(f"place {record['path']}: skipped, already in place")

        def copy(record):
            # Entry files are copied, so their staged copies survive a resume after the entries
            # were removed again.
            path = record["path"]
            if not self.matches(path, record):
                data = self.store.read(f"{STAGING}/{path}")
                if data is None or sha(data) != record["sha256"] or len(data) != record["size"]:
                    raise ValueError(f"Staging verification failed: {path}")
                self.write(path, data, record)
                debug(f"restore entry {path}: copied")
            else:
                debug(f"restore entry {path}: already in place")

        code = [record for record in tx["files"] if not entry_file(policy, record["path"])]
        self.group(code, "Installing code and resources", place, lambda record: where[record["path"]] == "staged")
        # Every code and resource file, the unchanged ones too, is verified where it now is before
        # the entries that start them return. Only the entries, copied after this, are then left.
        self.verify_code(tx, policy, contents)
        starts = [record for record in tx["files"] if entry_file(policy, record["path"])]
        self.group(starts, "Restoring entry files", copy)
        self.finish(tx, starts)

    def install(self, release, data):
        self.written = False  # one Installer may install several packages, one after the other
        self.journal, self.counts = None, None
        debug(f"Install {release['packageId']} {release['version']} ({release['asset']}, {len(data)} bytes)")
        policy = self.policy(release)
        if self.pending():
            raise ValueError("Finish or cancel the existing updater transaction first.")
        records, contents, count = traced("reading the archive", lambda: prepare(policy, release, data))
        debug(f"Archive: {len(records)} files, {count} protected left out; SHA-256 and size match")
        unchanged, present = self.unchanged(policy, records)
        self.total = len(records)
        self.counts = dict(added=len(records) - present, replaced=present - len(unchanged), unchanged=len(unchanged), removed=0)
        kept = set(unchanged)
        # Before the first card write: staging needs the space of every file it writes. The entry files
        # count twice, since they are copied from staging (after a direct installation by a resume).
        self.check_space([record for record in records if record["path"] not in kept]
                         + [record for record in records if entry_file(policy, record["path"])]
                         + self.repair_reserve(records, unchanged), "Checking free space")
        tx = dict(format=1, phase="staging", release=release, files=records, protectedCount=count)
        if unchanged:
            tx["unchanged"] = unchanged
        self.check_cancel()  # the last moment nothing is on the card yet
        self.save(tx, "staging")
        if self.nothing_installed(policy):
            self.write_directly(tx, policy, contents)
        else:
            self.apply(tx, self.stage(tx, records, contents, fresh=True), contents)

    def resume(self, data=None, recover=None):
        """Finish an interrupted installation. `recover`, if given, returns the original ZIP again
        (downloaded or from the app's cache); it is asked for only when a file is neither staged nor
        in place, and its bytes must match the journal's SHA-256 like any ZIP."""
        tx = self.pending()
        if not tx:
            raise ValueError("There is no interrupted installation.")
        self.written = True  # the journal is on the card: a stop leaves it there, as it was found
        self.journal, self.counts, self.total = tx["phase"], None, len(tx["files"])
        debug(f"Resume: journal phase {tx['phase']}, {len(tx['files'])} files, {'with' if data is not None else 'without'} the ZIP")
        policy = self.policy(tx["release"])
        if tx["phase"] == "staging" and data is None and recover is not None:
            data = recover()
        if tx["phase"] == "staging" and data is None:
            raise ValueError("Provide the original ZIP to complete staging.")
        # Left by an interruption during the web page's space check, it would take the space the files need.
        if self.store.kind(RESERVE):
            self.store.remove(RESERVE)
        where = None
        if data is not None and tx["phase"] != "complete":
            records, contents, _ = prepare(policy, tx["release"], data)
            where = self.stage(tx, records, contents)
        try:
            self.apply(tx, where)
        except SourceMissing:
            # Raised while locating the files, before any change: stage again from the original.
            if data is not None or recover is None:
                raise
            debug("Resume: a file is neither staged nor in place; fetching the original ZIP again")
            original = recover()
            if original is None:
                raise
            records, contents, _ = prepare(policy, tx["release"], original)
            self.apply(tx, self.stage(tx, records, contents))

    def cancel(self):
        tx = self.pending()
        if not tx:
            raise ValueError("There is no interrupted installation.")
        self.written, self.journal = True, tx["phase"]
        self.policy(tx["release"])
        if tx["phase"] not in ("staging", "ready"):
            raise ValueError("The existing installation has been modified. Resume the update.")
        debug(f"Cancel: journal phase {tx['phase']}")
        # Once files are removed the discard runs to its end: a stop here would leave a journal that
        # reads as fully staged while its files are gone, which Resume cannot finish without the ZIP.
        self.stop = None
        self.cleanup()
