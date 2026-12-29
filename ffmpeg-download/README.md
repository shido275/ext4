# FFMPEG Download

A Caye plugin that downloads music with FFmpeg and tags it with MusicBrainz and Discogs metadata. It adds **FFmpeg Download** to Caye's download flow for music tracks and albums.

**Repository:** `shido275/ext4` (the Caye plugin repo that holds all our plugins). To install from the repository, add `shido275/ext4` in Caye, or paste `https://raw.githubusercontent.com/shido275/ext4/main/index.json`. `index.json` lists each release: version, download link, SHA-256 digest and release notes.

The tag rules follow EchoDown (`LuftVerbot/echo-echodown-extension`), an Android extension for the Echo player. EchoDown reads a downloaded audio file, embeds the cover as `attached_pic`, and writes tags with FFmpeg (`-metadata title=`, `artist=`, `album=`, `date=`, `album_artist=`, `genre=`, `track=`, `disc=`, `isrc=`). This plugin uses the same FFmpeg tag steps and adds MusicBrainz IDs.

## What it does

- **Release search:** searches four sources and mixes the results in one list. Each option shows its source.
  - **YouTube Music:** full songs and albums.
  - **SoundCloud:** tracks from the public SoundCloud web API. Full tracks use SoundCloud's HLS or progressive stream. Preview-only tracks show "30s preview". Tracks that need SoundCloud's DRM are skipped.
  - **Audiomack:** songs from Audiomack's public web API with a signed play link. Tracks that need Audiomack Plus or are region-restricted are skipped.
  - **Deezer:** tracks and albums from the public Deezer API. Deezer gives only a 30-second preview, so every Deezer option is marked "30s preview" or "30s previews".
  - For an album item, the first options are albums (YouTube Music first, then Deezer). If no album matches, it lists songs. For a track item or a typed search, it lists songs; a plain text search also lists matching albums.
- **Download client:** runs the download inside Caye.
  1. **Plan:** reads the album or track from its source, looks up the release and recording on MusicBrainz, and (when a Discogs token is set) on Discogs.
  2. **Encode:** for each track, gets a fresh audio stream from the source (an HLS playlist for YouTube Music and SoundCloud, or a one-segment HLS playlist around the Deezer preview, SoundCloud progressive file or Audiomack signed link). It fetches the cover (Cover Art Archive first, then the source artwork, then a built-in default cover), and passes the playlist and the cover to an approved FFmpeg tool as temporary input files. FFmpeg fetches the audio segments over HTTPS, encodes the track, embeds the cover and writes the tags into the tool's output file.
  3. **Save:** the plugin creates the download folder when it is missing, copies the FFmpeg output into it in 1 MiB chunks, and verifies the saved file. Caye scans the file into the library.
- **Controls:** cancel (keep, partial or delete files), delete files, remove. Progress shows the planned files and their sizes.

Version 0.3.0 fixes the error `FFmpeg failed: Error opening output files: No such file or directory`. Before this version FFmpeg wrote straight to the download folder path, and that failed when Caye had not created the folder yet. Now FFmpeg writes its own output file and the plugin saves it into the folder.

Version 0.3.1 fixes the install error `This file isn't a valid plugin package, or its signature doesn't match.` The audio format hint was longer than Caye's 200-character limit for a connection field hint, so Caye rejected the manifest. The hint is now shorter. The publisher is now `shido275`. The plugin code, permissions and tool arguments are the same as 0.3.0.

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
- **Tool approval.** The plugin declares three tools: `ffmpeg-mp3`, `ffmpeg-flac`, `ffmpeg-m4a`. Each runs the bundled FFmpeg with fixed arguments. An administrator must approve each tool once. Caye extracts the binary to a private folder and makes it executable only after approval. Without approval the download stops with a clear error. If a plugin update changes the arguments of a tool, Caye disables that tool until an administrator approves it again. Version 0.3.0 changed the arguments of all three tools (the output is now a tool output file instead of a folder path), so approve them again after this update.
- **Tool permissions.** The plugin asks for `tool:ffmpeg-mp3`, `tool:ffmpeg-flac` and `tool:ffmpeg-m4a`.
- **File permissions.** The plugin asks for `files.server` and `files.server.write` to check and create the download folder and to save finished files into it. Approve the download folder for the plugin, or approve the write request when Caye asks.
- **No accounts or keys.** The four sources use their public web APIs. You do not need a YouTube, SoundCloud, Audiomack or Deezer account.
- **Discogs token (optional).** Create a personal access token on Discogs and paste it in the connection settings.

## Bundled FFmpeg

The bundled programs are small LGPLv3 builds of FFmpeg 8.1.4 (ffmpeg only) with LAME 3.100 (`libmp3lame`), Mbed TLS 3.6.4 (HTTPS) and zlib 1.3.1 (PNG and JPEG cover art). `sources/ffmpeg-build.txt` lists the source archives, licenses and build flags. `sources/build-target.sh` and `sources/build-macos-intel.sh` hold the build steps.

## Notes and limits

- Source audio is lossy (YouTube Music about 128 kbps AAC, SoundCloud AAC 160 kbps or MP3, Audiomack M4A, Deezer MP3 preview). FLAC keeps that quality in a 16-bit lossless file; it cannot add detail that the stream does not have.
- Deezer's public API gives only a 30-second preview. The plugin saves that preview and marks it in the option name. It does not bypass Deezer's limits.
- SoundCloud gives full tracks when the uploader allows it. Some tracks are preview-only, and some major-label tracks use FairPlay DRM; the plugin skips DRM tracks.
- Audiomack gives full tracks through a signed link. Tracks that need Audiomack Plus, or that are region-restricted, are skipped or fail with a clear message.
- The source APIs are public web endpoints, not paid developer APIs. They can change or ask for a slower request rate at any time. The plugin reads a fresh SoundCloud client ID from SoundCloud's public web bundle when its saved ID stops working.
- MusicBrainz allows about one request per second. The plugin waits between calls and retries when MusicBrainz is busy.
- An album download takes one status poll to plan, then up to two tracks per poll. Saving each file copies it in 1 MiB chunks through Caye.

## Files

- `manifest.json`: plugin manifest, permissions, the connection fields and the three FFmpeg tools.
- `backend.js`: provider (`com.example.ffmpegdownload:client`) with `acquisition.find`, `resolve`, `submit`, `status`, `control`, `reconcile` and `test`.
- `assets/icon.svg`: plugin icon.
- `assets/cover.jpg`: default cover art for tracks without Cover Art Archive or JPEG/PNG source artwork.
- `bin/`: bundled FFmpeg programs (one per OS and CPU).
- `sources/`: build notice and build scripts for the bundled FFmpeg programs.
