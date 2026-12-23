# Audiomack

A Caye plugin for Audiomack. It searches Audiomack songs, plays them in Caye without downloading, shows your liked songs on Home after you sign in, and downloads songs as M4A or MP3 files into Caye's download folder.

## What it does

- **Search and song info:** adds an Audiomack catalog of `caye.music:track` items. Search by text. A song shows its title, artist, runtime, cover, description, album, and a **Listen on Audiomack** link. Songs that need Audiomack Plus stay visible with a Plus-only mark.
- **Listen without downloading:** a stream provider asks Audiomack for the song's signed stream link and hands Caye a handle for it. Caye plays it in the player. Public songs play with only your Consumer Key and Consumer Secret. No sign-in is needed. If a signed-in user token works, the plugin uses it first, then the app credentials.
- **Liked songs on Home:** after you sign in with Audiomack, an **Audiomack liked songs** shelf shows up to 50 of your liked (favorited) songs. Add the shelf once in Home shelf settings. When nobody is signed in, or the sign-in expired, the shelf stays empty.
- **Download:** adds **Audiomack downloads** to Caye's download flow. Search in the download screen, or pick a song from your library. The plugin asks Audiomack for a fresh signed stream link and gives it to Caye's background file fetch. Caye saves the file in the download folder as `<Artist> - <Title>.m4a` (or `.mp3` when the link is MP3). Songs that need Audiomack Plus are marked **not eligible**. Controls: cancel (keep, partial, or delete files), delete files, and remove.
- **Sign in (optional):** uses Caye's connection sign-in flow (OAuth 1.0a, HMAC-SHA1).

## Requirements

Audiomack gives API access per app. The API has no self-serve signup page. Read the [Audiomack API docs](https://audiomack.com/data-api/docs) and ask Audiomack for API access, or use the Consumer Key and Secret from your approved Audiomack app. See [creators.audiomack.com/contact-us](https://creators.audiomack.com/contact-us) for contact details.

1. Get an Audiomack **Consumer Key** and **Consumer Secret**.
2. Set your app's callback (redirect) URL to your Caye server's `/connection-auth` address, for example `http://localhost:3000/connection-auth`.
   - It must match Caye's address exactly: scheme, host, port, and path. Do not add or drop a trailing slash.
   - If Caye runs on another address (for example another port or a domain), use that address in your Audiomack app settings.

The plugin holds no shared Consumer Key or Consumer Secret. Each user uses their own app.

## Set up Audiomack

1. Open **Settings → Connections** and add **Audiomack**.
2. Paste the **Audiomack Consumer Key** and **Audiomack Consumer Secret** into the connection settings and click **Save**.
3. Search, play, and download public songs now. Sign-in is optional.
4. Optional, for liked songs: click **Sign in**. Caye opens Audiomack's authorize page. Approve the request for your account.
5. Audiomack sends your browser back to `<Caye address>/connection-auth`. Caye finishes the sign-in and marks the account as signed in.
   - If the callback cannot reach Caye (for example, the callback URL in your Audiomack app does not match), open the failed page's address, copy the `oauth_verifier` value, and paste it into the sign-in box when Caye asks for a code. A pasted code also works.
6. Optional: open **Home**, open the shelf settings (Edit shelves), and add **Audiomack liked songs**.

You can also save an access token by hand. Save the Consumer Key and Secret, then set the `account` secret field to `accessToken:tokenSecret` (two values separated by a colon). Liked songs then look up your profile through `/user`.

## How tokens are kept

- Sign-in uses three-legged OAuth 1.0a. Every API request is signed with HMAC-SHA1. The OAuth parameters travel in the query string.
- Access tokens last one year. Audiomack has no refresh token for this flow. When a sign-in expires, the shelf stays empty and user calls report **needs-auth**. Open the connection settings and click **Sign in** again.
- Sign-in returns a record with the access token, token secret, Consumer Key, Consumer Secret, expiry, and profile fields (user ID, name, URL slug). Caye stores it in the connection's `account` secret field. The Consumer Key and Secret are copied into the record so sign-in keeps working if the connection fields change later.
- Download jobs are saved in records (`amdl:job:<submissionId>`), so a download resumes across status calls and survives a restart. A link that Audiomack refuses or breaks is refreshed and retried up to 3 times under the same fetch key, so Caye resumes from the saved bytes.
- The plugin keeps no shared app credentials.

## Notes and limits

- **Audiomack API access:** `POST /music/{id}/play?hq=true` and `GET /music/play/{id}?environment=desktop-web&hq=true` return a signed stream link that lasts about 4 hours. Audiomack can change these endpoints or limit access for an app at any time.
- **Plus and premium songs:** songs marked `audiomod: "plus-only"` or `premium_user_only: "yes"` stay visible in search and liked songs, but they cannot be played or downloaded. Audiomack answers with `false` or **Not authorized** for these songs.
- **Download format:** downloads copy the signed stream link (usually an `.m4a` AAC file; `.mp3` when Audiomack returns an MP3 link). The file has no added tags or embedded cover. The file name is `Artist - Title.ext`. A name that already exists gets ` (2)`, ` (3)`, and so on. Files that Caye's fetch writes as `.part` are renamed when the download finishes.
- **Download retries:** `link_refused` and `unreachable` get a fresh signed link and up to 3 retries. A `stopped` fetch (for example after a server restart) is started again with the same key. Other problems (`exists`, `disk_full`, `permission_denied`, `write_failed`, `size_changed`, `size_unknown`) fail the job with a clear message.
- **Caches:** song details are cached for 6 hours, profiles for 6 hours. The liked songs list is fresh for 2 minutes and cached for 5 minutes, so the Home shelf and song pages stay fast.
- **Rate limits:** when Audiomack returns 429, API calls report **rate-limited** with the server's wait time (`Retry-After`, 1 to 600 seconds), and Caye also backs off from the host.

## Permissions

- `http:*`: Audiomack API (`api.audiomack.com`), sign-in (`audiomack.com`), and Audiomack's audio CDN hosts, which use many host names.
- `secrets.read`: reads the saved sign-in from the connection's secret field.
- `cache`: short caches for song details, profiles, and the liked songs list.
- `records`: download job state.
- `library.read`: reads a library item's title and artist when you start a download from your library.
- `files.server` and `files.server.write`: Caye's background fetch saves the audio file in the download folder.

## Files

- `manifest.json`: plugin manifest, permissions, connection fields, providers, the Home shelf action and surface.
- `backend.js`: providers `catalog`, `stream`, `actions`, and `downloads`, plus the OAuth 1.0a sign-in flow.
- `assets/icon.svg`: plugin icon.
- `assets/liked-songs.json`: declarative Home shelf block that calls the `liked-songs` action.
- `audiomack.caye.zip`: installable package (unsigned).

## Commands

- `caye package test --dir .`: check the plugin locally (needs the Caye CLI).
- `caye package dev --server <url> --link <id> --token <token>`: push live builds to a running Caye server.
- `caye package pack --out audiomack.caye.zip`: rebuild the installable file with the Caye CLI.
