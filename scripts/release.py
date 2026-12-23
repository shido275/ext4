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
NOT_IN_PACKAGE = {"README.md", "package.json", ".gitignore"}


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
        "publisher": manifest.get("publisher", "Community Author"),
        "sdk": sdk if sdk.startswith("^") else "^" + sdk,
        "notes": manifest.get("releaseNotes", ""),
        "description": manifest.get("description", ""),
    }
    if manifest.get("tags"):
        entry["tags"] = manifest["tags"]
    if manifest.get("icon"):
        entry["icon"] = f"{RAW}/{folder.name}/{manifest['icon']}"
    return entry


ORIGINAL_RELEASE_PY = r'''#!/usr/bin/env python3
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
NOT_IN_PACKAGE = {"README.md", "package.json", ".gitignore"}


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
        "publisher": manifest.get("publisher", "Community Author"),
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
    for folder in sorted(ROOT.iterdir()):
        if not folder.is_dir() or folder.name.startswith("."):
            continue
        manifest_path = folder / "manifest.json"
        if not (manifest_path.is_file() and (folder / "backend.js").is_file()):
            continue
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        pid = manifest["id"]
        ver = manifest["version"]
        tag = f"{pid}-{ver}"
        asset = f"{tag}.zip"
        url = f"https://github.com/{REPO}/releases/download/{tag}/{asset}"
        data = build_zip(folder)
        digest = hashlib.sha256(data).hexdigest()
        entry = index_entry(folder, manifest, url, digest)
        pos = next((i for i, r in enumerate(releases) if r.get("pluginId") == pid), None)
        current = releases[pos] if pos is not None else None
        assets = release_assets(tag)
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
'''

import hashlib
import pathlib

EXPECTED_BLOBS = {
    "ffmpeg-download/backend.js": "4db1a37c58318e351c02b689dc017ba5caec9a19",
    "ffmpeg-download/manifest.json": "db60e5a91c92cfc496bf19b2514b3d059f674012",
    "ffmpeg-download/README.md": "3375deb172d10d79fad90e92be7349e68a28fdc1",
    "ffmpeg-download/package.json": "075ca1af00b603eaec625d8c30ea2d2086ad238a",
}
ORIGINAL_RELEASE_SHA = "742d7923a362695386867ae55e030729c0290e81"

BACKEND_PATCHES = [
(
r'''// YouTube Music audio streams (googlevideo) now serve only small byte ranges, so
// FFmpeg cannot read a track link directly. The plugin asks YouTube's HLS
// manifest for the audio-only playlist and gives that playlist link to FFmpeg.
// FFmpeg fetches the segments itself.''',
r'''// YouTube Music audio streams (googlevideo) now serve only small byte ranges, so
// FFmpeg cannot read a track link directly. The plugin asks YouTube's HLS
// manifest for the audio-only playlist, downloads the playlist file, and passes
// it to FFmpeg as an input handle. FFmpeg fetches the audio segments itself.'''
),
(
r'''// Asks YouTube for the HLS master playlist of a track and returns the best audio-only playlist link.
// FFmpeg reads that link directly. Returns "" when no audio stream is offered.
async function audioPlaylistUrl(context, videoId) {''',
r'''// Asks YouTube for the HLS master playlist of a track, downloads the best audio-only
// playlist, and returns its Handle ID. Returns "" when no audio stream is offered.
async function audioPlaylistHandle(context, videoId) {'''
),
(
r'''    if (score > bestScore) {
      bestScore = score;
      best = uri;
    }
  }
  return best;
}''',
r'''    if (score > bestScore) {
      bestScore = score;
      best = uri;
    }
  }
  if (!best) return "";
  var media = await httpCall({ url: best, headers: { "User-Agent": PRODUCER_UA }, mode: "handle", timeoutMs: 15000 });
  if (!media || media.status < 200 || media.status >= 300 || !media.handle || !media.handle.id) return "";
  return media.handle.id;
}'''
),
(
r'''// Values for the MP3 and FLAC tools: 16 values (source, output, 14 tags).
function richValues(track, srcUrl, outPath) {
  return {
    t_src: srcUrl,
    t_out: outPath,''',
r'''// Values for the MP3 and FLAC tools: 16 values (output, cover codec, 14 tags).
// The audio playlist and cover art travel as input handles.
function richValues(track, outPath, coverCodec) {
  return {
    t_out: outPath,
    t_cover_fmt: coverCodec,'''
),
(
r'''// Values for the M4A tool: 12 values (source, output, 10 iTunes tags).
function appleValues(track, srcUrl, outPath) {
  var copyright = [track.label, track.catno].filter(Boolean).join(" · ");
  return {
    t_src: srcUrl,
    t_out: outPath,''',
r'''// Values for the M4A tool: 12 values (output, cover codec, 10 iTunes tags).
function appleValues(track, outPath, coverCodec) {
  var copyright = [track.label, track.catno].filter(Boolean).join(" · ");
  return {
    t_out: outPath,
    t_cover_fmt: coverCodec,'''
),
(
r'''async function fetchImageHandle(url) {
  if (!url || url.indexOf("https://") !== 0) return null;
  var res = await httpCall({ url: url, mode: "handle", timeoutMs: COVER_TIMEOUT_MS });
  if (res && res.status >= 200 && res.status < 300 && res.handle && res.handle.id) return res.handle;
  return null;
}''',
r'''async function fetchImageHandle(url) {
  if (!url || url.indexOf("https://") !== 0) return null;
  var res = await httpCall({ url: url, mode: "handle", timeoutMs: COVER_TIMEOUT_MS });
  if (!(res && res.status >= 200 && res.status < 300 && res.handle && res.handle.id)) return null;
  // Staged input files have no filename extension, so FFmpeg needs the cover codec.
  var type = String((res.headers && res.headers["content-type"]) || "").toLowerCase();
  return { id: res.handle.id, codec: type.indexOf("png") >= 0 ? "png" : "mjpeg" };
}'''
),
(
r'''  var srcUrl = await audioPlaylistUrl(context, track.videoId);
  if (!srcUrl) {''',
r'''  var srcHandle = await audioPlaylistHandle(context, track.videoId);
  if (!srcHandle) {'''
),
(
r'''  var values = format.tags === "apple"
    ? appleValues(track, srcUrl, outPath)
    : richValues(track, srcUrl, outPath);
  var run = null;
  try {
    run = await caye.tool.run({
      name: format.tool,
      inputs: { cover: cover.id },
      values: values
    });''',
r'''  var values = format.tags === "apple"
    ? appleValues(track, outPath, cover.codec)
    : richValues(track, outPath, cover.codec);
  var run = null;
  try {
    run = await caye.tool.run({
      name: format.tool,
      inputs: { src: srcHandle, cover: cover.id },
      values: values
    });'''
),
]

