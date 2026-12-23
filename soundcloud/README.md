# SoundCloud

A Caye plugin for SoundCloud. It searches SoundCloud tracks, plays them in Caye without downloading, shows your liked songs on Home after you sign in, and downloads tracks as MP3 files into Caye's download folder.

## What it does

- **Search and track info:** adds a SoundCloud catalog of `caye.music:track` items. Search by text. A track shows its title, artist, runtime, cover, description, and a **Listen on SoundCloud** link. Tracks marked blocked are hidden.
- **Listen without downloading:** a stream provider asks SoundCloud for the track's stream link and hands Caye a handle for it. Caye plays it in the player. The plugin picks AAC 160 kbps HLS first, MP3 128 kbps HLS next, and the preview MP3 for preview-only tracks. Public tracks play with only your Client ID and Client Secret. No sign-in is needed.
- **Liked songs on Home:** after you sign in with SoundCloud, a **SoundCloud liked songs** shelf shows up to 50 of your liked tracks. Add the shelf once in Home shelf settings. When nobody is signed in, the shelf stays empty.
- **Download:** adds **SoundCloud downloads** to Caye's download flow. Search in the download screen, or pick a track from your library. The plugin reads SoundCloud's MP3 128 kbps HLS stream, appends the segments into a `.part` file in the download folder, then renames it to `<Artist> - <Title>.mp3`. Caye scans the file into the library. Blocked tracks and preview-only tracks are marked **not eligible**. Controls: cancel (keep, partial, or delete files), delete files, and remove.
- **Sign in (optional):** uses Caye's connection sign-in flow (OAuth 2.1 Authorization Code flow with PKCE).

## Requirements

SoundCloud requires every API user to register their own app. App registration needs a SoundCloud **Artist Pro** account.

1. Open [soundcloud.com/you/apps](https://soundcloud.com/you/apps) and create an app.
2. Set the app's **Redirect URI** to your Caye server's `/connection-auth` address, for example `http://localhost:3000/connection-auth`.
   - SoundCloud stores one Redirect URI per app. It must match Caye's address exactly: scheme, host, port, and path. Do not add or drop a trailing slash.
   - If Caye runs on another address (for example another port or a domain), use that address in the SoundCloud app settings.
3. Copy the **Client ID** and **Client Secret**.

The plugin holds no shared Client ID or Client Secret. Each user uses their own app.

## Set up SoundCloud

1. Open **Settings → Connections** and add **SoundCloud**.
2. Paste the **SoundCloud Client ID** and **SoundCloud Client Secret** into the connection settings and click **Save**.
3. Click **Sign in**. Caye opens SoundCloud's authorize page. Approve the request for your account.
4. SoundCloud sends your browser back to `<Caye address>/connection-auth`. Caye finishes the sign-in and marks the account as signed in.
   - If the callback cannot reach Caye (for example, the Redirect URI in your SoundCloud app does not match), open the failed page's address, copy the `code` value, and paste it into the sign-in box when Caye asks for a code.
5. Optional: open **Home**, open the shelf settings (Edit shelves), and add **SoundCloud liked songs**.

Without sign-in, search, playback, and downloads of public tracks still work. The plugin gets an app token from your Client ID and Client Secret.

## How tokens are kept

- Access tokens last about one hour. Refresh tokens are single-use.
- Sign-in returns a token record with the access token, refresh token, client ID, client secret, and expiry. Caye stores it in the connection's `account` secret field.
- When a token gets old, the plugin refreshes it and saves the new pair in a connection record (`sc:user:v1`). Each new token pair replaces the old one, so the next call uses the newest refresh token. If SoundCloud rejects a user token with 401, the plugin refreshes it and tries the call once more.
- App-only tokens (no sign-in) are saved in a record (`sc:app:v1`) and renewed with their refresh token. This stays inside SoundCloud's token limits: 50 tokens per 12 hours per app and 30 tokens per hour per IP address.
- Download jobs are saved in records (`scdl:job:<submissionId>`), so a download resumes across status calls and survives a restart.

## Notes and limits

- **Rate limits:** SoundCloud allows 15,000 play-stream requests per 24 hours per Client ID, plus the token limits above. When SoundCloud returns 429, the plugin reports **rate-limited** with the wait time, and Caye also backs off from the host.
- **Track access:** each SoundCloud track is `playable`, `preview`, or `blocked`. Blocked tracks are hidden from search and cannot play or download. Preview tracks play only the short preview MP3 and cannot be downloaded.
- **Download format:** downloads copy SoundCloud's MP3 128 kbps HLS stream. The `.mp3` has no ID3 tags and no embedded cover. The file name is `Artist - Title.mp3`.
- **Download speed:** each status call saves up to 8 HLS segments (about 80 seconds of audio) while enough time is left in the call. The download continues on the next status call.
- **Stream links:** SoundCloud stream links expire. A download asks for a fresh link when it starts, and retries once with a fresh link if the playlist answers 401 or 403.
- **Caches:** track details are cached for 6 hours. The liked songs list is fresh for 2 minutes and cached for 5 minutes, so the Home shelf and track pages stay fast and inside the like-list rate limit.

## Permissions

- `http:*`: SoundCloud API (`api.soundcloud.com`), sign-in (`secure.soundcloud.com`), and SoundCloud's streaming CDN hosts, which use many host names.
- `secrets.read`: reads the saved sign-in from the connection's secret field.
- `cache`: short caches for track details and the liked songs list.
- `records`: token records and download job state.
- `library.read`: reads a library item's title and artist when you start a download from your library.
- `files.server` and `files.server.write`: write the `.part` file and the finished `.mp3` in the download folder.

## Files

- `manifest.json`: plugin manifest, permissions, connection fields, providers, the Home shelf action and surface.
- `backend.js`: providers `catalog`, `stream`, `actions`, and `downloads`, plus the sign-in flow and the MP3 HLS downloader.
- `assets/icon.svg`: plugin icon.
- `assets/liked-songs.json`: declarative Home shelf block that calls the `liked-songs` action.
- `soundcloud.caye.zip`: installable package (unsigned).

## Commands

- `caye package test --dir .`: check the plugin locally (needs the Caye CLI).
- `caye package dev --server <url> --link <id> --token <token>`: push live builds to a running Caye server.
- `caye package pack --out soundcloud.caye.zip`: rebuild the installable file with the Caye CLI.
