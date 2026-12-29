#!/usr/bin/env python3
"""Build each plugin package, attach it to its GitHub release, and keep index.json in sync.

For every plugin folder (a folder with manifest.json and backend.js):
- build <pluginId>-<version>.zip from the folder
- create the release <pluginId>-<version> if it does not exist
- upload or replace the zip asset on that release
- update the plugin entry in index.json (url, digest, notes, description, tags, icon)
"""

import hashlib
import io
import json
import pathlib
import subprocess
import sys
import tempfile
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
REPO = "shido275/ext4"
RAW = f"https://raw.githubusercontent.com/{REPO}/main"
PUBLISHER = "shido275"
NOT_IN_PACKAGE = {"README.md", "package.json", ".gitignore"}

# Release tag and asset name overrides: plugin id -> (tag template, asset template).
# Other plugins use <pluginId>-<version> and <shortName>-<version>.zip.
RELEASE_NAMING = {
    "com.example.bandcamp": ("bandcamp-v{version}", "bandcamp.caye.zip"),
}


def package_name(pid):
    prefix = "com.example."
    return pid[len(prefix):] if pid.startswith(prefix) else pid


def release_names(pid, version):
    if pid in RELEASE_NAMING:
        tag_tpl, asset_tpl = RELEASE_NAMING[pid]
        return tag_tpl.format(version=version), asset_tpl.format(version=version)
    return f"{pid}-{version}", f"{package_name(pid)}-{version}.zip"


def gh(*args, check=True):
    print("+ gh", " ".join(args), flush=True)
    return subprocess.run(["gh", *args], check=check, text=True, capture_output=True)


def package_files(folder):
    files = []
    for path in sorted(folder.rglob("*")):
        if not path.is_file():
            continue
        rel = path.relative_to(folder)
        if rel.parts[0] in NOT_IN_PACKAGE or any(part.startswith(".") for part in rel.parts):
            continue
        if path.suffix.lower() == ".zip":
            continue
        files.append((rel.as_posix(), path))
    return files


def build_zip(folder):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for name, path in package_files(folder):
            info = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            info.external_attr = 0o644 << 16
            info.compress_type = zipfile.ZIP_DEFLATED
            zf.writestr(info, path.read_bytes())
    return buf.getvalue()


def release_assets(tag):
    r = gh("release", "view", tag, "--repo", REPO, "--json", "assets", check=False)
    if r.returncode != 0:
        return None
    return {a["name"] for a in json.loads(r.stdout).get("assets", [])}


def index_entry(folder, manifest, url, digest):
    sdk = manifest.get("sdk", "1.0.0")
    entry = {
        "pluginId": manifest["id"],
        "name": manifest["name"],
        "version": manifest["version"],
        "url": url,
        "digest": digest,
        "publisher": manifest.get("publisher", PUBLISHER),
        "sdk": sdk if sdk.startswith("^") else "^" + sdk,
        "notes": manifest.get("releaseNotes", ""),
        "description": manifest.get("description", ""),
    }
    if manifest.get("tags"):
        entry["tags"] = manifest["tags"]
    if manifest.get("icon"):
        entry["icon"] = f"{RAW}/{folder.name}/{manifest['icon']}"
    return entry


def main():
    index_path = ROOT / "index.json"
    index = json.loads(index_path.read_text(encoding="utf-8"))
    releases = index.setdefault("releases", [])
    changed = False
    if index.get("publisher") != PUBLISHER:
        index["publisher"] = PUBLISHER
        changed = True
    for folder in sorted(ROOT.iterdir()):
        if not folder.is_dir() or folder.name.startswith("."):
            continue
        manifest_path = folder / "manifest.json"
        if not (manifest_path.is_file() and (folder / "backend.js").is_file()):
            continue
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        pid = manifest["id"]
        ver = manifest["version"]
        tag, asset = release_names(pid, ver)
        url = f"https://github.com/{REPO}/releases/download/{tag}/{asset}"
        data = build_zip(folder)
        digest = hashlib.sha256(data).hexdigest()
        entry = index_entry(folder, manifest, url, digest)
        pos = next((i for i, r in enumerate(releases) if r.get("pluginId") == pid), None)
        current = releases[pos] if pos is not None else None
        assets = release_assets(tag)
        if assets is not None:
            for old in sorted(assets):
                if old != asset and old.startswith("com.example.") and old.endswith(".zip"):
                    r = gh("release", "delete-asset", tag, old, "--repo", REPO, "--yes", check=False)
                    print(f"deleted old asset: {old}" if r.returncode == 0 else f"could not delete old asset: {old}")
        if current == entry and assets is not None and asset in assets:
            print(f"up to date: {tag}")
            continue
        with tempfile.TemporaryDirectory() as tmp:
            zip_path = pathlib.Path(tmp) / asset
            zip_path.write_bytes(data)
            if assets is None:
                notes = manifest.get("releaseNotes") or f"{manifest['name']} {ver}"
                gh("release", "create", tag, "--repo", REPO, "--title", f"{manifest['name']} {ver}", "--notes", notes)
                print(f"created release: {tag}")
            gh("release", "upload", tag, str(zip_path), "--repo", REPO, "--clobber")
        if pos is None:
            releases.append(entry)
        else:
            releases[pos] = entry
        changed = True
        print(f"published: {tag} sha256 {digest}")
    if changed:
        index_path.write_text(json.dumps(index, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print("index.json updated")
    else:
        print("index.json unchanged")


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as exc:
        print("failed:", exc.cmd, file=sys.stderr)
        print(exc.stdout, file=sys.stderr)
        print(exc.stderr, file=sys.stderr)
        sys.exit(1)
