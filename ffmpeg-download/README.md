# FFMPEG Download

A Caye plugin that downloads music with FFmpeg and tags it with MusicBrainz and Discogs metadata. It adds **FFmpeg Download** to Caye's download flow for music tracks and albums.

**Repository:** `shido275/ext4` (the Caye plugin repo that holds all our plugins). To install from the repository, add `shido275/ext4` in Caye, or paste `https://raw.githubusercontent.com/shido275/ext4/main/index.json`. `index.json` lists each release: version, download link, SHA-256 digest and release notes.

The tag rules follow EchoDown (`LuftVerbot/echo-echodown-extension`), an Android extension for the Echo player. EchoDown reads a downloaded audio file, embeds the cover as `attached_pic`, and writes tags with FFmpeg (`-metadata title=`, `artist=`, `album=`, `date=`, `album_artist=`, `genre=`, `track=`, `disc=`, `isrc=`). This plugin uses the same FFmpeg tag steps and adds MusicBrainz IDs.

## What it does

- **Release search:** offers YouTube Music results for Caye music albums and tracks.
  - For an album item, the first option is the album. Each option is one FFmpeg download (track or album).
  - For a track item or a typed search, it lists matching songs. A plain text search also lists matching albums.
- **Download client:** runs the download inside Caye.
  1. **Plan:** reads the album or track from YouTube Music, looks up the release and recording on MusicBrainz, and (when a Discogs token is set) on Discogs.
  2. **Encode:** for each track, asks YouTube Music for the audio-only HLS playlist, downloads the playlist and the cover (Cover Art Archive first, YouTube Music artwork as fallback), and passes both to an approved FFmpeg tool as temporary input files. FFmpeg fetches the audio segments over HTTPS itself, encodes them, embeds the cover, and writes the tags.
  3. The files go straight into the Caye download folder. Caye verifies them and scans them into the library.
- **Controls:** cancel (keep, partial or delete files), delete files, remove. Progress shows the planned files and their sizes.

## Formats and tags

Pick one format per connection:

| Format | Audio | Tags |
| ------ | ----- | ---- |
| MP3 320 kbps | `libmp3lame`, ID3v2.3 | title, artist, album, album_artist, date, genre, track, disc, isrc, label, catalognumber, `MUSICBRAINZ_TRACKID`, `MUSICBRAINZ_ALBUMID`, `MUSICBRAINZ_ARTISTID` |
| FLAC 16-bit | `flac`, 16-bit samples | same tags as MP3 (Vorbis comments) |
| M4A AAC 256 kbps | `aac`, faststart | iTunes fields: title, artist, album, album_artist, date, genre, track, disc, copyright, comment. The comment holds ISRC, label, catalog number, MusicBrainz IDs and the Discogs release ID. |

Every file gets the cover as an attached picture (JPEG/PNG). MusicBrainz is the main metadata source. Discogs fills gaps (genre, label, catalog number, year, track artist) when you add a personal access token. Without a token, Discogs is not used.

## Requirements

- **FFmpeg is included.** The plugin package ships its own FFmpeg programs in `bin/` for Windows (x64, ARM64), Linux (x64, ARM64) and macOS (Intel, Apple silicon). Users do not install FFmpeg. Caye checks the SHA-256 hash of each binary and uses the one for the server's OS and CPU.
- **Tool approval.** The plugin declares three tools: `ffmpeg-mp3`, `ffmpeg-flac`, `ffmpeg-m4a`. Each runs the bundled FFmpeg with fixed arguments. An administrator must approve each tool once. Caye extracts the binary to a private folder and makes it executable only after approval. Without approval the download stops with a clear error. If a plugin update changes the arguments of a tool, Caye disables that tool until an administrator approves it again. Version 0.2.1 changed the arguments of all three tools, so approve them again after this update.
- **Tool permissions.** The plugin asks for `tool:ffmpeg-mp3`, `tool:ffmpeg-flac` and `tool:ffmpeg-m4a`.
- **Discogs token (optional).** Create a personal access token on Discogs and paste it in the connection settings.

## Bundled FFmpeg

The bundled programs are small LGPLv3 builds of FFmpeg 8.1.4 (ffmpeg only) with LAME 3.100 (`libmp3lame`), Mbed TLS 3.6.4 (HTTPS) and zlib 1.3.1 (PNG cover art). `sources/ffmpeg-build.txt` lists the source archives, licenses and build flags. `sources/build-target.sh` and `sources/build-macos-intel.sh` hold the build steps.

## Notes and limits

- YouTube Music audio is lossy (about 128 kbps AAC). FLAC keeps that quality in a 16-bit lossless file; it cannot add detail that the stream does not have.
- YouTube's audio links (`googlevideo`) no longer serve whole files to FFmpeg. They allow only small byte ranges, so the plugin downloads the audio-only HLS playlist and passes it to FFmpeg as a local input file. The playlist holds HTTPS links to the audio segments, and FFmpeg fetches those segments itself.
- MusicBrainz allows about one request per second. The plugin waits between calls and retries when MusicBrainz is busy.
- An album download takes one status poll to plan, then up to two tracks per poll.

## Files

- `manifest.json`: plugin manifest, permissions, the connection fields and the three FFmpeg tools.
- `backend.js`: provider (`com.example.ffmpegdownload:client`) with `acquisition.find`, `resolve`, `submit`, `status`, `control`, `reconcile` and `test`.
- `assets/icon.svg`: plugin icon.
- `bin/`: bundled FFmpeg programs (one per OS and CPU).
- `sources/`: build notice and build scripts for the bundled FFmpeg programs.
