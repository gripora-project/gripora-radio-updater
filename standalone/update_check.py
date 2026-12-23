"""Tells the pilot when a newer updater is published (one GitHub request at start, the newest
100 releases).

A release build looks for a newer final release; a snapshot build also for a newer snapshot.
A development build (a version with +commit) does not ask. Nothing is downloaded."""
import json
import re

REPOSITORY = "gripora-project/gripora-radio-updater"
TAG = re.compile(r"^(release|snapshot)/(\d+)\.(\d+)\.(\d+)$")
LABEL = re.compile(r"^(\d+)\.(\d+)\.(\d+)(-snapshot)?$")


def _key(numbers, final):
    # X.Y.Z-snapshot comes before X.Y.Z, as in Semantic Versioning.
    return tuple(int(n) for n in numbers) + (1 if final else 0,)


def newer_release(current, releases):
    """The newest published release worth pointing at, or None. `releases` is GitHub's list."""
    running = LABEL.match(current or "")
    if not running:
        return None  # a development build, or an unknown label
    on_snapshot = running[4] is not None
    mine = _key(running.groups()[:3], not on_snapshot)
    best = None
    for release in releases if isinstance(releases, list) else []:
        if not isinstance(release, dict) or release.get("draft"):
            continue
        match = TAG.match(release.get("tag_name") or "")
        if not match:
            continue
        final = match[1] == "release"
        if not final and not on_snapshot:
            continue
        key = _key(match.groups()[1:], final)
        if key > mine and (best is None or key > best[0]):
            label = ".".join(match.groups()[1:]) + ("" if final else "-snapshot")
            best = (key, label, release.get("html_url") or f"https://github.com/{REPOSITORY}/releases")
    return None if best is None else {"version": best[1], "url": best[2]}


def check(current, fetch):
    """One request; any failure (no network, rate limit) is silent."""
    if not LABEL.match(current or ""):
        return None
    try:
        data = fetch(f"https://api.github.com/repos/{REPOSITORY}/releases?per_page=100", 8 * 1024 * 1024)
        return newer_release(current, json.loads(data))
    except Exception:
        return None
