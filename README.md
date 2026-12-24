# ext4

A Caye plugin repository with all our Caye plugins in one repo. Caye reads `index.json` at the repo root and installs the release you pick.

## Plugins

| Plugin | Plugin ID | Version | Package | Source |
| ------ | --------- | ------- | ------- | ------ |
| FFMPEG Download | `com.example.ffmpegdownload` | 0.2.1 | [ffmpegdownload-0.2.1.zip](https://github.com/shido275/ext4/releases/download/com.example.ffmpegdownload-0.2.1/ffmpegdownload-0.2.1.zip) | `ffmpeg-download/` |
| YT Music | `com.example.ytmusic` | 0.8.0 | [ytmusic-0.8.0.zip](https://github.com/shido275/ext4/releases/download/com.example.ytmusic-0.8.0/ytmusic-0.8.0.zip) | `yt-music/` |
| Archive Music | `com.example.archivemusic` | 0.1.0 | [archivemusic-0.1.0.zip](https://github.com/shido275/ext4/releases/download/com.example.archivemusic-0.1.0/archivemusic-0.1.0.zip) | `archive-music/` |
| SoundCloud | `com.example.soundcloud` | 0.1.1 | [soundcloud-0.1.1.zip](https://github.com/shido275/ext4/releases/download/com.example.soundcloud-0.1.1/soundcloud-0.1.1.zip) | `soundcloud/` |
| Audiomack | `com.example.audiomack` | 0.1.0 | [audiomack-0.1.0.zip](https://github.com/shido275/ext4/releases/download/com.example.audiomack-0.1.0/audiomack-0.1.0.zip) | `audiomack/` |
| Bandcamp | `com.example.bandcamp` | 0.1.0 | [bandcamp.caye.zip](https://github.com/shido275/ext4/releases/download/bandcamp-v0.1.0/bandcamp.caye.zip) | `bandcamp/` |

## Add the repo in Caye

Add `shido275/ext4` in Caye, or paste `https://raw.githubusercontent.com/shido275/ext4/main/index.json`.

`index.json` lists each release: plugin ID, version, package URL, SHA-256 digest, SDK range, release notes, description and icon. Each package is a `.zip` release asset in this repo, and Caye checks it against the digest.

## Layout

- `index.json`: the catalog for all plugins in this repo.
- `ffmpeg-download/`, `yt-music/`, `archive-music/`, `soundcloud/`, `audiomack/`, `bandcamp/`: the source of each plugin (`manifest.json`, `backend.js`, `assets/`, `LICENSE`, `README.md`, `package.json`).
- GitHub Releases: one release per plugin version, with the installable `.zip` as its asset. The FFMPEG Download package also holds the bundled FFmpeg programs in `bin/` (about 33 MB unpacked). `bin/` is not in git.