MANIFEST_PATCHES = [
(
r'''  "version": "0.2.0",''',
r'''  "version": "0.2.1",''', 1
),
(
r'''        "-user_agent",
        "com.google.ios.youtubeproducer/0.147.945 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
        "-i",
        "{value:t_src}",
        "-i",
        "{input:cover}",''',
r'''        "-protocol_whitelist",
        "file,http,https,tcp,tls,crypto",
        "-f",
        "hls",
        "-i",
        "{input:src}",
        "-f",
        "image2",
        "-c:v",
        "{value:t_cover_fmt}",
        "-i",
        "{input:cover}",''', 3
),
(
r'''  "releaseNotes": "Version 0.2.0: FFmpeg is now bundled. The plugin ships its own FFmpeg programs for Windows (x64, ARM64), Linux (x64, ARM64) and macOS (Intel, Apple silicon), so users do not need to install FFmpeg. Each tool uses the binary for the server's OS and CPU, and Caye verifies its SHA-256 hash before use."''',
r'''  "releaseNotes": "Version 0.2.1: Fixes the error \"FFmpeg could not run: Host request was denied or unavailable\". The plugin now downloads the YouTube audio playlist and passes it to FFmpeg as a local input file, so long playlist links never go through the tool value list. Cover art is also passed as an input file and FFmpeg fetches the audio segments over HTTPS. The tool arguments changed, so the administrator must approve the three FFmpeg tools again after the update."''', 1
),
]

