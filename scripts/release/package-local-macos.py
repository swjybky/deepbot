#!/usr/bin/env python3
"""Package a local DeepBot macOS arm64 app as a drag-to-install DMG."""

import argparse
import hashlib
import json
import os
import plistlib
import re
import shutil
import stat
import struct
import subprocess
import sys
import tempfile
from pathlib import Path


VOLUME = "DeepBot"
APP = "DeepBot.app"
APPLICATIONS = "/Applications"
TARGET = "macos-arm64"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def run(*args, **kwargs):
    return subprocess.run(args, check=True, **kwargs).stdout


def digest(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").digest()


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def app_version(contents):
    version = read_json(contents / "Resources/nsh/app.json")["version"]
    require(re.fullmatch(r"\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.+-]+)?", version, re.ASCII),
            f"Invalid NSH app version: {version!r}")
    return version


def short_version(version):
    return re.split(r"[-+]", version, maxsplit=1)[0]


def tree(app):
    entries = {}
    for path in sorted(app.rglob("*")):
        name = path.relative_to(app).as_posix()
        mode = path.lstat().st_mode
        if stat.S_ISLNK(mode):
            link = path.readlink()
            require(not link.is_absolute() and path.resolve(strict=True).is_relative_to(app),
                    f"Symlink escapes the bundle: {name}")
            entries[name] = (mode, str(link))
        elif stat.S_ISREG(mode):
            entries[name] = (mode, digest(path))
        else:
            require(stat.S_ISDIR(mode), f"Unsupported bundle entry: {name}")
            entries[name] = (mode, None)
    return entries


def signature(path):
    data = path.read_bytes()
    magic, cpu, subtype, kind, commands = struct.unpack_from("<5I", data)
    require(magic == 0xFEEDFACF and cpu == 0x0100000C and subtype & 0xFFFFFF == 0 and kind == 2,
            f"Expected a thin arm64 Mach-O executable: {path.name}")
    offset = 32
    platform = minimum = signature_offset = 0
    for _ in range(commands):
        command, length = struct.unpack_from("<2I", data, offset)
        require(length >= 8 and offset + length <= len(data), f"Invalid load command: {path.name}")
        if command == 0x32:  # LC_BUILD_VERSION
            platform, minimum = struct.unpack_from("<2I", data, offset + 8)
        elif command == 0x1D:  # LC_CODE_SIGNATURE
            signature_offset, signature_size = struct.unpack_from("<2I", data, offset + 8)
        offset += length
    require(platform == 1 and minimum and offset <= signature_offset and
            signature_offset + signature_size <= len(data), f"Missing macOS build or signature: {path.name}")
    embedded = data[signature_offset:signature_offset + signature_size]
    magic, size, count = struct.unpack_from(">3I", embedded)
    require(magic == 0xFADE0CC0 and size <= len(embedded), f"Invalid embedded signature: {path.name}")
    blobs = {}
    for index in range(count):
        slot, start = struct.unpack_from(">2I", embedded, 12 + 8 * index)
        length, = struct.unpack_from(">I", embedded, start + 4)
        require(start + length <= size and slot not in blobs, f"Invalid signature slot: {path.name}")
        blobs[slot] = embedded[start:start + length]

    directory = blobs[0]
    magic, _, _, flags, hashes, _, special, pages, code_limit = struct.unpack_from(">9I", directory)
    hash_size, hash_type, _, exponent = struct.unpack_from(">4B", directory, 36)
    page_size = 1 << exponent
    require(magic == 0xFADE0C02 and (hash_type, hash_size) == (2, 32) and
            code_limit == signature_offset and pages == (code_limit + page_size - 1) // page_size,
            f"Unsupported SHA-256 CodeDirectory: {path.name}")
    for page, start in enumerate(range(0, code_limit, page_size)):
        expected = directory[hashes + page * hash_size:hashes + (page + 1) * hash_size]
        require(hashlib.sha256(data[start:min(start + page_size, code_limit)]).digest() == expected,
                f"Code page {page} differs: {path.name}")
    print(f"{path.name}: arm64, mode {stat.S_IMODE(path.stat().st_mode):04o}, "
          f"min macOS {minimum >> 16}.{minimum >> 8 & 255}.{minimum & 255}, "
          f"flags 0x{flags:x}, {pages} code pages verified", flush=True)
    slots = [directory[hashes - slot * hash_size:hashes - (slot - 1) * hash_size]
             for slot in range(1, special + 1)]
    return minimum, flags, blobs, slots


def check_app(app, version, node_reference):
    contents = app / "Contents"
    resources = contents / "Resources"
    runtime = resources / "deepbot-runtime"
    info_path = contents / "Info.plist"
    info = plistlib.loads(info_path.read_bytes())
    nsh = read_json(resources / "nsh/app.json")
    build = read_json(runtime / "build-info.json")
    require(info["CFBundleExecutable"] == VOLUME and info["CFBundlePackageType"] == "APPL" and
            info["CFBundleIdentifier"] == nsh["id"] and info["CFBundleSupportedPlatforms"] == ["MacOSX"],
            "Info.plist does not describe the NSH DeepBot application")
    require(info["CFBundleShortVersionString"] == short_version(version) and
            info.get("DeepBotBuildVersion", info["CFBundleShortVersionString"]) == version and
            re.fullmatch(r"\d+(?:\.\d+){0,2}", info["CFBundleVersion"], re.ASCII) and
            nsh["version"] == build["version"] == version and build["target"] == TARGET,
            "App version differs between Info.plist, NSH and runtime metadata")
    require((resources / "nsh/bundle.nshc").stat().st_size > 0, "Missing NSH bytecode")
    agent = runtime / "agent"
    manifest = read_json(agent / "package.json")
    require(manifest["name"] == "@deepbot/agent" and (agent / "src/main.ts").is_file(), "Missing DeepBot Agent")
    require((agent / "src/runtime/chat-tools.ts").is_file(), "Missing DeepBot Agent chat-tools.ts")
    require((agent / "src/multihost/relay-client.ts").is_file(), "Missing DeepBot Agent relay-client.ts")
    for name, expected in manifest["dependencies"].items():
        require(read_json(agent / "node_modules" / name / "package.json")["version"] == expected,
                f"Bundled Agent dependency version differs: {name}")

    executable, node = contents / "MacOS/DeepBot", contents / "MacOS/node"
    for binary in (executable, node):
        require(stat.S_IMODE(binary.lstat().st_mode) & 0o111 == 0o111, f"Missing execute bits: {binary.name}")
    minimum, flags, app_blobs, slots = signature(executable)
    node_minimum, node_flags, node_blobs, _ = signature(node)
    declared = info["LSMinimumSystemVersion"]
    actual = f"{minimum >> 16}.{minimum >> 8 & 255}"
    require(actual == declared and node_minimum <= minimum and build.get("minimumMacOS", declared) == declared,
            "Mach-O and bundle minimum macOS versions differ")
    require(flags & 0x2 and app_blobs.get(0x10000, b"") in (b"", bytes.fromhex("fade0b0100000008")),
            "DeepBot must use an ad hoc CodeDirectory without an identity signature")
    require(not node_flags & 0x2 and len(node_blobs.get(0x10000, b"")) > 8,
            "Node must retain its upstream identity signature")
    if node_reference:
        require(digest(node) == digest(node_reference), "Bundled Node differs from the supplied upstream binary")

    seal_path = contents / "_CodeSignature/CodeResources"
    require(len(slots) >= 3 and slots[0] == digest(info_path) and slots[2] == digest(seal_path),
            "Info.plist or CodeResources differs from its signed digest")
    sealed = plistlib.loads(seal_path.read_bytes())["files2"]
    require("MacOS/node" in sealed, "Node is missing from the App resource seal")
    node_cdhash = hashlib.sha256(node_blobs[0]).digest()[:20]
    for name, entry in sealed.items():
        path = contents / name
        require(path.is_relative_to(contents) and ".." not in Path(name).parts, f"Invalid seal path: {name}")
        if "symlink" in entry:
            valid = os.readlink(path) == entry["symlink"]
        elif name == "MacOS/node" and "cdhash" in entry:
            valid = node_cdhash == entry["cdhash"]
        else:
            valid = "hash2" in entry and digest(path) == entry["hash2"]
        require(valid, f"App resource seal differs: {name}")
    for path in resources.rglob("*"):
        if path.is_symlink() or path.is_file():
            require(path.relative_to(contents).as_posix() in sealed, f"Unsealed bundle resource: {path.name}")
    print(f"Version {version}, minimum macOS {declared}; ad hoc App signature, {len(sealed)} sealed entries; "
          f"Node retains its CMS signature{' and matches upstream binary' if node_reference else ''}", flush=True)


def assemble(app, version, deploy, node_dist, signer):
    contents = app / "Contents"
    runtime = contents / "Resources/deepbot-runtime"
    node = contents / "MacOS/node"
    require(not runtime.exists() and not node.exists(), "--agent expects an NSH bundle without an embedded runtime")
    agent = runtime / "agent"
    agent.mkdir(parents=True)
    for entry in ("src", "node_modules"):
        shutil.copytree(deploy / entry, agent / entry, symlinks=True)
    shutil.copy2(deploy / "package.json", agent / "package.json")
    shutil.copy2(node_dist / "bin/node", node)
    shutil.copy2(node_dist / "LICENSE", runtime / "LICENSE-Node")
    shutil.copy2(Path(__file__).resolve().parents[2] / "LICENSE", runtime / "LICENSE-DeepBot")
    info_path = contents / "Info.plist"
    info = plistlib.loads(info_path.read_bytes())
    info.update(CFBundleShortVersionString=short_version(version), DeepBotBuildVersion=version)
    info_path.write_bytes(plistlib.dumps(info))
    build = {"version": version, "target": TARGET, "minimumMacOS": info["LSMinimumSystemVersion"],
             "signature": "ad hoc app bundle, original Node signature"}
    (runtime / "build-info.json").write_text(json.dumps(build, indent=2) + "\n", encoding="utf-8")
    if sys.platform == "darwin":
        run("/usr/bin/codesign", "--force", "--sign", "-", "--timestamp=none", app)
    else:
        run(signer, "--config-file", "/dev/null", "sign", "--exclude", "Contents/MacOS/node", app)


def check_app_copy(app, expected):
    actual = tree(app)
    if actual != expected:
        changed = sorted(name for name in actual.keys() | expected.keys() if actual.get(name) != expected.get(name))
        raise ValueError(f"Image app differs from staged app: {', '.join(changed[:5])}")
    print(f"Volume root contains {APP} and Applications -> {APPLICATIONS}; "
          f"{len(actual)} app entries match (bytes, modes and links)", flush=True)


def build_and_check(work, staged, image, expected, mkdmg):
    if sys.platform == "darwin":
        run("/usr/bin/hdiutil", "create", "-fs", "HFS+", "-format", "UDZO", "-volname", VOLUME,
            "-srcfolder", staged, image)
        run("/usr/bin/hdiutil", "verify", image)
        mount = work / "mounted"
        mount.mkdir()
        run("/usr/bin/hdiutil", "attach", "-readonly", "-nobrowse", "-noautoopen", "-mountpoint", mount, image)
        try:
            visible = {item.name for item in mount.iterdir() if not item.name.startswith(".")}
            require(visible == {APP, "Applications"}, "Unexpected volume root contents")
            require(os.readlink(mount / "Applications") == APPLICATIONS, "Incorrect Applications link")
            check_app_copy(mount / APP, expected)
            run("/usr/bin/codesign", "--verify", "--deep", "--strict", mount / APP)
        finally:
            run("/usr/bin/hdiutil", "detach", mount)
        return

    # UDRO keeps the packed and unpacked CRCs identical for this writer.
    run(mkdmg, "-src", staged, "-out", image, "-mode", "udro", "-name", VOLUME)
    tested = run("7z", "t", "-tDmg", image, stdout=subprocess.PIPE, text=True)
    print(tested, end="", flush=True)
    require("Everything is Ok" in tested and "WARNINGS:" not in tested, "DMG integrity check reported warnings")
    listing = run("7z", "l", "-slt", image, stdout=subprocess.PIPE, text=True)
    require("\nType = HFS\n" in listing and "\nMethod = HFSX\n" in listing, "Expected an HFSX volume in the DMG")
    _, _, catalog = listing.partition("\n----------\n")
    top_level = set(re.findall(rf"^Path = {VOLUME}/([^/\n]+)$", catalog, re.MULTILINE))
    require(top_level == {APP, "Applications"}, "Unexpected HFS volume root contents")
    link_record = next((entry for entry in catalog.split("\n\n")
                        if entry.startswith(f"Path = {VOLUME}/Applications\n")), "")
    link = run("7z", "x", "-so", image, f"{VOLUME}/Applications", stdout=subprocess.PIPE)
    require("\nMode = l" in link_record and link == APPLICATIONS.encode(), "Incorrect HFS Applications link")
    unpacked = work / "unpacked"
    run("7z", "x", "-y", "-snl", "-snld20", f"-o{unpacked}", image,
        f"{VOLUME}/{APP}", f"{VOLUME}/{APP}/*")
    check_app_copy(unpacked / VOLUME / APP, expected)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("app", type=Path, help="packaged or freshly built NSH DeepBot.app")
    parser.add_argument("--output", required=True, type=Path, help="directory for the checked DMG")
    parser.add_argument("--agent", type=Path, help="assemble and sign using this production pnpm deploy directory")
    parser.add_argument("--node-dist", type=Path, help="verified upstream Darwin arm64 Node directory")
    parser.add_argument("--rcodesign", default="rcodesign", help="Linux ad hoc signer for --agent")
    parser.add_argument("--mkdmg", default="mkdmg", help="JetBrains go-dmg-writer examples/mkdmg on Linux")
    args = parser.parse_args()
    require(sys.platform in {"linux", "darwin"}, "Expected a Linux or macOS build host")
    source = args.app.resolve(strict=True)
    require(source.name == APP and source.is_dir(), f"Expected a {APP} directory")
    require(not args.agent or args.node_dist, "--agent also requires --node-dist")
    repo_root = Path(__file__).resolve().parents[2]
    if (repo_root / "scripts/check-source-copies.mjs").is_file():
        run("node", str(repo_root / "scripts/check-source-copies.mjs"), cwd=repo_root)
        run("node", str(repo_root / "scripts/check-source-copies.mjs"), "--patches", "--strict-release", cwd=repo_root)
    version = app_version(source / "Contents")
    output = args.output.resolve()
    require(not output.is_relative_to(source), "Output directory must be outside the input app")
    output.mkdir(parents=True, exist_ok=True)
    final = output / f"{VOLUME}-{version}-{TARGET}.dmg"
    require(not os.path.lexists(final), f"Output already exists: {final}")
    reference = args.node_dist / "bin/node" if args.node_dist else None

    with tempfile.TemporaryDirectory(prefix=".deepbot-dmg-", dir=output) as scratch:
        work = Path(scratch)
        staged = work / "volume"
        staged.mkdir()
        app = staged / APP
        shutil.copytree(source, app, symlinks=True)
        if args.agent:
            assemble(app, version, args.agent, args.node_dist, args.rcodesign)
        expected = tree(app)
        check_app(app, version, reference)
        (staged / "Applications").symlink_to(APPLICATIONS)
        image = work / final.name
        build_and_check(work, staged, image, expected, args.mkdmg)
        checksum = digest(image).hex()
        os.link(image, final)  # Publish a verified file without overwriting a concurrent build.
        print(f"DMG {final}\nSHA-256 {checksum}", flush=True)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, subprocess.CalledProcessError, struct.error, KeyError) as error:
        sys.exit(f"Local macOS packaging failed: {error}")
