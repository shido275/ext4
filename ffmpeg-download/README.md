# FFMPEG Download

A Caye plugin that downloads music with FFmpeg and tags it with MusicBrainz and Discogs metadata. It adds **FFmpeg Download** to Caye's download flow for music tracks and albums. It also skips SponsorBlock-marked parts of YouTube Music tracks, embeds lyrics from LRCLIB, accepts pasted track and album links, and supports yt-dlp style file name templates.

**Repository:** `shido275/ext4` (the Caye plugin repo that holds all our plugins). To install from the repository, add `shido275/ext4` in Caye, or paste `https://raw.githubusercontent.com/shido275/ext4/main/index.json`. `index.json` lists each release: version, download link, SHA-256 digest and release notes.

The tag rules follow EchoDown (`LuftVerbot/echo-echodown-extension`), an Android extension for the Echo player. EchoDown reads a downloaded audio file, embeds the cover as `attached_pic`, and writes tags with FFmpeg (`-metadata title=`, `artist=`, `album=`, `date=`, `album_artist=`, `genre=`, `track=`, `disc=`, `isrc=`). This plugin uses the same FFmpeg tag steps and adds MusicBrainz IDs.

## What it does

- **Release search:** searches several sources and mixes the results in one list. Each option shows its source.
  - **YouTube Music:** the main source. It takes 60% of the track results and 75% of the album results, and it comes first in each round.
  - **SoundCloud:** tracks from the public SoundCloud web API. Full tracks use SoundCloud's HLS or progressive stream. Preview-only tracks show "30s preview". Tracks that need SoundCloud's DRM are skipped.
  - **Audiomack:** songs from Audiomack's public web API with a signed play link. Tracks that need Audiomack Plus or are region-restricted are skipped.
  - **Deezer:** full tracks and albums, FLAC only. Deezer shows up only when the Deezer account cookie (`arl`) is set in the connection settings. A Deezer HiFi (lossless) plan is needed for FLAC.
  - For an album item, the first options are albums (YouTube Music first, then Deezer). If no album matches, it lists songs. For a track item or a typed search, it lists songs; a plain text search also lists matching albums.
- **Download client:** runs the download inside Caye.
  1. **Plan:** reads the album or track from its source, looks up the release and recording on MusicBrainz, and (when a Discogs token is set) on Discogs.
  2. **Encode:** for each track, gets a fresh audio stream from the source. YouTube Music and SoundCloud serve HLS playlists, and the plugin wraps SoundCloud progressive files and Audiomack signed links in a one-segment HLS playlist. It fetches the cover (Cover Art Archive first, then the source artwork, then a built-in default cover), and passes the playlist and the cover to an approved FFmpeg tool as temporary input files. FFmpeg fetches the audio segments over HTTPS, encodes the track, embeds the cover and writes the tags into the tool's output file.
  3. **Deezer FLAC:** Deezer tracks are always full FLAC files, whatever the format setting says. The plugin opens a Deezer web session with the `arl` cookie, asks Deezer for the FULL FLAC stream, downloads the stream in 1 MB byte ranges across the status calls, decrypts the Blowfish stripes, and keeps the decrypted chunks in Caye's cache. When every chunk is cached, it stages the whole FLAC file as a temporary input, runs the approved `ffmpeg-flac-copy` tool (stream copy, cover art, Vorbis tags) and saves the file. No Deezer preview is ever downloaded.
  4. **Save:** the plugin creates the download folder when it is missing, copies the FFmpeg output into it in 1 MiB chunks, and verifies the saved file. Caye scans the file into the library.
- **Controls:** cancel (keep, partial or delete files), delete files, remove. Progress shows the planned files and their sizes.

### Features from yt-dlp and YTDLnis

Version 0.5.0 adds four features that yt-dlp and YTDLnis offer:

