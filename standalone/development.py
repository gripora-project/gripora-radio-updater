"""Build radio packages from immutable official GitHub source archives.

The selected source is data, never an executable build script. The product
uses its own reviewed packing and translation routines for supported layouts.
"""
from dataclasses import dataclass
import io
import json
from pathlib import Path
import re
import stat
import tempfile
from urllib.parse import urlsplit
from urllib.request import Request, urlopen
import zipfile
import zlib

from core import (DEVELOPMENT_BUILDER, MAX_ARCHIVE, MAX_EXPANDED, MAX_FILES, UNKNOWN_VERSION, LocalZipError,
                  detect_packages, fetch, local_release, official_release, package_version, policy_for_release, prepare, sha,
                  validate_source_build, valid_path, unique_paths, verify_expected_sha256)
import development_i18n as i18n
from diagnostics import debug, is_verbose, traced

MAX_SOURCE = 256 * 1024 * 1024
MAX_SOURCE_EXPANDED = 512 * 1024 * 1024
COMMIT = re.compile(r"[0-9a-f]{40}")
LOCALE = re.compile(r"[a-z]{2}(?:-[a-z]{2})?")
TEXT_EXTENSIONS = (".lua", ".ts", ".tsx", ".js", ".jsx", ".json", ".md", ".txt")
PROVENANCE = "gripora-build.json"
OFFICIAL = {
    "lua-scripts": "gripora-project/gripora-lua-edgetx",
    "ethos-suite": "gripora-project/gripora-lua-ethos-suite",
}
VERSION_TABLE = re.compile(
    r'(version\s*=\s*\{[^}]*major\s*=\s*(\d+)\s*,\s*minor\s*=\s*(\d+)\s*,\s*'
    r'revision\s*=\s*(\d+)\s*,\s*suffix\s*=\s*")([^"]*)(")', re.S)


@dataclass(frozen=True)
class Branch:
    """A source commit to build: a branch head, an open pull request's head, or a recent commit.

    `kind` is "branch", "pull" or "commit"; a pull request's commit may come from a fork and is
    fetched through the official repository, which serves every pull request head."""
    name: str
    commit: str
    default: bool = False
    kind: str = "branch"
    label: str = ""
    fork: bool = False
    source: str = ""  # the repository a pull request's head comes from

    def __post_init__(self):
        if (not isinstance(self.name, str) or not 1 <= len(self.name) <= 255
                or re.search(r"[\x00-\x1f\x7f]", self.name)
                or not isinstance(self.commit, str) or not COMMIT.fullmatch(self.commit)
                or self.kind not in ("branch", "pull", "commit") or re.search(r"[\x00-\x1f\x7f]", self.label or "")):
            raise ValueError("Invalid official branch reference.")


def repository(package):
    if package not in OFFICIAL:
        raise ValueError("Unknown development package.")
    return OFFICIAL[package]


def discover_branches(package):
    repo = repository(package)
    base = f"https://api.github.com/repos/{repo}"
    info = json.loads(fetch(base, 2 * 1024 * 1024))
    default = info.get("default_branch")
    branches = []
    for page in range(1, 21):
        rows = json.loads(fetch(f"{base}/branches?per_page=100&page={page}", 8 * 1024 * 1024))
        if not isinstance(rows, list) or len(rows) > 100:
            raise ValueError("Unexpected branch listing.")
        branches.extend(Branch(row["name"], row["commit"]["sha"], row["name"] == default) for row in rows)
        if len(rows) < 100:
            break
    else:
        raise ValueError("Branch listing exceeds its supported size.")
    if not branches or len({b.name for b in branches}) != len(branches) or sum(b.default for b in branches) != 1:
        raise ValueError("The official default branch is missing or ambiguous.")
    return sorted(branches, key=lambda branch: (not branch.default, branch.name.casefold()))


def commit_date(package, commit):
    """The committer date (YYYY-MM-DD) of an official commit, or "" when GitHub does not say."""
    if not COMMIT.fullmatch(commit or ""):
        raise ValueError("Invalid commit.")
    row = json.loads(fetch(f"https://api.github.com/repos/{repository(package)}/commits/{commit}", 4 * 1024 * 1024))
    date = (((row.get("commit") or {}).get("committer") or {}).get("date") or "")[:10] if isinstance(row, dict) else ""
    return date if re.fullmatch(r"\d{4}-\d{2}-\d{2}", date) else ""


