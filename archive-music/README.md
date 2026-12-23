# Archive Music

A Caye plugin that uses Internet Archive (archive.org) as a free music source. It needs no login or API key.

## What it does

- **Catalog scraper:** searches archive.org for music and returns song and album info: title, artist, year, genre, description, cover image and a track list.
- **Music downloader:** searches archive.org for audio files and offers direct download links. Caye's built-in **Direct downloads** plugin saves those links to your library folders.

## Permissions

- `http:https://archive.org`: the plugin reads archive.org's public search and metadata API.

## Commands

- `caye package test --dir .`: check the plugin locally.
- `caye package dev --server <url> --link <id> --token <token>`: push live builds to a running Caye server.
- `caye package pack --out archive-music.caye.zip`: build the installable file.
