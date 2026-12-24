# Bandcamp

A Caye plugin for Bandcamp. It searches Bandcamp albums and tracks, reads their details, plays tracks in Caye without downloading, and downloads tracks as MP3 files into Caye's download folder.

This plugin uses Bandcamp's public web pages and public JSON endpoints. It needs no account, API key, or sign-in. It is not affiliated with Bandcamp.

## What it does

- **Search and music info:** adds a Bandcamp catalog of `caye.music:album` and `caye.music:track` items. Search by text. Albums show album artist, release type, year, runtime, cover, description, tags, and a **Listen on Bandcamp** link. When Caye asks for album children, the album shows its track list. Tracks show title, artist, runtime, cover, description, album, tags, and a **Listen on Bandcamp** link.
- **Listen without downloading:** a stream provider lists Bandcamp tracks and resolves a track to a Caye handle for Bandcamp's public 128 kbps MP3 stream. The plugin gets a fresh stream link from the track page each time, so playback links do not go stale.
- **Download:** adds **Bandcamp downloads** to Caye's download flow. Search by text, or pick a track from your library. The plugin gets a fresh stream link from the track page and gives it to Caye's background file fetch. Caye saves the file in the download folder as `<Artist> - <Title>.mp3`. Names that already exist get ` (2)`, ` (3)`, and so on. Controls: cancel (keep, partial, or delete files), delete files, and remove. Tracks that Bandcamp marks as not streamable are shown as **not eligible**.
- **Server connection only:** all work runs on the Caye server. There are no connection fields and no personal sign-in.

## Set up Bandcamp

1. Open **Settings → Plugins** (or the plugin install screen) and install `bandcamp.caye.zip`.
2. Open **Settings → Connections** and add **Bandcamp**. It has no fields to fill in. Save it.
3. Search Bandcamp in Catalogs, or use **Bandcamp downloads** in the download flow. Optional: open the plugin test to check that this Caye server can reach Bandcamp search.

## How it works

- **Search:** calls Bandcamp's public autocomplete endpoint (`POST https://bandcamp.com/api/bcsearch_public_api/1/autocomplete_elastic`) for albums (`a`) and tracks (`t`). If that endpoint fails or is blocked by a bot check, it tries the public fuzzy autocomplete endpoint (`GET https://bandcamp.com/api/fuzzysearch/1/app_autocomplete`). If Bandcamp sends a bot challenge instead of results, Caye reports a **challenge** error and asks you to try again later.
- **Pages:** album and track details come from the public Bandcamp page. The plugin reads the page's JSON-LD (`MusicAlbum`, `MusicRecording`) and the `data-tralbum` JSON block. The `data-tralbum` block carries per-track stream links (`mp3-128`), durations, track numbers, and artist credits. The plugin also reads HTML metadata and tag links as fallbacks.
- **Stream links:** Bandcamp stream links are signed and expire after about one hour. Playback and downloads always fetch the page again for a fresh link. If a link stops working during a download, the plugin fetches the page again, then tries Bandcamp's stream refresh endpoint (`https://bandcamp.com/api/stream/1/refresh`). It retries under the same fetch key, so Caye resumes from the saved bytes.
- **Track references:** catalog and source references use the full normalized Bandcamp page URL. Album tracks use their own `/track/...` page URL. When the page does not give a track page URL, the ref is `<album URL>#t<number>`.
- **Storage:** track and album details are cached in Caye's cache for 6 hours. Download jobs are saved in records (`bcdl:job:<submissionId>`), so a download resumes across status calls and survives a restart. Download option links are cached for 1 hour.

## Notes and limits

- **Public endpoints only:** Bandcamp has no public user API or OAuth. Bandcamp can change its page markup, JSON fields, or endpoints at any time. Search and pages may also require a browser challenge for some networks or servers; when that happens, the plugin reports a **challenge** error.
- **Download quality:** downloads copy Bandcamp's public 128 kbps MP3 stream link. They do not buy the track, sign in, or unlock higher-quality audio. The file has no added tags or embedded cover.
- **Streamable tracks only:** tracks that need a purchase, are unreleased, or are marked `streaming: 0` cannot be played or downloaded through the public stream. They stay visible in catalog search with a clear reason on the download option.
- **Licensing and terms:** Bandcamp pages, streams, and downloads are for personal use under Bandcamp's terms and the rights of each artist and label. Respect the artist's wishes and local law. This plugin does not bypass purchases or access controls.
- **Retries:** a refused or interrupted download link gets a fresh link and up to 3 retries. A `stopped` fetch (for example after a server restart) starts again with the same key. Other problems (`exists`, `disk_full`, `permission_denied`, `write_failed`, `size_changed`, `size_unknown`) fail the job with a clear message.
- **Rate limits:** when Bandcamp returns 429 (or 503), API calls report **rate-limited** with the server's wait time (`Retry-After`), limited to 1 to 600 seconds. Caye also backs off from the host.

## Permissions

- `http:*`: Bandcamp search and refresh endpoints (`bandcamp.com`), artist and album subdomains (`*.bandcamp.com` and custom artist domains), and Bandcamp's image and audio CDN hosts, which use many host names.
- `cache`: short caches for track details, album details, and download option links.
- `records`: download job state.
- `library.read`: reads a library item's title and artist when you start a download from your library.
- `files.server` and `files.server.write`: Caye's background fetch saves the audio file in the download folder.

## Files

- `manifest.json`: plugin manifest, permissions, and providers.
- `backend.js`: providers `catalog`, `stream`, and `downloads`.
- `assets/icon.svg`: plugin icon.
- `bandcamp.caye.zip`: installable package (unsigned).
- `README.md`, `LICENSE`, `package.json`: notes, license, and package scripts.

## Commands

- `caye package test --dir .`: check the plugin locally (needs the Caye CLI).
- `caye package dev --server <url> --link <id> --token <token>`: push live builds to a running Caye server.
- `caye package pack --out bandcamp.caye.zip`: rebuild the installable file with the Caye CLI.