def version_entry(branch, date=""):
    """How a branch reads in a package's Version list: "master (abc1234, 2026-12-01)"."""
    return f"{branch.name} ({branch.commit[:7]}" + (f", {date})" if date else ")")


def discover_version_entries(package):
    """The package's official branches for the Version list, default branch first, the
    default branch with its commit date. Raises when GitHub cannot be reached."""
    branches = discover_branches(package)
    try:
        date = commit_date(package, branches[0].commit)
    except (OSError, ValueError):
        date = ""  # the entries still appear, only without the date
    return [(branch, date if branch.default else "") for branch in branches]


def _one_line(text, limit=60):
    text = re.sub(r"[\x00-\x1f\x7f]+", " ", str(text or "")).strip()
    return text if len(text) <= limit else text[:limit - 1] + "\u2026"


def discover_pulls(package):
    """Open pull requests of the official repository, newest first, each pinned to its head."""
    repo = repository(package)
    rows = json.loads(fetch(f"https://api.github.com/repos/{repo}/pulls?state=open&per_page=50", 8 * 1024 * 1024))
    if not isinstance(rows, list):
        raise ValueError("Unexpected pull request listing.")
    pulls = []
    for row in rows:
        head = row.get("head") or {}
        source = (head.get("repo") or {}).get("full_name") or "deleted fork"
        number = row.get("number")
        if not isinstance(number, int):
            continue
        fork = source != repo
        try:
            pulls.append(Branch(f"PR #{number}", head.get("sha", ""), kind="pull", fork=fork, source=source,
                                label=f"PR #{number}: {_one_line(row.get('title'))}" + (f" ({source})" if fork else "")))
        except ValueError:
            continue  # a row without a usable head commit
    return pulls


def discover_commits(package, branch, count=20):
    """The newest commits of the default branch, each pinned."""
    repo = repository(package)
    rows = json.loads(fetch(f"https://api.github.com/repos/{repo}/commits?sha={branch.commit}&per_page={count}", 8 * 1024 * 1024))
    if not isinstance(rows, list):
        raise ValueError("Unexpected commit listing.")
    commits = []
    for row in rows:
        sha = row.get("sha", "")
        detail = row.get("commit") or {}
        date = ((detail.get("committer") or {}).get("date") or "")[:10]
        message = _one_line((detail.get("message") or "").splitlines()[0] if detail.get("message") else "")
        try:
            commits.append(Branch(f"{branch.name}@{sha[:7]}", sha, kind="commit",
                                  label=f"{branch.name} {sha[:7]} {date} {message}".strip()))
        except ValueError:
            continue
    return commits


def discover_sources(package):
    """Branches, then open pull requests, then the default branch's recent commits. The pull
    request and commit lists are extras: when GitHub refuses them (rate limit), the branches
    are still offered."""
    branches = discover_branches(package)
    default = next(branch for branch in branches if branch.default)
    extra = []
    for listing in (lambda: discover_pulls(package), lambda: discover_commits(package, default)):
        try:
            extra += listing()
        except (OSError, ValueError):
            pass
    return branches + extra


def layout_from_names(package, names):
    names = set(names)
    if package == "lua-scripts":
        for prefix in ("src/", ""):
            if {prefix + "SCRIPTS/TOOLS/gr.lua", prefix + "SCRIPTS/GR/gr.lua"} <= names:
                return "gr", prefix
    elif package == "ethos-suite":
        for prefix in ("src/grsuite", "scripts/grsuite", "grsuite"):
            if prefix + "/main.lua" in names:
                modern = prefix + "/i18n/en.json" in names or (prefix == "src/grsuite" and "bin/i18n/json/en.json" in names)
                return ("ethos-source" if modern else "ethos-legacy"), prefix
    raise ValueError("This branch does not contain a recognised source layout.")


def languages_from_names(package, names):
    names = set(names)
    layout, root = layout_from_names(package, names)
    if layout in ("gr", "ethos-legacy"):
        return ["all"]
    prefix, suffix = root + "/i18n/", ".json"
    available = {name[len(prefix):-len(suffix)] for name in names
                 if name.startswith(prefix) and name.endswith(suffix)
                 and LOCALE.fullmatch(name[len(prefix):-len(suffix)])}
    if package == "ethos-suite":
        modern = {name.split("/")[-1][:-5] for name in names
                  if name.startswith("bin/i18n/json/") and name.endswith(".json")
                  and LOCALE.fullmatch(name.split("/")[-1][:-5])}
        available |= modern
    if not available or "en" not in available:
        raise ValueError("The source branch lacks supported translation bundles.")
    return sorted(available, key=lambda lang: (lang != "en", lang))