- **SponsorBlock (YouTube Music):** the plugin asks the SponsorBlock API for the skip segments of the YouTube video and rebuilds the HLS audio playlist without the marked segments. Choose the category set in the connection settings: `music_offtopic` (non-music parts only), `default` (every removable category except filler, the same as yt-dlp's `--sponsorblock-remove default`) or `all` (adds filler). Cuts follow the HLS segment boundaries (about 5 seconds), so a cut can remove or leave up to one segment next to a marked part. The plugin does not send the video ID to SponsorBlock; it uses the same hashed lookup as yt-dlp.
- **Lyrics (LRCLIB):** the plugin looks the track up on [LRCLIB](https://lrclib.net) by title, artist, album and length (`/api/get`, then `/api/search` as a fallback) and writes plain or synced (LRC) lyrics into the `lyrics` tag. MP3 stores them as an ID3 `USLT` frame, FLAC as a Vorbis `LYRICS` comment, M4A as the `©lyr` atom, and Deezer FLAC files as a Vorbis comment. A missing song or a lyrics error never stops a download. When LRCLIB has only plain lyrics for a song, the synced setting writes the plain text; when it has only synced lyrics, the plain setting writes the text without the time stamps. Lyrics are capped at 8000 characters and cut at a line break.
- **Pasted links:** a YouTube, YouTube Music, SoundCloud or Deezer track or album link typed into search returns that exact item first, like sharing a link to YTDLnis. YouTube Shorts and `youtu.be` links work too. YouTube Music album share links (`music.youtube.com/playlist?list=OLAK5uy_...`) and `browse/MPREb_...` links both work.
- **File name template:** an optional template like `{artist} - {track} - {title}` renames the saved files. Tokens: `{artist}`, `{album_artist}`, `{title}`, `{album}`, `{track}` (two digits), `{disc}` and `{year}`. Unknown tokens become empty text, path separators become spaces (no subfolders), and an empty result falls back to the default name.

Version 0.3.0 fixes the error `FFmpeg failed: Error opening output files: No such file or directory`. Before this version FFmpeg wrote straight to the download folder path, and that failed when Caye had not created the folder yet. Now FFmpeg writes its own output file and the plugin saves it into the folder.

Version 0.3.1 fixes the install error `This file isn't a valid plugin package, or its signature doesn't match.` The audio format hint was longer than Caye's 200-character limit for a connection field hint, so Caye rejected the manifest. The hint is now shorter. The publisher is now `shido275`. The plugin code, permissions and tool arguments are the same as 0.3.0.

Version 0.4.0 removes the Deezer 30-second previews. Deezer downloads are full FLAC tracks only and need a Deezer HiFi account with its `arl` cookie in the connection settings. The new `ffmpeg-flac-copy` tool copies the Deezer FLAC into a tagged FLAC file with cover art. YouTube Music is the main search source again.

Version 0.4.1 stops a Deezer job with a clear message when the stream URL keeps failing (it no longer retries for ever), gives multi-disc Deezer albums the right disc total without a MusicBrainz match, and keeps a slow cover download inside the status call time budget.

Version 0.5.0 adds SponsorBlock skipping for YouTube Music, lyrics from LRCLIB, pasted track and album links, and file name templates. All four FFmpeg tools gain one `-metadata lyrics` argument, so an administrator must approve them again once. With the new settings off, the plugin behaves as in 0.4.1.

## Formats and tags

Pick one format per connection:

| Format | Audio | Tags |
| ------ | ----- | ---- |
| MP3 320 kbps | `libmp3lame`, ID3v2.3 | title, artist, album, album_artist, date, genre, track, disc, isrc, label, catalognumber, `MUSICBRAINZ_TRACKID`, `MUSICBRAINZ_ALBUMID`, `MUSICBRAINZ_ARTISTID`, lyrics (USLT) |
| FLAC 16-bit | `flac`, 16-bit samples | same tags as MP3 (Vorbis comments, lyrics as `LYRICS`) |
| M4A AAC 256 kbps | `aac`, faststart | iTunes fields: title, artist, album, album_artist, date, genre, track, disc, copyright, comment, lyrics (`©lyr`). The comment holds ISRC, label, catalog number, MusicBrainz IDs and the Discogs release ID. |

Deezer tracks ignore the format setting: they are always full FLAC files. The plugin copies the Deezer FLAC stream without re-encoding, so the file keeps the exact audio that Deezer sends, and then adds the cover and the same Vorbis tags as the FLAC row above. Tags that came with the stream are removed first.

The lyrics tag is written only when the lyrics setting is on and LRCLIB finds the song. Without lyrics the tag is left out (FFmpeg gets an empty value and writes nothing).

Every file gets the cover as an attached picture (JPEG/PNG). MusicBrainz is the main metadata source. Discogs fills gaps (genre, label, catalog number, year, track artist) when you add a personal access token. Without a token, Discogs is not used.

## Requirements

- **FFmpeg is included.** The plugin package ships its own FFmpeg programs in `bin/` for Windows (x64, ARM64), Linux (x64, ARM64) and macOS (Intel, Apple silicon). Users do not install FFmpeg. Caye checks the SHA-256 hash of each binary and uses the one for the server's OS and CPU.
- **Tool approval.** The plugin declares four tools: `ffmpeg-mp3`, `ffmpeg-flac`, `ffmpeg-m4a` and `ffmpeg-flac-copy`. Each runs the bundled FFmpeg with fixed arguments. An administrator must approve each tool once. Caye extracts the binary to a private folder and makes it executable only after approval. Without approval the download stops with a clear error. If a plugin update changes the arguments of a tool, Caye disables that tool until an administrator approves it again. Version 0.5.0 adds one `-metadata lyrics` argument to all four tools, so an administrator must approve each of them once after this update. With the lyrics setting off the value is empty and FFmpeg writes no lyrics tag.
- **Tool permissions.** The plugin asks for `tool:ffmpeg-mp3`, `tool:ffmpeg-flac`, `tool:ffmpeg-m4a` and `tool:ffmpeg-flac-copy`.
- **File permissions.** The plugin asks for `files.server` and `files.server.write` to check and create the download folder and to save finished files into it. Approve the download folder for the plugin, or approve the write request when Caye asks.
- **Deezer account cookie (optional).** Deezer downloads need a Deezer account with a HiFi (lossless) plan. Sign in on deezer.com in a browser, open the developer tools, copy the value of the `arl` cookie (Application > Cookies > `https://www.deezer.com` > `arl`), and paste it into the "Deezer account cookie (arl)" field. Without this cookie, Deezer is hidden from search. The cookie stays in Caye's secret store and is sent only to www.deezer.com (the plugin's Deezer web session).
- **Discogs token (optional).** Create a personal access token on Discogs and paste it in the connection settings.
- **Optional extras (version 0.5.0).** SponsorBlock skipping, lyrics and the file name template are connection settings. The defaults (SponsorBlock off, lyrics off, empty template) keep the 0.4.1 behaviour and make no SponsorBlock or LRCLIB requests.

## Bundled FFmpeg

The bundled programs are small LGPLv3 builds of FFmpeg 8.1.4 (ffmpeg only) with LAME 3.100 (`libmp3lame`), Mbed TLS 3.6.4 (HTTPS) and zlib 1.3.1 (PNG and JPEG cover art). `sources/ffmpeg-build.txt` lists the source archives, licenses and build flags. `sources/build-target.sh` and `sources/build-macos-intel.sh` hold the build steps.

## Notes and limits

- Source audio is lossy (YouTube Music about 128 kbps AAC, SoundCloud AAC 160 kbps or MP3, Audiomack M4A). FLAC keeps that quality in a 16-bit lossless file; it cannot add detail that the stream does not have.
- Deezer gives full FLAC files only to accounts with a Deezer HiFi plan. The plugin does not bypass Deezer's limits: without a valid `arl` cookie and a HiFi plan, a Deezer download fails with a clear message. A Deezer track larger than 64 MiB cannot be staged for FFmpeg and fails with a clear message.
- A Deezer download runs across several status calls: each call downloads and decrypts as much of the stream as fits in its time budget, the decrypted chunks wait in Caye's cache (1 hour), and a later call stages the file and runs FFmpeg. A track needs about 4 to 8 status calls; an album downloads one track after the other.
- SoundCloud gives full tracks when the uploader allows it. Some tracks are preview-only, and some major-label tracks use FairPlay DRM; the plugin skips DRM tracks.
- Audiomack gives full tracks through a signed link. Tracks that need Audiomack Plus, or that are region-restricted, are skipped or fail with a clear message.
- The source APIs are public web endpoints, not paid developer APIs. They can change or ask for a slower request rate at any time. The plugin reads a fresh SoundCloud client ID from SoundCloud's public web bundle when its saved ID stops working.
- MusicBrainz allows about one request per second. The plugin waits between calls and retries when MusicBrainz is busy.
- SponsorBlock skipping applies to YouTube Music tracks only. The plugin removes whole HLS segments that overlap a marked range, so a cut sits within about one segment (about 5 seconds on YouTube) of the marked start and end.
- Lyrics come from LRCLIB only. A track without a matching LRCLIB entry downloads without a lyrics tag. The plugin sends its name and version in the request headers as LRCLIB asks.
- Pasted links cover the full `youtube.com`, `youtu.be`, `music.youtube.com`, `soundcloud.com` and `deezer.com` track and album addresses. Short share links (`on.soundcloud.com`, `link.deezer.com`, `deezer.page.link`) and playlists other than YouTube Music album playlists are not resolved as links; search treats them as plain text.
- A file name template applies to every file of a job. Use `{track}` or `{title}` to keep album tracks apart; a name collision still gets a ` (2)` suffix.
- An album download takes one status poll to plan, then up to two tracks per poll. Saving each file copies it in 1 MiB chunks through Caye.

## Files

- `manifest.json`: plugin manifest, permissions, the connection fields and the four FFmpeg tools.
- `backend.js`: provider (`com.example.ffmpegdownload:client`) with `acquisition.find`, `resolve`, `submit`, `status`, `control`, `reconcile` and `test`.
- `assets/icon.svg`: plugin icon.
- `assets/cover.jpg`: default cover art for tracks without Cover Art Archive or JPEG/PNG source artwork.
- `bin/`: bundled FFmpeg programs (one per OS and CPU).
- `sources/`: build notice and build scripts for the bundled FFmpeg programs.