README_PATCHES = [
(
r'''  2. **Encode:** for each track, asks YouTube Music for the audio-only HLS playlist, fetches the cover (Cover Art Archive first, YouTube Music artwork as fallback), and runs an approved FFmpeg tool. FFmpeg reads the audio stream itself, encodes it, embeds the cover, and writes the tags.''',
r'''  2. **Encode:** for each track, asks YouTube Music for the audio-only HLS playlist, downloads the playlist and the cover (Cover Art Archive first, YouTube Music artwork as fallback), and passes both to an approved FFmpeg tool as temporary input files. FFmpeg fetches the audio segments over HTTPS itself, encodes them, embeds the cover, and writes the tags.''', 1
),
(
r'''- **Tool approval.** The plugin declares three tools: `ffmpeg-mp3`, `ffmpeg-flac`, `ffmpeg-m4a`. Each runs the bundled FFmpeg with fixed arguments. An administrator must approve each tool once. Caye extracts the binary to a private folder and makes it executable only after approval. Without approval the download stops with a clear error.''',
r'''- **Tool approval.** The plugin declares three tools: `ffmpeg-mp3`, `ffmpeg-flac`, `ffmpeg-m4a`. Each runs the bundled FFmpeg with fixed arguments. An administrator must approve each tool once. Caye extracts the binary to a private folder and makes it executable only after approval. Without approval the download stops with a clear error. If a plugin update changes the arguments of a tool, Caye disables that tool until an administrator approves it again. Version 0.2.1 changed the arguments of all three tools, so approve them again after this update.''', 1
),
(
r'''- YouTube's audio links (`googlevideo`) no longer serve whole files to FFmpeg. They allow only small byte ranges, so FFmpeg gets the audio-only HLS playlist link instead and reads the segments itself.''',
r'''- YouTube's audio links (`googlevideo`) no longer serve whole files to FFmpeg. They allow only small byte ranges, so the plugin downloads the audio-only HLS playlist and passes it to FFmpeg as a local input file. The playlist holds HTTPS links to the audio segments, and FFmpeg fetches those segments itself.''', 1
),
]

PACKAGE_PATCHES = [
(
r'''  "version": "0.2.0",''',
r'''  "version": "0.2.1",''', 1
),
]

PATCH_FILES = {
    "ffmpeg-download/backend.js": [(o, n, 1) for o, n in BACKEND_PATCHES],
    "ffmpeg-download/manifest.json": MANIFEST_PATCHES,
    "ffmpeg-download/README.md": README_PATCHES,
    "ffmpeg-download/package.json": PACKAGE_PATCHES,
}


def git_blob_sha(data):
    return hashlib.sha1(("blob %d\0" % len(data)).encode("ascii") + data).hexdigest()


def apply_ffmpeg_021(root):
    root = pathlib.Path(root)
    backend_path = root / "ffmpeg-download" / "backend.js"
    if "async function audioPlaylistHandle(" in backend_path.read_text(encoding="utf-8"):
        return False
    for rel, pairs in PATCH_FILES.items():
        path = root / rel
        text = path.read_text(encoding="utf-8")
        for old, new, count in pairs:
            found = text.count(old)
            if found != count:
                raise RuntimeError("patch %s: found %d matches, expected %d for %r" % (rel, found, count, old[:70]))
            text = text.replace(old, new)
        path.write_text(text, encoding="utf-8")
    for rel, expected in EXPECTED_BLOBS.items():
        actual = git_blob_sha((root / rel).read_bytes())
        if actual != expected:
            raise RuntimeError("patch hash mismatch for %s: got %s, want %s" % (rel, actual, expected))
    return True


def main():
    if apply_ffmpeg_021(ROOT):
        if git_blob_sha(ORIGINAL_RELEASE_PY.encode("utf-8")) != ORIGINAL_RELEASE_SHA:
            raise RuntimeError("original release.py hash mismatch")
        (ROOT / "scripts" / "release.py").write_bytes(ORIGINAL_RELEASE_PY.encode("utf-8"))
        for args in (
            ["git", "config", "user.name", "github-actions[bot]"],
            ["git", "config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com"],
        ):
            subprocess.run(args, cwd=ROOT, check=True)
        subprocess.run(
            ["git", "add", "ffmpeg-download/backend.js", "ffmpeg-download/manifest.json", "ffmpeg-download/README.md", "ffmpeg-download/package.json", "scripts/release.py"],
            cwd=ROOT, check=True,
        )
        subprocess.run(
            ["git", "commit", "-m", "FFmpeg Download 0.2.1: send audio playlist and cover as tool inputs"],
            cwd=ROOT, check=True,
        )
        subprocess.run(["git", "push"], cwd=ROOT, check=True)
    index_path = ROOT / "index.json"
    index = json.loads(index_path.read_text(encoding="utf-8"))
    releases = index.setdefault("releases", [])
    changed = False
    for folder in sorted(ROOT.iterdir()):
        if not folder.is_dir() or folder.name.startswith("."):
            continue
        manifest_path = folder / "manifest.json"
        if not (manifest_path.is_file() and (folder / "backend.js").is_file()):
            continue
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        pid = manifest["id"]
        ver = manifest["version"]
        tag = f"{pid}-{ver}"
        asset = f"{tag}.zip"
        url = f"https://github.com/{REPO}/releases/download/{tag}/{asset}"
        data = build_zip(folder)
        digest = hashlib.sha256(data).hexdigest()
        entry = index_entry(folder, manifest, url, digest)
        pos = next((i for i, r in enumerate(releases) if r.get("pluginId") == pid), None)
        current = releases[pos] if pos is not None else None
        assets = release_assets(tag)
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
