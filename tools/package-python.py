"""Build the portable desktop app with the active Python/PyInstaller environment."""
import argparse
import hashlib
import json
from pathlib import Path
import platform
import subprocess
import sys
import tempfile
import zipfile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bundle-packages", action="store_true")
    parser.add_argument("--self-test", action="store_true", help="run the packaged executable's self-test")
    options = parser.parse_args()
    root = Path(__file__).resolve().parents[1]
    metadata = root / "dist" / "catalog.json"
    if not metadata.is_file():
        raise SystemExit("Run npm run catalog:metadata before packaging.")
    version_file = root / "dist" / "version.json"
    if not version_file.is_file():
        raise SystemExit("Run npm run build before packaging.")
    built = json.loads(version_file.read_text(encoding="utf-8"))
    current = json.loads(subprocess.run(["node", str(root / "tools" / "version.mjs"), "--json"], cwd=root, check=True,
                                        capture_output=True, text=True).stdout)
    if built != current:
        # The commit too: two commits under one release tag share a label.
        raise SystemExit(f"dist/version.json is {built}, the source is {current}; run npm run build again.")
    label = built["label"]
    file_label = built["fileLabel"]
    platform_name = {"Windows": "win32", "Darwin": "darwin", "Linux": "linux"}[platform.system()]
    # Archive names as the EdgeTX suite updater's: windows, macos, linux.
    system_name = {"win32": "windows", "darwin": "macos", "linux": "linux"}[platform_name]
    machine = platform.machine().lower()
    arch = {"amd64": "x64", "x86_64": "x64", "arm64": "arm64", "aarch64": "arm64",
            "x86": "x86", "i386": "x86", "i686": "x86"}.get(machine, machine)
    (root / "artifacts").mkdir(exist_ok=True)
    output = Path(tempfile.mkdtemp(prefix="python-desktop-", dir=root / "artifacts"))
    # The archive and the program in it both carry the version (a snapshot's also its commit):
    # gripora-updater-0.1.4-snapshot-6a8ee29-windows-x64.zip holds gripora-updater-0.1.4-snapshot-6a8ee29.exe.
    name = f"gripora-updater-{file_label}"
    base = f"{name}-{system_name}-{arch}"
    args = [sys.executable, "-m", "PyInstaller", "--onefile", "--noupx", "--clean",
            "--name", name, "--distpath", str(output), "--workpath", str(output / "build"),
            "--specpath", str(output), "--add-data", f"{metadata}:dist", "--add-data", f"{version_file}:dist",
            "--add-data", f"{root / 'dist' / 'images' / 'favicon-192.png'}:dist/images",
            "--add-data", f"{root / 'dist' / 'i18n'}:dist/i18n"]
    if options.bundle_packages:
        catalogue = json.loads(metadata.read_text(encoding="utf-8"))
        for release in catalogue["releases"]:
            path = root / "dist" / release["file"]
            if not path.is_file() or path.stat().st_size != release["size"] or hashlib.sha256(path.read_bytes()).hexdigest() != release["sha256"]:
                raise SystemExit(f"Run npm run catalog:sync first; missing or changed ZIP: {path.name}")
        args += ["--add-data", f"{root / 'dist' / 'packages'}:dist/packages"]
    if platform_name == "darwin":
        # A macOS app is a folder (.app); PyInstaller no longer builds it as one file.
        args[args.index("--onefile")] = "--onedir"
    if platform_name in ("win32", "darwin"):
        args += ["--windowed"]
    args.append(str(root / "standalone" / "app.py"))
    subprocess.run(args, cwd=root, check=True)
    archive = output / (base + ".zip")
    if platform_name == "darwin":
        bundle_dir = output / (name + ".app")
        executable = bundle_dir / "Contents" / "MacOS" / name
        # ditto keeps the bundle's symbolic links and permissions, which zipfile would flatten.
        subprocess.run(["ditto", "-c", "-k", "--keepParent", str(bundle_dir), str(archive)], check=True)
        with zipfile.ZipFile(archive, "a", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as bundle:
            bundle.write(root / "LICENSE", "LICENSE")
    else:
        executable = output / (name + (".exe" if platform_name == "win32" else ""))
        with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as bundle:
            bundle.write(executable, executable.name)  # keeps the executable bit on Linux
            bundle.write(root / "LICENSE", "LICENSE")
    with zipfile.ZipFile(archive) as bundle:
        if bundle.testzip() is not None:
            raise RuntimeError("Distribution archive failed CRC verification.")
    if options.self_test:
        # The packaged app reports the version it was built as.
        reported = subprocess.run([str(executable), "--version"], capture_output=True, text=True, timeout=120).stdout.strip()
        if reported != label:
            raise SystemExit(f"The packaged app reports {reported!r}, the build is {label!r}.")
        print(f"VERSION: {reported}")
        tls = subprocess.run([str(executable), "--check-tls"], capture_output=True, text=True, timeout=120)
        print((tls.stdout + tls.stderr).strip())
        if tls.returncode == 1:
            raise SystemExit("The packaged app could not verify HTTPS with the system certificate store.")
        # Start the app the way a pilot gets it: from the unpacked archive, with the
        # system's own unzip tool, so lost links or permissions show up here.
        unpacked = output / "unpacked"
        unpacked.mkdir()
        if platform_name == "darwin":
            subprocess.run(["ditto", "-x", "-k", str(archive), str(unpacked)], check=True)
            started = unpacked / (name + ".app") / "Contents" / "MacOS" / name
        elif platform_name == "linux":
            subprocess.run(["unzip", "-q", str(archive), "-d", str(unpacked)], check=True)
            started = unpacked / name
        else:
            with zipfile.ZipFile(archive) as bundle:
                bundle.extractall(unpacked)
            started = unpacked / executable.name
        result = output / "self-test.json"
        run = subprocess.run([str(started), "--self-test", str(result)], cwd=output, timeout=300)
        detail = result.read_text(encoding="utf-8") if result.is_file() else "no result written"
        if run.returncode != 0:
            raise SystemExit(f"Packaged self-test failed: {detail}")
        print(f"SELF-TEST: {detail}")
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    # LF on every system, so `sha256sum -c` reads the Windows build's file on Linux and macOS too.
    archive.with_suffix(".sha256").write_bytes(f"{digest}  {archive.name}\n".encode("ascii"))
    print(f"EXE: {executable} ({executable.stat().st_size} bytes)")
    print(f"ZIP: {archive} ({archive.stat().st_size} bytes)")
    print(f"SHA256: {digest}")


if __name__ == "__main__":
    main()
