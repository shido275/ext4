# YT Music

A Caye plugin that streams songs and music videos from YouTube Music. It has the YouTube Music style icon and an optional Google sign-in.

## What it does

- **Catalogs:** adds YT Music rows to the Catalogs page:
  - **New releases** (albums, singles, and EPs)
  - **Trending songs**, **Hip-hop**, **Rock classics**, **Chill songs** (songs)
  - **Top artists** (artists)
  - **Music videos**, **Live performances** (music videos)
- **Albums and tracks:** YouTube Music albums, artists, and songs use Caye's Music library kinds. Search returns albums, artists, songs, and music videos. Open an album to see its page: cover, artist, release type, year, runtime, and the numbered track list under Disc 1. The album links to its artist page, the same way the Music plugin does. Add the album to your library or play its tracks.
- **Artist discography:** YT Music artist pages show a **Discography** section under the artist name. It lists the artist's **Albums** and **Singles & EPs** from YouTube Music. Click a card to open that album or single on YouTube Music. If the artist has more releases than the row shows, click **Show all** to load the full list. The section appears on YT Music artist pages only.
- **Discover only:** YT Music catalogs show in Discover. The YT Music catalog is not in the Search lists, the command palette, or title pickers. Lookups still use it to match titles.
- **Search and track info:** searches YouTube Music for lookups. Songs show title, artist, duration, and cover. Artists open an artist page with a description, the channel's square picture, and its wide banner. Videos show title, artist, views, and duration.
- **Audio and video streaming:**
  - Songs play in the audio player from a direct audio stream. YouTube Music serves songs from auto-generated Topic channels ("Artist - Topic"); the plugin drops that suffix from artist names.
  - Music videos play in the video player with picture and sound, from the channels that post them on YouTube Music. The plugin hands Caye an HLS master playlist from YouTube, including its audio tracks.
- **Sign in (optional):** uses a sign-in page prompt driven by Caye. Click **Sign in**, open the Google sign-in page, enter the code Caye shows, and approve. Caye saves the result and shows the account as signed in.

The plugin holds no Google OAuth client ID or client secret. Sign-in uses your own Google Cloud OAuth client. It never uses a shared client from another project.

The plugin talks to YouTube's own public InnerTube endpoints. It needs no API key from you.

## Set up Google sign-in (one time)

Sign-in uses an OAuth client from your own Google Cloud project. Sign-in is optional. Songs and videos play without it.

1. Open the [Google Cloud Console](https://console.cloud.google.com/apis/credentials) and pick or create a project.
2. In **APIs & Services → Library**, enable **YouTube Data API v3**.
3. Open **Google Auth Platform → Audience** (or **OAuth consent screen**) and set up an External app if Google asks. Add your own Google account under **Test users**.
4. Open **Credentials → Create credentials → OAuth client ID**.
5. Set **Application type** to **TVs and Limited Input devices**. Give it a name and click **Create**.
6. Copy the **Client ID** and **Client secret**.

## Sign in

1. Open **Settings → Connections** and add **YT Music**. Remove older YT Music connections first if you have two.
2. Paste the **Google client ID** and **Google client secret** into the connection settings and click **Save**.
3. Click **Sign in** on the account row. Caye starts the sign-in and shows a code and an **Open sign-in page** button.
4. Click **Open sign-in page**, enter the code on the Google page, pick your Google account, and allow access.
5. Wait a moment. Caye updates the dialog and marks the account as signed in.

After sign-in, Caye stores a token record in the connection secret. The plugin refreshes the token with your Google client ID and secret when it gets old. Click **Sign out** to remove the saved sign-in.

Notes:

- The OAuth consent screen must include the `https://www.googleapis.com/auth/youtube` scope. Google adds it on the consent page for this plugin.
- If your Google Cloud project is in **Testing** status, Google expires refresh tokens after 7 days. Sign in again when that happens.
- If Google asks for a redirect URL, this sign-in does not use one. Use the **TVs and Limited Input devices** client type.

## How to play a song or video

1. Open **Discover** and pick a YT Music row.
2. For an album, open its page and press **Play**, or click the small arrow next to **Add to library** and select **Play**. Caye adds the album and its tracks and plays the first track in the audio player.
3. For a song, open its page or click the small arrow next to **Add to library** and select **Play**. Caye adds the song and starts the audio player.
4. For a music video, click the small arrow next to **Add to library** and select **Play**. Caye adds the video and starts the video player.
5. The player uses the **YT Music stream** source. To play a library title from YT Music, open the source menu in the player and pick **YT Music stream**.

## Permissions

- `http:*`: YouTube Music endpoints, Google sign-in endpoints, and the audio and video servers they redirect to use many host names.
- `secrets.read`: reads the saved sign-in from the connection secret.
- `cache`: keeps an artist's discography for a few hours, so artist pages open fast.
- `catalog.read`: reads a library item's YT Music link, so the Discography section shows on YT Music artists only.

## Note on sign-in

The sign-in token is sent as an auth header on YouTube Music search and browse requests. If YouTube Music rejects the token, the plugin retries as a guest, so search keeps working. Playback uses public streams, so it works with or without sign-in. Public tracks search and play without sign-in. Private or account-only tracks may fail with a sign-in message.

## Music kinds

The catalog serves Caye's built-in Music kinds (`caye.music:album`, `caye.music:artist`, `caye.music:track`) plus `caye:video` for music videos. Because of this, YT Music albums and tracks use the same pages, filters, and players as the Music plugin, and they can merge with other music metadata in your library.

## Commands

- `caye package test --dir .`: check the plugin locally.
- `caye package dev --server <url> --link <id> --token <token>`: push live builds to a running Caye server.
- `caye package pack --out yt-music.caye.zip`: build the installable file.