def discover_languages(package, branch):
    if package == "lua-scripts":
        return ["all"]
    repo = repository(package)
    address = f"https://api.github.com/repos/{repo}/git/trees/{branch.commit}?recursive=1"
    tree = json.loads(fetch(address, 12 * 1024 * 1024))
    if tree.get("truncated") or not isinstance(tree.get("tree"), list):
        raise ValueError("The official source tree listing is incomplete.")
    return languages_from_names(package, [row["path"] for row in tree["tree"] if row.get("type") == "blob"])


class SourceTree:
    """Read only explicitly selected regular files out of a pinned source ZIP."""
    def __init__(self, archive, package, commit):
        self.archive = archive
        expected = repository(package).split("/")[-1] + "-" + commit + "/"
        entries = archive.infolist()
        if not entries or len(entries) > 50_000 or sum(i.file_size for i in entries) > MAX_SOURCE_EXPANDED:
            raise ValueError("Unsupported source archive size.")
        self.entries = {}
        for item in entries:
            if not item.orig_filename.startswith(expected):
                raise ValueError("Downloaded archive does not identify the selected commit.")
            if item.is_dir():
                continue
            path = item.orig_filename[len(expected):]
            valid_path(path)
            if path in self.entries:
                raise ValueError(f"Duplicate source file: {path}")
            self.entries[path] = item

    def has(self, path):
        return path in self.entries

    def below(self, prefix):
        return any(name.startswith(prefix.rstrip("/") + "/") for name in self.entries)

    def read(self, path):
        item = self.entries.get(path)
        if item is None:
            raise ValueError(f"Missing source file: {path}")
        mode = (item.external_attr >> 16) & 0o170000
        if (item.flag_bits & 0x41 or item.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
                or mode not in (0, stat.S_IFREG) or item.file_size > MAX_EXPANDED):
            raise ValueError(f"Unsupported source file: {path}")
        return self.archive.read(item)

    def copy(self, output, source, destination, exclude=()):
        """Only explicit reviewed subtrees can be copied to the package map."""
        source = source.rstrip("/") + "/"
        for path in sorted(self.entries):
            if not path.startswith(source):
                continue
            relative = path[len(source):]
            parts = relative.split("/")
            if any(relative == item or relative.startswith(item + "/") for item in exclude):
                continue
            if (any(part in ("__pycache__", "__MACOSX", ".git", ".DS_Store") or part.startswith("._") for part in parts)
                    or relative.lower().endswith((".luac", ".pyc", ".pyo"))):
                continue
            target = valid_path((destination.rstrip("/") + "/" if destination else "") + relative)
            if target in output:
                raise ValueError(f"Overlapping source layouts: {target}")
            output[target] = self.read(path)


def identity(base, branch):
    safe = re.sub(r"[^A-Za-z0-9.-]+", "-", branch.name).strip(".-")[:max(1, min(38, 80 - len(base) - 14))] or "branch"
    return f"{base}-{safe}-{branch.commit[:12]}"


def meta_record(package, branch, layout, language, version):
    record = dict(format=1, repository=repository(package), branch=branch.name,
                  commit=branch.commit, builder=DEVELOPMENT_BUILDER, layout=layout,
                  language=language, version=version)
    if branch.kind != "branch":
        record["kind"] = branch.kind
    if branch.fork:
        record["headRepository"] = branch.source  # fetched through the official repository
    return record


def json_bytes(value):
    return (json.dumps(value, ensure_ascii=False, sort_keys=True, indent=2) + "\n").encode("utf-8")


def build_lua_scripts(tree, branch, layout, root):
    files = {}
    tree.copy(files, root + "SCRIPTS", "SCRIPTS")
    tree.copy(files, root + "WIDGETS", "WIDGETS")
    core = "SCRIPTS/GR"
    path, pattern = core + "/gr.lua", r'(luaVersion\s*=\s*")([^"]+)(")'
    match = re.search(pattern, files[path].decode("utf-8")) if path in files else None
    if not match or not re.fullmatch(r"[0-9][0-9A-Za-z.-]{0,40}", match[2]):
        raise ValueError("Cannot determine the Lua Scripts source version.")
    version = identity(match[2], branch)
    content = re.sub(pattern, lambda m: m[1] + version + m[3], files[path].decode("utf-8"), count=1)
    files[path] = content.encode("utf-8")
    return files, version, core


def resolve_ethos_text(text, translations, stats):
    """Use the shared upstream transform primitives with Ethos JSON keys."""
    def replace(match):
        key = match[1].strip()
        resolved = i18n.resolve_key(translations, key)
        if resolved is None:
            stats[key] = stats.get(key, 0) + 1
            return match[0]
        value, reverse = resolved
        transforms = {}
        value = i18n.apply_transform_pipeline(str(value), match[2], match[3] or "", transforms)
        if transforms.get("unknown_transform") or transforms.get("transform_errors"):
            raise ValueError(f"Unsupported Ethos translation transform for {key}")
        if i18n._should_reverse_text(value, reverse):
            value = i18n._reverse_text_for_hebrew_display(value)
        return i18n._sanitize_for_insertion(value)
    return i18n.TAG_RE.sub(replace, text)


def build_ethos(tree, branch, layout, root, language):
    files = {}
    tree.copy(files, root, "")
    main = files["main.lua"].decode("utf-8")
    installed_folder = re.search(r'\bbaseDir\s*=\s*"([^"]+)"', main)
    if installed_folder and installed_folder[1] != "grsuite":
        raise ValueError("Unsupported Ethos install folder.")
    version_table = VERSION_TABLE.search(main)
    if version_table:
        base = ".".join(version_table[i] for i in (2, 3, 4))
        version = identity(base, branch)
        suffix = version[len(base)+1:]
        files["main.lua"] = VERSION_TABLE.sub(lambda m: m[1] + suffix + m[6], main, count=1).encode()
        if "lib/build_info.lua" in files:
            info = files["lib/build_info.lua"].decode("utf-8")
            info, count = VERSION_TABLE.subn(lambda m: m[1] + suffix + m[6], info, count=1)
            if count != 1:
                raise ValueError("Cannot update the Ethos runtime build identity.")
            files["lib/build_info.lua"] = info.encode()
    else:
        old = re.search(r'(config\.Version\s*=\s*")([^"]+)(")', main)
        if not old or not re.fullmatch(r"[0-9][0-9A-Za-z.-]{0,40}", old[2]):
            raise ValueError("Cannot determine the Ethos source version.")
        base = old[2]
        version = identity(base, branch)
        files["main.lua"] = (main[:old.start(2)] + version + main[old.end(2):]).encode()
    unresolved = {}
    if layout == "ethos-source":
        candidate = "bin/i18n/json/" + language + ".json"
        source_path = candidate if tree.has(candidate) else root + "/i18n/" + language + ".json"
        translations = json.loads(tree.read(source_path))
        files["i18n/" + language + ".json"] = json.dumps(translations, ensure_ascii=False, indent=2, sort_keys=True).encode()
        for path in sorted(files):
            if path.lower().endswith(TEXT_EXTENSIONS):
                text = files[path].decode("utf-8")
                new = resolve_ethos_text(text, translations, unresolved)
                if new != text:
                    files[path] = new.encode("utf-8")

        audio = "bin/sound-generator/soundpack/" + language
        if not tree.below(audio):
            audio = "bin/sound-generator/soundpack/en"
        if tree.below(audio):
            # Match the official locale soundpack override. The bundled
            # English fallback in the app tree remains available.
            destination = "audio/" + language + "/"
            for path in list(files):
                if path.startswith(destination):
                    del files[path]
            tree.copy(files, audio, destination)
        elif not any(path.startswith("audio/en/") for path in files):
            raise ValueError("The source branch lacks the required Ethos sound pack.")
        files["ethos_lua_manifest.json"] = json_bytes({
            "manifestVersion": 1, "name": "Gripora Lua Ethos Suite",
            "key": "org.gripora.ethos-suite", "version": base, "folder": "grsuite",
            "files": ["**"]})
    return files, version, "", unresolved


def deterministic_zip(files):
    unique_paths(list(files))
    if not files or len(files) > MAX_FILES or sum(map(len, files.values())) > MAX_EXPANDED:
        raise ValueError("Development package exceeds its permitted size.")
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as archive:
        for path in sorted(files):
            info = zipfile.ZipInfo(valid_path(path), (1980, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.create_system = 3
            info.external_attr = (stat.S_IFREG | 0o644) << 16
            archive.writestr(info, files[path], compresslevel=6)
    return output.getvalue()


def build_archive(policies, package, branch, language, source):
    size = source.stat().st_size if isinstance(source, Path) else len(source)
    if not 0 < size <= MAX_SOURCE:
        raise ValueError("Unsupported source archive size.")
    file = source if isinstance(source, Path) else io.BytesIO(source)
    with zipfile.ZipFile(file) as archive:
        tree = SourceTree(archive, package, branch.commit)
        layout, root = layout_from_names(package, tree.entries)
        debug(f"Development source {branch.commit[:12]}: {len(tree.entries)} entries, layout {layout}")
        if language not in languages_from_names(package, tree.entries):
            raise ValueError("The selected source commit does not provide this language.")
        warnings = {}
        if package == "lua-scripts":
            files, version, install_root = build_lua_scripts(tree, branch, layout, root)
        else:
            files, version, install_root, warnings = build_ethos(tree, branch, layout, root, language)
    provenance = meta_record(package, branch, layout, language, version)
    if warnings:
        # Ethos upstream retains unresolved markers and reports them. The UI
        # makes that condition explicit before the package is installed or exported.
        provenance["translationWarnings"] = dict(keys=len(warnings), occurrences=sum(warnings.values()),
                                                 examples=sorted(warnings)[:12])
    target = (install_root + "/" if install_root else "") + PROVENANCE
    if target in files:
        raise ValueError("The upstream source contains a reserved development provenance filename.")
    files[target] = json_bytes(provenance)
    data = deterministic_zip(files)
    debug(f"Development package: {len(files)} files, {len(data)} bytes, version {version}")
    asset = f"{package}-development-{branch.commit[:12]}-{language}.zip"
    release = dict(local_release(package, asset, data), version=version, language=language, sourceBuild=provenance)
    # The same immutable policy and ZIP verifier used by the installer must
    # accept the generated bytes before the pilot can install or export them.
    traced("verifying the development package", lambda: prepare(policy_for_release(policies, release), release, data))
    return release, data


def download_and_build(policies, package, branch, language, progress=lambda *_: None):
    repo = repository(package)
    if policies[package]["repository"] != repo:
        raise ValueError("Development repository differs from the reviewed policy.")
    url = f"https://codeload.github.com/{repo}/zip/{branch.commit}"
    with tempfile.TemporaryDirectory(prefix="gripora-source-") as directory:
        path = Path(directory) / "source.zip"
        progress("Downloading selected source commit", 0, 0, branch.commit[:12])
        request = Request(url, headers={"User-Agent": "Gripora-Updater"})

        def download():
            with urlopen(request, timeout=120) as response, path.open("wb") as target:
                address = urlsplit(response.geturl())
                if address.scheme != "https" or address.netloc != "codeload.github.com":
                    raise ValueError("Unexpected source archive download address.")
                count = 0
                while chunk := response.read(1024 * 1024):
                    count += len(chunk)
                    if count > MAX_SOURCE:
                        raise ValueError("Source archive exceeds its allowed size.")
                    target.write(chunk)
                    progress("Downloading selected source commit", count, max(count, 1), f"{count // (1024*1024)} MiB")
                return count
        count = traced(f"download source {repo} {branch.commit[:12]}", download)
        debug(f"Source archive: {count} bytes")
        progress("Building development package", 0, 1, branch.name)
        release, data = traced(f"building {package} {branch.name} ({language})",
                               lambda: build_archive(policies, package, branch, language, path))
        progress("Development package verified", 1, 1, release["sha256"])
        return release, data


MAX_SHOWN = 6


def package_names(policies, packages):
    return ", ".join(policies[package]["name"] for package in packages)


def top_level(paths):
    """What the top level of a ZIP holds, for the refusal of a ZIP that is no known package."""
    found = sorted({path.split("/")[0] for path in paths if path.split("/")[0]})
    shown = [name[:40] + "..." if len(name) > 40 else name for name in found[:MAX_SHOWN]]
    return ", ".join(shown) + (", ..." if len(found) > MAX_SHOWN else "")


# Where an exported development ZIP keeps its provenance, per package.
DEVELOPMENT_ROOTS = {
    "lua-scripts": ("SCRIPTS/GR/",),
    "ethos-suite": ("", "grsuite/", "scripts/grsuite/"),
}


def detect_local_package(policies, paths, official):
    """Which package a local ZIP is: the package of the published release it is (any package in the
    catalogue), else the one package its layout matches (core.detect_packages). None or more than
    one is refused. The same rule as the web page (src/local.ts). The desktop app also recognises
    the development ZIPs it exports by their provenance file."""
    if official is not None:
        debug(f"Local ZIP: package {official['packageId']} (published release)")
        return official["packageId"]
    candidates = detect_packages(policies, paths)
    names = set(paths)
    for package, roots in DEVELOPMENT_ROOTS.items():
        if package not in candidates and any(root + PROVENANCE in names for root in roots):
            debug(f"Local ZIP: development build provenance of {package}")
            candidates.append(package)
    candidates = [package for package in policies if package in candidates]
    debug("Local ZIP: layout candidates: " + (", ".join(candidates) or "none"))
    if not candidates:
        raise LocalZipError("error.localUnknown", packages=package_names(policies, policies),
                            found=top_level(paths) or "-")
    if len(candidates) > 1:
        raise LocalZipError("error.localAmbiguous", packages=package_names(policies, candidates))
    debug(f"Local ZIP: package {candidates[0]} (layout)")
    return candidates[0]


def examine_local_zip(policies, system, filename, data, expected_sha256, releases=()):
    """Check a local ZIP before anything is written, on the tab of `system`; the same rule as
    src/local.ts.

    Returns (release, check), check being "official", "checksum" or "unverified". A SHA-256 that
    was entered must match exactly. The package is detected (detect_local_package): a published
    release of any package (same SHA-256 and size) is that release, with the catalogue's version
    and language; any other ZIP is the one package its layout matches. A package of the other
    system is refused with the tab it belongs to. A ZIP that is no published release is recorded
    with the version from its own files ("unknown" if they name none) and language "all": the
    whole package is installed as it is. An exported development ZIP keeps its declared
    provenance. Without an entered SHA-256 it is marked unverified."""
    if len(data) > MAX_ARCHIVE:
        raise LocalZipError("error.zipSize")
    if is_verbose():  # the SHA-256 once more, only for the debug log
        debug(f"Local ZIP {Path(filename).name}: {len(data)} bytes, SHA-256 {sha(data)}")
    checked = verify_expected_sha256(data, expected_sha256)
    debug("Local ZIP: the entered SHA-256 matches" if checked else "Local ZIP: no SHA-256 entered")
    official = official_release(releases, data)
    debug(f"Local ZIP: published release {official['tag']} ({official['asset']}) of {official['packageId']}"
          if official is not None else "Local ZIP: no published release matches")
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            paths = [item.filename for item in archive.infolist() if not item.is_dir()]
    except (zipfile.BadZipFile, zlib.error, ValueError, OSError, RuntimeError, NotImplementedError) as error:
        debug(f"Local ZIP: not readable as a ZIP: {error}")
        raise LocalZipError("error.localUnreadable") from None
    if not paths:
        debug("Local ZIP: not readable as a ZIP: no files")
        raise LocalZipError("error.localUnreadable")
    package = detect_local_package(policies, paths, official)
    policy = policies[package]
    if policy["system"] != system:
        debug(f"Local ZIP: {package} belongs to the {policy['system']} tab, not {system}")
        raise LocalZipError("error.localOtherTab", name=policy["name"], system=policy["system"])
    if official is not None:
        return dict(official), "official"
    found = traced("reading the version from the package", lambda: package_version(package, data))
    debug(f"Local ZIP: version from the package: {found or 'none'}")
    release = local_release(package, filename, data, found or UNKNOWN_VERSION, unverified=not checked)
    return local_development_release(policies, package, release, data), "checksum" if checked else "unverified"


def local_development_release(policies, package, release, data):
    """Recover the declared provenance of an exported development ZIP."""
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        candidates = [i for i in archive.infolist() if i.filename in
                      {prefix + PROVENANCE for prefix in DEVELOPMENT_ROOTS[package]}]
        if not candidates:
            return release
        if len(candidates) != 1 or candidates[0].file_size > 8192:
            raise ValueError("Invalid development provenance in local ZIP.")
        meta = validate_source_build(package, json.loads(archive.read(candidates[0])))
    release.update(version=meta["version"], language=meta["language"], sourceBuild=meta)
    prepare(policy_for_release(policies, release), release, data)
    return release
