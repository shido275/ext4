// FFMPEG Download: a Caye plugin that downloads music from YouTube Music, Deezer,
// SoundCloud and Audiomack and encodes and tags it with FFmpeg. MusicBrainz and
// Discogs supply the metadata.
//
// One acquisition provider does two jobs:
//   - Release search (acquisition.find / acquisition.resolve): finds tracks and
//     albums for a Caye music item or a text query. YouTube Music is the main
//     source and takes most of each result list; SoundCloud, Audiomack and Deezer
//     share the rest. Deezer appears only when a Deezer account cookie (arl) is
//     set. The options use the "external" kind with an "ffmpeg-download://" link.
//   - Download client (acquisition.submit / status / control / reconcile / test):
//     runs the download inside Caye. For each track it resolves a fresh audio
//     stream from the option's source, looks up metadata on MusicBrainz and (with
//     a token) Discogs, and runs the approved ffmpeg tool. FFmpeg writes the
//     encoded file into the tool's output handle and the plugin copies it into the
//     Caye download folder. The cover art is embedded and the tags are written.
//
// YouTube Music, SoundCloud and the wrapped direct audio links (SoundCloud
// progressive files, Audiomack signed links) give FFmpeg an HLS playlist handle.
// FFmpeg fetches the audio segments itself.
//
// Deezer tracks are full FLAC files only, never previews. The plugin signs in to
// Deezer with the user's arl cookie (a Deezer HiFi plan is needed for FLAC), asks
// media.deezer.com for the FULL FLAC stream, downloads the stream in byte ranges
// inside the status calls, decrypts the Blowfish stripes, keeps the decrypted
// chunks in Caye's cache, and stages the whole FLAC file as the input of the
// ffmpeg-flac-copy tool. No Deezer preview is ever downloaded.
//
// SoundCloud gives full tracks when the uploader allows it and 30-second previews
// otherwise; tracks protected by SoundCloud's DRM are skipped.
//
// Features taken from yt-dlp and YTDLnis:
//   - SponsorBlock: when the connection setting is not "off", the plugin removes
//     the segments that SponsorBlock marks on YouTube Music tracks (music_offtopic,
//     the wider yt-dlp default set, or all categories) by rebuilding the HLS media
//     playlist without the marked segments.
//   - Lyrics: looks the track up on LRCLIB (title, artist, album, length) and writes
//     the plain or synced (LRC) lyrics into the lyrics tag of MP3, FLAC and M4A.
//   - Pasted links: find() accepts a YouTube, YouTube Music, SoundCloud or Deezer
//     track or album link and returns that item first.
//   - File name templates: an optional yt-dlp style template with tokens such as
//     {artist}, {title}, {album}, {track}, {disc} and {year}.
//
// The tools must be approved by an administrator before FFmpeg can run.

var PLUGIN_ID = "com.example.ffmpegdownload";
var PROVIDER_ID = PLUGIN_ID + ":client";
var URI_PREFIX = "ffmpeg-download://";

var CHROME_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
var PRODUCER_UA = "com.google.ios.youtubeproducer/0.147.945 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)";
var MB_UA = "CayeFFmpegDownload/0.5.0 (https://github.com/shido275/ext4)";
var DISCOGS_UA = "CayeFFmpegDownload/0.5.0";

var YTM_CLIENT = {
  clientName: "WEB_REMIX",
  clientVersion: "1.20250310.01.00",
  hl: "en",
  gl: "US"
};

// The IOS_PRODUCER client returns an HLS master playlist with separate audio renditions.
var VIDEO_CLIENT = {
  clientName: "IOS_PRODUCER",
  clientVersion: "0.147.945",
  deviceMake: "Apple",
  deviceModel: "iPhone16,2",
  osName: "iPhone",
  osVersion: "18.3.2.22D82",
  hl: "en",
  gl: "US"
};

// YouTube Music search filters (InnerTube "params").
var SONG_FILTER = "EgWKAQIIAWoKEAkQBRAKEAMQBA%3D%3D";
var ALBUM_FILTER = "EgWKAQIYAWoKEAkQChAFEAMQBA%3D%3D";

// Audio formats. "rich" tags store MusicBrainz IDs in their own tags (MP3, FLAC).
// "apple" tags stay inside the M4A iTunes fields and carry the extra IDs in the comment.
var FORMATS = {
  mp3: { ext: "mp3", tool: "ffmpeg-mp3", label: "MP3 320 kbps", tags: "rich", bytesPerSecond: 40000 },
  m4a: { ext: "m4a", tool: "ffmpeg-m4a", label: "M4A AAC 256 kbps", tags: "apple", bytesPerSecond: 32000 },
  flac: { ext: "flac", tool: "ffmpeg-flac", label: "FLAC 16-bit", tags: "rich", bytesPerSecond: 100000 }
};

var COVER_TIMEOUT_MS = 25000;
var ENCODE_MIN_BUDGET_MS = 14000;
var MAX_ENCODES_PER_CALL = 2;
var MAX_TOOL_TRIES = 5;

// ---------- Small helpers ----------

function fail(code, message) {
  throw { code: code, message: message };
}

function clean(value, maxLength) {
  var text = String(value === undefined || value === null ? "" : value)
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (maxLength && text.length > maxLength) {
    text = text.slice(0, maxLength - 1).trimEnd() + "…";
  }
  return text;
}

function clampLimit(rawLimit, fallback) {
  var limit = Number(rawLimit) || fallback || 15;
  if (limit < 1) limit = 1;
  if (limit > 50) limit = 50;
  return limit;
}

function sleep(ms) {
  return new Promise(function (resolve) {
    setTimeout(resolve, ms);
  });
}

function formatOf(config) {
  var cfg = config || {};
  var key = String(cfg.format || "mp3").toLowerCase();
  if (!FORMATS[key]) key = "mp3";
  return {
    key: key,
    ext: FORMATS[key].ext,
    tool: FORMATS[key].tool,
    label: FORMATS[key].label,
    tags: FORMATS[key].tags,
    bytesPerSecond: FORMATS[key].bytesPerSecond
  };
}

function msLeft(context) {
  var deadline = context && context.deadline ? Date.parse(context.deadline) : NaN;
  if (!(deadline > 0)) return 30000;
  return deadline - Date.now();
}

function joinPath(destination, name) {
  var dir = String(destination || "").replace(/[\\\/]+$/, "");
  if (!dir) return name;
  var sep = dir.indexOf("\\") >= 0 ? "\\" : "/";
  return dir + sep + name;
}

// ---------- HTTP ----------

async function httpCall(options) {
  try {
    return await caye.http(options);
  } catch (error) {
    return { status: 0, body: "", headers: {}, error: error };
  }
}

// ---------- YouTube Music ----------

async function ytmPost(context, path, payload) {
  var response = await httpCall({
    url: "https://music.youtube.com/youtubei/v1/" + path + "?prettyPrint=false",
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": CHROME_UA,
      Origin: "https://music.youtube.com",
      Accept: "application/json"
    },
    body: JSON.stringify(payload),
    timeoutMs: 15000
  });
  if (response.status === 429) {
    fail("rate-limited", "YouTube Music asked us to slow down. Try again soon.");
  }
  if (response.status < 200 || response.status >= 300) {
    fail("unavailable", "YouTube Music returned status " + response.status + ".");
  }
  try {
    return JSON.parse(response.body || "{}");
  } catch (error) {
    fail("unavailable", "YouTube Music returned a reply Caye could not read.");
  }
}

async function ytmSearch(context, text, filter) {
  var payload = { context: { client: YTM_CLIENT }, query: text };
  if (filter) payload.params = filter;
  return await ytmPost(context, "search", payload);
}

async function ytmBrowse(context, browseId) {
  return await ytmPost(context, "browse", { context: { client: YTM_CLIENT }, browseId: browseId });
}

function collectByKey(node, key) {
  var out = [];
  function walk(value) {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (var i = 0; i < value.length; i++) walk(value[i]);
      return;
    }
    if (Object.prototype.hasOwnProperty.call(value, key)) {
      if (value[key]) out.push(value[key]);
      return;
    }
    for (var k in value) {
      if (Object.prototype.hasOwnProperty.call(value, k)) walk(value[k]);
    }
  }
  walk(node);
  return out;
}

function textOf(value) {
  if (!value) return "";
  if (typeof value === "string") return value;
  if (value.simpleText !== undefined) return String(value.simpleText || "");
  var runs = Array.isArray(value.runs) ? value.runs : [];
  var out = "";
  for (var i = 0; i < runs.length; i++) out += String((runs[i] && runs[i].text) || "");
  return out;
}

function piecesOf(value) {
  var raw = textOf(value).split(/[•·]/);
  var out = [];
  for (var i = 0; i < raw.length; i++) {
    var piece = clean(raw[i], 300);
    if (piece) out.push(piece);
  }
  return out;
}

function columnRuns(column) {
  if (!column) return [];
  var renderer = column.musicResponsiveListItemFlexColumnRenderer;
  return renderer && renderer.text && Array.isArray(renderer.text.runs) ? renderer.text.runs : [];
}

function columnText(column) {
  return textOf({ runs: columnRuns(column) });
}

function parseClock(value) {
  var text = clean(value, 20);
  var m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (!m) return 0;
  if (m[3] !== undefined) {
    return (parseInt(m[1], 10) || 0) * 3600 + (parseInt(m[2], 10) || 0) * 60 + (parseInt(m[3], 10) || 0);
  }
  return (parseInt(m[1], 10) || 0) * 60 + (parseInt(m[2], 10) || 0);
}

function firstThumbnailList(root) {
  var found = null;
  function walk(value) {
    if (found || !value || typeof value !== "object") return;
    if (Array.isArray(value.thumbnails) && value.thumbnails.length > 0) {
      found = value.thumbnails;
      return;
    }
    if (Array.isArray(value)) {
      for (var i = 0; i < value.length; i++) walk(value[i]);
      return;
    }
    for (var key in value) {
      if (Object.prototype.hasOwnProperty.call(value, key)) walk(value[key]);
    }
  }
  walk(root);
  return found || [];
}

function bestThumbnail(thumbnails) {
  if (!Array.isArray(thumbnails) || thumbnails.length === 0) return "";
  var best = "";
  for (var i = 0; i < thumbnails.length; i++) {
    var url = thumbnails[i] && thumbnails[i].url ? String(thumbnails[i].url) : "";
    if (url.indexOf("https://") === 0) best = url;
  }
  return best;
}

function artworkUrlFrom(root) {
  return bestThumbnail(firstThumbnailList(root));
}

function parseHumanSeconds(text) {
  var lower = String(text || "").toLowerCase();
  var total = 0;
  var re = /(\d+)\s*(hours?|hrs?|minutes?|mins?|seconds?|secs?)/g;
  var m;
  while ((m = re.exec(lower)) !== null) {
    var amount = parseInt(m[1], 10) || 0;
    var unit = m[2];
    if (unit.indexOf("h") === 0) total += amount * 3600;
    else if (unit.indexOf("m") === 0) total += amount * 60;
    else total += amount;
  }
  return total;
}

function validVideoId(value) {
  return /^[A-Za-z0-9_-]{6,20}$/.test(String(value || ""));
}

// Album IDs: MPRE... browse IDs and the OLAK5uy_... playlist IDs that YouTube
// Music uses in album share links.
function validAlbumId(value) {
  return /^(?:MPRE[A-Za-z0-9_-]{4,60}|OLAK5uy_[A-Za-z0-9_-]{4,60})$/.test(String(value || ""));
}

function isYtmAlbumBrowseId(value) {
  return /^MPRE[A-Za-z0-9_-]{4,60}$/.test(String(value || ""));
}

function ytmAlbumPageUrl(id) {
  var text = String(id || "");
  return /^OLAK5uy_/.test(text) ? "https://music.youtube.com/playlist?list=" + text : "https://music.youtube.com/browse/" + text;
}

function cleanArtistName(value) {
  return clean(value, 300).replace(/\s*-\s*Topic$/i, "").trim();
}

function videoIdOf(row) {
  if (!row) return "";
  if (row.playlistItemData && row.playlistItemData.videoId) return String(row.playlistItemData.videoId);
  var nav = row.navigationEndpoint;
  if (nav && nav.watchEndpoint && nav.watchEndpoint.videoId) return String(nav.watchEndpoint.videoId);
  var runs = columnRuns(row.flexColumns && row.flexColumns[0]);
  for (var i = 0; i < runs.length; i++) {
    var runNav = runs[i] && runs[i].navigationEndpoint;
    if (runNav && runNav.watchEndpoint && runNav.watchEndpoint.videoId) return String(runNav.watchEndpoint.videoId);
  }
  return "";
}

function browseIdOf(entity) {
  var nav = entity && entity.navigationEndpoint;
  if (nav && nav.browseEndpoint && nav.browseEndpoint.browseId) return String(nav.browseEndpoint.browseId);
  return "";
}

function firstRunBrowseId(column) {
  var runs = columnRuns(column);
  for (var i = 0; i < runs.length; i++) {
    var nav = runs[i] && runs[i].navigationEndpoint;
    if (nav && nav.browseEndpoint && nav.browseEndpoint.browseId) return String(nav.browseEndpoint.browseId);
  }
  return "";
}

function fixedDurationText(row) {
  var fixed = row && row.fixedColumns && row.fixedColumns[0] && row.fixedColumns[0].musicResponsiveListItemFixedColumnRenderer;
  if (fixed && fixed.text) return clean(textOf(fixed.text), 20);
  return "";
}

function durationSecondsOfRow(row) {
  var fixed = parseClock(fixedDurationText(row));
  if (fixed > 0) return fixed;
  var pieces = piecesOf({ runs: columnRuns(row && row.flexColumns && row.flexColumns[1]) });
  for (var i = pieces.length - 1; i >= 0; i--) {
    var seconds = parseClock(pieces[i]);
    if (seconds > 0) return seconds;
  }
  return 0;
}

function isCountPiece(text) {
  return /^[\d.,]+[\s]?[KMB]?\s+(views?|plays?|likes?|subscribers?|monthly audience)$/i.test(String(text || ""));
}

function isTypeWord(text) {
  return /^(song|single|album|ep|video|music video|live|compilation|podcast)$/i.test(String(text || ""));
}

function isYear(text) {
  return /^(19|20)\d{2}$/.test(String(text || ""));
}

// Reads song search rows into plain records.
async function searchSongs(context, text, limit) {
  var data = await ytmSearch(context, text, SONG_FILTER);
  var rows = collectByKey(data, "musicResponsiveListItemRenderer");
  var out = [];
  var seen = {};
  for (var i = 0; i < rows.length && out.length < limit; i++) {
    var row = rows[i];
    var title = clean(columnText(row.flexColumns && row.flexColumns[0]), 300);
    var videoId = videoIdOf(row);
    if (!title || !validVideoId(videoId) || seen[videoId]) continue;
    var pieces = piecesOf({ runs: columnRuns(row.flexColumns && row.flexColumns[1]) });
    var rest = [];
    for (var p = 0; p < pieces.length; p++) {
      var piece = pieces[p];
      if (parseClock(piece) > 0 || isCountPiece(piece)) continue;
      if (rest.length === 0 && isTypeWord(piece)) continue;
      rest.push(piece);
    }
    var artist = rest.length > 0 ? rest[0] : "";
    var album = rest.length > 1 && !isYear(rest[1]) ? rest[1] : "";
    var year = 0;
    for (var y = 0; y < rest.length; y++) {
      if (isYear(rest[y])) year = parseInt(rest[y], 10) || 0;
    }
    seen[videoId] = true;
    out.push({
      videoId: videoId,
      title: title,
      artist: cleanArtistName(artist),
      album: album,
      year: year,
      duration: durationSecondsOfRow(row),
      thumbnail: artworkUrlFrom(row.thumbnail)
    });
  }
  return out;
}

// Reads album search rows into plain records.
async function searchAlbums(context, text, limit) {
  var data = await ytmSearch(context, text, ALBUM_FILTER);
  var rows = collectByKey(data, "musicResponsiveListItemRenderer");
  var out = [];
  var seen = {};
  for (var i = 0; i < rows.length && out.length < limit; i++) {
    var row = rows[i];
    var title = clean(columnText(row.flexColumns && row.flexColumns[0]), 300);
    var browseId = browseIdOf(row) || firstRunBrowseId(row.flexColumns && row.flexColumns[0]);
    if (!title || !validAlbumId(browseId) || seen[browseId]) continue;
    var pieces = piecesOf({ runs: columnRuns(row.flexColumns && row.flexColumns[1]) });
    var releaseType = "";
    var year = 0;
    var artists = [];
    for (var p = 0; p < pieces.length; p++) {
      var piece = pieces[p];
      if (!releaseType && /^(album|single|ep|compilation|live)$/i.test(piece)) {
        releaseType = piece;
        continue;
      }
      if (!year && isYear(piece)) {
        year = parseInt(piece, 10) || 0;
        continue;
      }
      artists.push(piece);
    }
    seen[browseId] = true;
    out.push({
      browseId: browseId,
      title: title,
      artist: cleanArtistName(artists.join(", ")),
      releaseType: releaseType,
      year: year,
      thumbnail: artworkUrlFrom(row.thumbnail)
    });
  }
  return out;
}

// Reads the clean song title, artist, runtime and artwork that YouTube Music shows for one song.
async function songInfo(context, videoId) {
  try {
    var data = await ytmPost(context, "next", { context: { client: YTM_CLIENT }, videoId: videoId });
    var panels = collectByKey(data, "playlistPanelVideoRenderer");
    var panel = null;
    for (var i = 0; i < panels.length; i++) {
      if (panels[i] && panels[i].selected) { panel = panels[i]; break; }
    }
    if (!panel) panel = panels[0] || null;
    if (!panel) return null;
    var title = clean(textOf(panel.title), 300);
    if (!title) return null;
    return {
      title: title,
      artist: cleanArtistName(textOf(panel.shortBylineText)),
      runtime: parseClock(textOf(panel.lengthText)),
      artwork: artworkUrlFrom(panel.thumbnail)
    };
  } catch (error) {
    return null;
  }
}

// Finds the MPREb album ID named in a playlist browse reply (canonical URL, header
// link or any album browse ID in the page).
function ytmAlbumIdInPage(page) {
  var data = page || {};
  var canon = data.microformat && data.microformat.microformatDataRenderer ? String(data.microformat.microformatDataRenderer.urlCanonical || "") : "";
  var found = /\/browse\/(MPRE[A-Za-z0-9_-]{4,60})/.exec(canon);
  if (found && isYtmAlbumBrowseId(found[1])) return found[1];
  var headers = collectByKey(data, "musicResponsiveHeaderRenderer");
  if (headers.length === 0) headers = collectByKey(data, "musicDetailHeaderRenderer");
  var groups = [headers, data];
  for (var g = 0; g < groups.length; g++) {
    var ids = collectByKey(groups[g], "browseId");
    for (var i = 0; i < ids.length; i++) {
      if (isYtmAlbumBrowseId(ids[i])) return String(ids[i]);
    }
  }
  return "";
}

// Parses one album browse reply: title, artist, release type, year, artwork and the ordered track list.
function albumFromPage(data) {
  var headers = collectByKey(data, "musicResponsiveHeaderRenderer");
  if (headers.length === 0) headers = collectByKey(data, "musicDetailHeaderRenderer");
  var header = headers[0];
  if (!header) fail("not-found", "YouTube Music does not know this album.");
  var name = clean(textOf(header.title), 300);
  if (!name) fail("not-found", "YouTube Music does not know this album.");
  var artist = cleanArtistName(textOf(header.straplineTextOne));
  var pieces = piecesOf(header.subtitle);
  var releaseType = "";
  var year = 0;
  for (var i = 0; i < pieces.length; i++) {
    if (!releaseType && /^(album|single|ep|compilation|live)$/i.test(pieces[i])) {
      releaseType = pieces[i];
      continue;
    }
    if (!year && isYear(pieces[i])) year = parseInt(pieces[i], 10) || 0;
  }
  var artwork = artworkUrlFrom(header.thumbnail);
  var rows = collectByKey(data, "musicResponsiveListItemRenderer");
  var tracks = [];
  for (var r = 0; r < rows.length; r++) {
    var row = rows[r];
    var rowTitle = clean(columnText(row.flexColumns && row.flexColumns[0]), 300);
    var videoId = videoIdOf(row);
    if (!rowTitle || !validVideoId(videoId)) continue;
    var rowPieces = piecesOf({ runs: columnRuns(row.flexColumns && row.flexColumns[1]) });
    var rowArtists = [];
    for (var p = 0; p < rowPieces.length; p++) {
      if (parseClock(rowPieces[p]) > 0 || isCountPiece(rowPieces[p])) continue;
      if (rowArtists.length === 0 && isTypeWord(rowPieces[p])) continue;
      rowArtists.push(rowPieces[p]);
    }
    tracks.push({
      videoId: videoId,
      title: rowTitle,
      artist: cleanArtistName(rowArtists.join(", ")) || artist,
      duration: durationSecondsOfRow(row),
      thumbnail: artworkUrlFrom(row.thumbnail) || artwork
    });
  }
  return {
    title: name,
    artist: artist,
    releaseType: releaseType,
    year: year,
    artwork: artwork,
    tracks: tracks
  };
}

async function browseAlbum(context, browseId) {
  var id = String(browseId || "");
  // An OLAK5uy_ playlist ID is the link YouTube Music shares for an album. Its
  // playlist page names the album, so read that page first and then the album.
  if (/^OLAK5uy_/i.test(id)) {
    var page = await ytmBrowse(context, "VL" + id);
    var albumId = ytmAlbumIdInPage(page);
    if (albumId) return albumFromPage(await ytmBrowse(context, albumId));
    return albumFromPage(page);
  }
  return albumFromPage(await ytmBrowse(context, id));
}

// ---------- SponsorBlock (skip marked parts of YouTube Music audio) ----------

var SB_API_URL = "https://sponsor.ajay.app/api/skipSegments/";

// SponsorBlock categories per connection setting. "default" is yt-dlp's
// --sponsorblock-remove default (every removable category except filler);
// "all" adds filler. music_offtopic marks the non-music parts of a video.
var SB_BASE_CATEGORIES = ["sponsor", "selfpromo", "interaction", "intro", "outro", "preview", "hook", "music_offtopic"];
var SB_CATEGORIES = {
  music_offtopic: ["music_offtopic"],
  "default": SB_BASE_CATEGORIES.slice(),
  all: SB_BASE_CATEGORIES.concat(["filler"])
};

function sponsorBlockMode(config) {
  var key = String((config && config.sponsorBlock) || "off").toLowerCase();
  return SB_CATEGORIES[key] ? key : "off";
}

// Reads the SponsorBlock skip segments of one YouTube video. Returns merged
// [start, end] pairs in seconds, or [] when there are none (or the API fails).
async function sponsorBlockSegments(videoId, mode) {
  var categories = SB_CATEGORIES[mode];
  if (!categories || !validVideoId(videoId)) return [];
  var hash = "";
  try {
    hash = String(caye.crypto.digest("sha256", caye.encoding.utf8.encode(String(videoId)), { output: "hex" })).toLowerCase();
  } catch (error) {
    return [];
  }
  if (!/^[0-9a-f]{16,}$/.test(hash)) return [];
  var url = SB_API_URL + hash.slice(0, 4) + "?service=YouTube" +
    "&categories=" + encodeURIComponent(JSON.stringify(categories)) +
    "&actionTypes=" + encodeURIComponent(JSON.stringify(["skip"]));
  var response = await httpCall({ url: url, headers: { "User-Agent": MB_UA, Accept: "application/json" }, timeoutMs: 5000 });
  if (response.status < 200 || response.status >= 300) return [];
  var list = null;
  try {
    list = JSON.parse(response.body || "[]");
  } catch (error) {
    return [];
  }
  if (!Array.isArray(list)) return [];
  var found = [];
  for (var i = 0; i < list.length; i++) {
    var entry = list[i];
    if (!entry || String(entry.videoID || "") !== String(videoId)) continue;
    var segments = Array.isArray(entry.segments) ? entry.segments : [];
    for (var s = 0; s < segments.length; s++) {
      var segment = segments[s] || {};
      var pair = segment.segment;
      if (!Array.isArray(pair) || pair.length < 2) continue;
      var start = Number(pair[0]);
      var end = Number(pair[1]);
      if (!(start >= 0) || !(end > start)) continue;
      if (String(segment.actionType || "skip").toLowerCase() !== "skip") continue;
      if (categories.indexOf(String(segment.category || "").toLowerCase()) < 0) continue;
      found.push([start, end]);
    }
    break;
  }
  found.sort(function (a, b) { return a[0] - b[0]; });
  var merged = [];
  for (var f = 0; f < found.length; f++) {
    var last = merged.length > 0 ? merged[merged.length - 1] : null;
    if (last && found[f][0] <= last[1] + 0.05) {
      if (found[f][1] > last[1]) last[1] = found[f][1];
    } else {
      merged.push(found[f]);
    }
  }
  return merged;
}

// Turns a segment URI from a media playlist into an absolute URL, so a staged copy
// of the playlist still finds its segments.
function hlsAbsoluteUri(uri, playlistUrl) {
  var text = String(uri || "").trim();
  if (!text) return "";
  if (/^[a-z][a-z0-9+.-]*:/i.test(text)) return text;
  var base = /^(https?:\/\/[^\/?#]+)([^?#]*)/i.exec(String(playlistUrl || ""));
  if (!base) return text;
  if (text.indexOf("//") === 0) return base[1].replace(/:\/\/.*$/, ":") + text;
  if (text.charAt(0) === "/") return base[1] + text;
  if (text.charAt(0) === "?" || text.charAt(0) === "#") return base[1] + (base[2] || "/") + text;
  var dir = base[2].replace(/[^\/]*$/, "");
  if (!dir) dir = "/";
  return base[1] + dir + text;
}

// Makes every URI="..." inside a playlist tag absolute too (EXT-X-MAP, EXT-X-KEY).
function hlsResolveTagUris(tag, playlistUrl) {
  return String(tag || "").replace(/URI="([^"]+)"/g, function (all, uri) {
    return "URI=\"" + hlsAbsoluteUri(uri, playlistUrl) + "\"";
  });
}

// Rebuilds an HLS media playlist without the segments that overlap a removed
// [start, end] range. The cut follows the playlist segment boundaries (about
// five seconds on YouTube). Returns the new playlist text, or "" when no
// segment is removed (or when every segment would be removed).
function sliceHlsPlaylist(text, playlistUrl, ranges) {
  var lines = String(text || "").split(/\r?\n/);
  var head = [];
  var body = [];
  var extinf = "";
  var clock = 0;
  var removed = false;
  var cut = false;
  var kept = 0;
  var sawEnd = false;
  var stateTags = [];
  var emittedTags = "";
  var discontinuity = false;
  var extra = [];
  var byteRange = null;
  var rangeUri = "";
  var rangeEnd = 0;
  function overlaps(start, end) {
    for (var r = 0; r < ranges.length; r++) {
      if (end > ranges[r][0] + 0.0001 && start < ranges[r][1] - 0.0001) return true;
    }
    return false;
  }
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].trim();
    if (!line) continue;
    if (line.indexOf("#EXTINF:") === 0) {
      extinf = line;
      continue;
    }
    if (line.charAt(0) === "#") {
      if (line.indexOf("#EXTM3U") === 0) continue;
      if (line.indexOf("#EXT-X-ENDLIST") === 0) {
        sawEnd = true;
        continue;
      }
      if (kept === 0 && extinf === "" && !removed &&
          /^#EXT-X-(?:VERSION|TARGETDURATION|MEDIA-SEQUENCE|PLAYLIST-TYPE|INDEPENDENT-SEGMENTS|DISCONTINUITY-SEQUENCE|START)/.test(line)) {
        head.push(line);
        continue;
      }
      if (line.indexOf("#EXT-X-KEY") === 0 || line.indexOf("#EXT-X-MAP") === 0) {
        // KEY and MAP tags keep their source order and apply to the segments that follow.
        var isKey = line.indexOf("#EXT-X-KEY") === 0;
        var replaced = false;
        for (var t = 0; t < stateTags.length; t++) {
          if ((stateTags[t].indexOf("#EXT-X-KEY") === 0) === isKey) {
            stateTags[t] = line;
            replaced = true;
            break;
          }
        }
        if (!replaced) stateTags.push(line);
        continue;
      }
      if (line.indexOf("#EXT-X-BYTERANGE:") === 0) {
        var br = /^#EXT-X-BYTERANGE:(\d+)(?:@(\d+))?$/i.exec(line);
        if (br) byteRange = { len: parseInt(br[1], 10) || 0, offset: br[2] !== undefined ? parseInt(br[2], 10) || 0 : null };
        else extra.push(line);
        continue;
      }
      if (line.indexOf("#EXT-X-DISCONTINUITY") === 0) {
        if (line.indexOf("#EXT-X-DISCONTINUITY-SEQUENCE") !== 0) discontinuity = true;
        continue;
      }
      if (line.indexOf("#EXT-X-PROGRAM-DATE-TIME") === 0 || line.indexOf("#EXT-X-GAP") === 0) continue;
      extra.push(line);
      continue;
    }
    var duration = 0;
    var match = /^#EXTINF:\s*([0-9]+(?:\.[0-9]+)?)/.exec(extinf);
    if (match) duration = parseFloat(match[1]) || 0;
    var start = clock;
    var end = clock + duration;
    clock = end;
    var uri = hlsAbsoluteUri(line, playlistUrl);
    if (!uri) return "";
    // Byte ranges: an offset that is not written follows the previous segment of the
    // same URI, so make it explicit before any segment can be dropped.
    var rangeTag = "";
    if (byteRange) {
      var rangeStart = byteRange.offset !== null ? byteRange.offset : (rangeUri === uri ? rangeEnd : 0);
      rangeUri = uri;
      rangeEnd = rangeStart + byteRange.len;
      rangeTag = "#EXT-X-BYTERANGE:" + byteRange.len + "@" + rangeStart;
      byteRange = null;
    }
    if (overlaps(start, end)) {
      removed = true;
      cut = true;
      discontinuity = false;
      extinf = "";
      extra = [];
      continue;
    }
    if (cut && kept > 0) discontinuity = true;
    cut = false;
    var tagText = stateTags.join("\n");
    if (tagText && tagText !== emittedTags) {
      for (var s = 0; s < stateTags.length; s++) body.push(hlsResolveTagUris(stateTags[s], playlistUrl));
      emittedTags = tagText;
    }
    if (discontinuity && kept > 0) body.push("#EXT-X-DISCONTINUITY");
    discontinuity = false;
    if (rangeTag) extra.push(rangeTag);
    for (var e = 0; e < extra.length; e++) body.push(hlsResolveTagUris(extra[e], playlistUrl));
    extra = [];
    body.push(extinf || "#EXTINF:0,");
    body.push(uri);
    extinf = "";
    kept++;
  }
  if (!removed || kept === 0) return "";
  var out = ["#EXTM3U"];
  for (var h = 0; h < head.length; h++) out.push(head[h]);
  for (var b = 0; b < body.length; b++) out.push(body[b]);
  if (sawEnd) out.push("#EXT-X-ENDLIST");
  return out.join("\n") + "\n";
}

// Asks YouTube for the HLS master playlist of a track, downloads the best audio-only
// playlist, and returns its Handle ID. Returns "" when no audio stream is offered.
async function audioPlaylistHandle(context, videoId) {
  var response = await httpCall({
    url: "https://www.youtube.com/youtubei/v1/player?prettyPrint=false",
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": PRODUCER_UA,
      Origin: "https://www.youtube.com",
      Accept: "application/json",
      "X-YouTube-Client-Name": "92",
      "X-YouTube-Client-Version": VIDEO_CLIENT.clientVersion
    },
    body: JSON.stringify({
      context: { client: VIDEO_CLIENT },
      videoId: videoId,
      contentCheckOk: true,
      racyCheckOk: true
    }),
    timeoutMs: 15000
  });
  if (response.status < 200 || response.status >= 300) return "";
  var data = null;
  try {
    data = JSON.parse(response.body || "{}");
  } catch (error) {
    return "";
  }
  var status = data && data.playabilityStatus ? String(data.playabilityStatus.status || "") : "";
  var hls = data && data.streamingData ? String(data.streamingData.hlsManifestUrl || "") : "";
  if (status !== "OK" || hls.indexOf("https://") !== 0) return "";
  var master = await httpCall({ url: hls, headers: { "User-Agent": PRODUCER_UA }, timeoutMs: 15000 });
  if (master.status < 200 || master.status >= 300) return "";
  var lines = String(master.body || "").split(/\r?\n/);
  var best = "";
  var bestScore = -1;
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i];
    if (line.indexOf("#EXT-X-MEDIA:") !== 0 || !/TYPE=AUDIO/i.test(line)) continue;
    var match = /URI="([^"]+)"/.exec(line);
    if (!match) continue;
    var uri = match[1];
    if (uri.indexOf("https://") !== 0) continue;
    var clen = /clen(?:%3D|=)(\d+)/.exec(uri);
    var itag = /itag\/(\d+)/.exec(uri);
    var score = (clen ? parseInt(clen[1], 10) || 0 : 0) * 10 + (itag ? parseInt(itag[1], 10) || 0 : 0);
    if (score > bestScore) {
      bestScore = score;
      best = uri;
    }
  }
  if (!best) return "";
  // SponsorBlock: fetch the media playlist as text, drop the marked segments and
  // stage the cut playlist. FFmpeg then fetches only the remaining segments.
  var sbMode = sponsorBlockMode(context && context.config);
  if (sbMode !== "off") {
    var playlist = await httpCall({ url: best, headers: { "User-Agent": PRODUCER_UA }, timeoutMs: 15000 });
    if (playlist.status >= 200 && playlist.status < 300) {
      var ranges = await sponsorBlockSegments(videoId, sbMode);
      if (ranges.length > 0) {
        var cutText = sliceHlsPlaylist(String(playlist.body || ""), best, ranges);
        if (cutText) {
          var cutHandle = await stagePlaylistHandle(cutText);
          if (cutHandle) return cutHandle;
        }
      }
    }
  }
  var media = await httpCall({ url: best, headers: { "User-Agent": PRODUCER_UA }, mode: "handle", timeoutMs: 15000 });
  if (!media || media.status < 200 || media.status >= 300 || !media.handle || !media.handle.id) return "";
  return media.handle.id;
}

// ---------- Multi-source search and streams ----------

var PREVIEW_SECONDS = 30;
// Deezer: full FLAC streams only. The stream URL sends 6144-byte stripes whose first
// 2048 bytes are Blowfish-CBC encrypted. One chunk holds 170 stripes (1,044,480 bytes).
var DEEZER_GW_URL = "https://www.deezer.com/ajax/gw-light.php";
var DEEZER_GET_URL = "https://media.deezer.com/v1/get_url";
var DZ_STRIPE_BYTES = 6144;
var DZ_STRIPE_HEAD = 2048;
var DZ_CHUNK_STRIPES = 170;
var DZ_CHUNK_BYTES = DZ_STRIPE_BYTES * DZ_CHUNK_STRIPES;
var DZ_STAGE_B64 = 1048576;
var DZ_MAX_BYTES = 67108864;
var DZ_FETCH_MIN_MS = 13000;
var DZ_STAGE_MIN_MS = 22000;
var DZ_CHUNK_TTL = 3600;
var DZ_TRACK_TRIES = 5;
var DZ_ARL_PROBLEM = "Deezer did not accept the account cookie (arl). Copy a new arl cookie from a signed-in deezer.com tab and paste it in the connection settings.";
var DZ_HIFI_PROBLEM = "Deezer accepted the account cookie, but this account cannot stream FLAC. Deezer HiFi (lossless) is needed to download Deezer tracks in FLAC.";
var DEFAULT_COVER_FILE = "assets/cover.jpg";
var SOURCE_ORDER = ["ytm", "soundcloud", "audiomack", "deezer"];
var SOURCE_LABEL = {
  ytm: "YouTube Music",
  deezer: "Deezer",
  soundcloud: "SoundCloud",
  audiomack: "Audiomack"
};
// SoundCloud serves its public web API with a client ID from its JavaScript bundle.
// This fallback is replaced by a fresh scrape when SoundCloud rejects it.
var SOUNDCLOUD_FALLBACK_CLIENT_ID = "wWpjnJprPZHR7iMxKjkXiVEcOEGPrC6t";
var DEEZER_API_BASE = "https://api.deezer.com";
// The Audiomack website signs its own public API calls with this web consumer key.
// The key comes from Audiomack's public web client bundle.
var AUDIOMACK_API_BASE = "https://api.audiomack.com/v1";
var AUDIOMACK_CONSUMER_KEY = "audiomack-web";
var AUDIOMACK_CONSUMER_SECRET = "bd8a07e9f23fbe9d808646b730f89b8e";

function normalizeSource(value) {
  var source = String(value || "").toLowerCase();
  return SOURCE_LABEL[source] ? source : "ytm";
}

function sourceDisplayName(source, preview) {
  var label = SOURCE_LABEL[normalizeSource(source)] || "FFmpeg Download";
  return preview ? label + " (30s preview)" : label;
}

function validSourceId(source, kind, id) {
  var text = String(id || "");
  if (source === "ytm") return kind === "album" ? validAlbumId(text) : validVideoId(text);
  if (source === "deezer") return /^\d{1,20}$/.test(text);
  if (source === "soundcloud") return kind === "track" && /^\d{1,20}$/.test(text);
  if (source === "audiomack") return kind === "track" && /^\d{1,20}$/.test(text);
  return false;
}

// Wraps one direct audio URL in a one-segment HLS playlist. FFmpeg reads the playlist
// with "-f hls" and fetches the audio URL itself, so the source needs no headers.
function singleSegmentPlaylist(url, seconds) {
  var duration = Number(seconds) > 0 ? Number(seconds) : 300;
  var target = Math.max(1, Math.ceil(duration));
  return "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:" + target +
    "\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:" + duration.toFixed(3) + ",\n" +
    url + "\n#EXT-X-ENDLIST\n";
}

async function stagePlaylistHandle(text) {
  try {
    var bytes = caye.encoding.utf8.encode(String(text || ""));
    var data = caye.encoding.base64.encode(bytes);
    var out = await caye.stage({ data: data, mediaType: "application/vnd.apple.mpegurl", final: true });
    var handle = out && out.handle ? out.handle : out;
    return handle && handle.id ? String(handle.id) : "";
  } catch (error) {
    return "";
  }
}

async function directUrlPlaylistHandle(url, seconds) {
  var text = String(url || "");
  if (text.indexOf("https://") !== 0) return "";
  return await stagePlaylistHandle(singleSegmentPlaylist(text, seconds));
}

// ---------- SoundCloud ----------

var scSessionCid = "";

async function fetchSoundCloudClientId() {
  var home = await httpCall({
    url: "https://soundcloud.com/",
    headers: { "User-Agent": CHROME_UA, Accept: "text/html" },
    timeoutMs: 15000
  });
  if (home.status < 200 || home.status >= 400) return "";
  var html = String(home.body || "");
  var inline = /client_id\s*[:=]\s*["']?([A-Za-z0-9]{20,})/.exec(html);
  if (inline) return inline[1];
  var urls = [];
  var re = /https:\/\/a-v2\.sndcdn\.com\/assets\/[A-Za-z0-9_.-]+\.js/g;
  var match;
  while ((match = re.exec(html)) !== null && urls.length < 12) {
    if (urls.indexOf(match[0]) < 0) urls.push(match[0]);
  }
  for (var i = 0; i < urls.length; i++) {
    var script = await httpCall({ url: urls[i], headers: { "User-Agent": CHROME_UA }, timeoutMs: 15000 });
    if (script.status < 200 || script.status >= 400) continue;
    var hit = /client_id\s*[:=]\s*["']?([A-Za-z0-9]{20,})/.exec(String(script.body || ""));
    if (hit) return hit[1];
  }
  return "";
}

async function scClientId(refresh) {
  if (!refresh) {
    if (scSessionCid) return scSessionCid;
    var cached = await cacheGetJson("ffdl:sc:cid:v1");
    if (cached && cached.id) {
      scSessionCid = String(cached.id);
      return scSessionCid;
    }
    scSessionCid = SOUNDCLOUD_FALLBACK_CLIENT_ID;
    return scSessionCid;
  }
  var fresh = await fetchSoundCloudClientId();
  if (!fresh) fresh = SOUNDCLOUD_FALLBACK_CLIENT_ID;
  if (fresh) {
    scSessionCid = fresh;
    await cachePut("ffdl:sc:cid:v1", { id: fresh }, fresh === SOUNDCLOUD_FALLBACK_CLIENT_ID ? 3600 : 43200);
  }
  return scSessionCid || SOUNDCLOUD_FALLBACK_CLIENT_ID;
}

async function scApiGet(url) {
  for (var attempt = 0; attempt < 2; attempt++) {
    var cid = await scClientId(attempt > 0);
    var sep = url.indexOf("?") >= 0 ? "&" : "?";
    var response = await httpCall({
      url: url + sep + "client_id=" + encodeURIComponent(cid),
      headers: { "User-Agent": CHROME_UA, Accept: "application/json" },
      timeoutMs: 15000
    });
    if (response.status === 429) {
      fail("rate-limited", "SoundCloud asked us to slow down. Try again soon.");
    }
    if (response.status === 401 || response.status === 403) {
      if (attempt === 0) continue;
      return null;
    }
    if (response.status < 200 || response.status >= 300) return null;
    try {
      return JSON.parse(response.body || "{}");
    } catch (error) {
      return null;
    }
  }
  return null;
}

function scUpgradeArtwork(url) {
  var text = String(url || "");
  if (text.indexOf("https://") !== 0) return "";
  return text.replace(/-large\.(jpg|jpeg|png)/i, "-t500x500.$1").replace(/-badge\.(jpg|jpeg|png)/i, "-t500x500.$1");
}

function scUsableTranscodings(track) {
  var list = track && track.media && Array.isArray(track.media.transcodings) ? track.media.transcodings : [];
  var out = [];
  for (var i = 0; i < list.length; i++) {
    var item = list[i] || {};
    var fmt = item.format || {};
    var proto = String(fmt.protocol || "").toLowerCase();
    var mime = String(fmt.mime_type || "").toLowerCase();
    if (proto !== "hls" && proto !== "progressive") continue;
    if (mime.indexOf("audio") !== 0) continue;
    var url = String(item.url || "");
    if (url.indexOf("https://") !== 0) continue;
    out.push({
      url: url,
      proto: proto,
      mime: mime,
      preset: String(item.preset || "").toLowerCase(),
      duration: Number(item.duration) || 0,
      snipped: !!item.snipped
    });
  }
  return out;
}

function scTranscodingScore(item) {
  var score = item.snipped ? 0 : 1000;
  score += item.proto === "hls" ? 200 : 100;
  if (item.preset.indexOf("aac_160k") >= 0) score += 80;
  else if (item.preset.indexOf("aac_96k") >= 0) score += 60;
  else if (item.preset.indexOf("mp3_1_0") >= 0) score += 50;
  else if (item.preset.indexOf("mp3_0_0") >= 0) score += 45;
  else if (item.preset.indexOf("abr_sq") >= 0 || item.preset.indexOf("hq") >= 0) score += 40;
  if (item.mime.indexOf("mpegurl") >= 0) score += 30;
  if (item.mime.indexOf("audio/mp4") >= 0) score += 35;
  return score;
}

function scPickTranscoding(track) {
  var list = scUsableTranscodings(track);
  if (list.length === 0) return null;
  var best = list[0];
  var bestScore = scTranscodingScore(best);
  for (var i = 1; i < list.length; i++) {
    var score = scTranscodingScore(list[i]);
    if (score > bestScore) {
      best = list[i];
      bestScore = score;
    }
  }
  return best;
}

function scTrackPreview(track) {
  var list = scUsableTranscodings(track);
  if (list.length === 0) return false;
  for (var i = 0; i < list.length; i++) {
    if (!list[i].snipped) return false;
  }
  return true;
}

async function searchSoundCloud(context, text, limit) {
  var data = await scApiGet("https://api-v2.soundcloud.com/search/tracks?q=" + encodeURIComponent(text) + "&limit=" + encodeURIComponent(String(limit)) + "&linked_partitioning=1");
  var rows = data && Array.isArray(data.collection) ? data.collection : [];
  var out = [];
  var seen = {};
  for (var i = 0; i < rows.length && out.length < limit; i++) {
    var row = rows[i] || {};
    var id = String(row.id || "");
    if (!/^\d{1,20}$/.test(id) || seen[id]) continue;
    if (row.streamable === false) continue;
    if (!scPickTranscoding(row)) continue;
    var title = clean(row.title, 300);
    if (!title) continue;
    seen[id] = true;
    var user = row.user || {};
    var year = 0;
    var ym = /^(\d{4})/.exec(String(row.created_at || ""));
    if (ym) year = parseInt(ym[1], 10) || 0;
    var preview = scTrackPreview(row);
    out.push({
      source: "soundcloud",
      id: id,
      title: title,
      artist: cleanArtistName(user.username || user.full_name || ""),
      album: clean(row.publisher_metadata && row.publisher_metadata.album_title ? row.publisher_metadata.album_title : "", 300),
      year: year,
      duration: preview ? PREVIEW_SECONDS : Math.max(1, Math.round((Number(row.duration) || 0) / 1000)),
      preview: preview,
      artwork: scUpgradeArtwork(row.artwork_url || user.avatar_url || ""),
      pageUrl: String(row.permalink_url || "")
    });
  }
  out.sort(function (a, b) {
    return (a.preview ? 1 : 0) - (b.preview ? 1 : 0);
  });
  return out;
}

async function fetchSoundCloudTrack(context, id) {
  var data = await scApiGet("https://api-v2.soundcloud.com/tracks/" + encodeURIComponent(id));
  if (!data || String(data.id || "") !== String(id)) return null;
  return data;
}

async function scTranscodeUrl(pick) {
  for (var attempt = 0; attempt < 2; attempt++) {
    var cid = await scClientId(attempt > 0);
    var sep = pick.url.indexOf("?") >= 0 ? "&" : "?";
    var response = await httpCall({
      url: pick.url + sep + "client_id=" + encodeURIComponent(cid),
      headers: { "User-Agent": CHROME_UA, Accept: "application/json" },
      timeoutMs: 15000
    });
    if (response.status === 401 || response.status === 403) continue;
    if (response.status < 200 || response.status >= 300) return "";
    try {
      var body = JSON.parse(response.body || "{}");
      var url = String(body.url || "");
      return url.indexOf("https://") === 0 ? url : "";
    } catch (error) {
      return "";
    }
  }
  return "";
}

async function scPlaylistHandle(context, id) {
  var track = await fetchSoundCloudTrack(context, id);
  if (!track) fail("unavailable", "SoundCloud did not return this track.");
  var pick = scPickTranscoding(track);
  if (!pick) fail("unavailable", "SoundCloud protects this track, so it cannot be downloaded.");
  var streamUrl = await scTranscodeUrl(pick);
  if (!streamUrl) fail("unavailable", "SoundCloud did not give an audio stream for this track.");
  if (pick.proto === "progressive") {
    var seconds = pick.duration > 0 ? pick.duration / 1000 : (Number(track.duration) || 0) / 1000;
    var direct = await directUrlPlaylistHandle(streamUrl, seconds);
    if (!direct) fail("unavailable", "Could not prepare the SoundCloud audio stream.");
    return direct;
  }
  var media = await httpCall({
    url: streamUrl,
    headers: { "User-Agent": CHROME_UA, Accept: "*/*" },
    mode: "handle",
    timeoutMs: 20000
  });
  if (!(media && media.status >= 200 && media.status < 300 && media.handle && media.handle.id)) {
    fail("unavailable", "Could not fetch the SoundCloud audio playlist.");
  }
  return String(media.handle.id);
}

// ---------- Deezer ----------

async function deezerGet(context, path) {
  var response = await httpCall({
    url: DEEZER_API_BASE + path,
    headers: { "User-Agent": CHROME_UA, Accept: "application/json" },
    timeoutMs: 15000
  });
  if (response.status === 429) fail("rate-limited", "Deezer asked us to slow down. Try again soon.");
  if (response.status < 200 || response.status >= 300) return null;
  var data = null;
  try {
    data = JSON.parse(response.body || "{}");
  } catch (error) {
    return null;
  }
  if (data && data.error) return null;
  return data;
}

// Deezer encrypts the first 2048 bytes of every 6144-byte stripe of a stream with
// Blowfish in CBC mode (IV 00 01 02 03 04 05 06 07). The key comes from the track ID.
// The tables are the standard Blowfish digits of pi.
var BF_INIT_P = [
  0x243f6a88, 0x85a308d3, 0x13198a2e, 0x3707344, 0xa4093822, 0x299f31d0,
  0x82efa98, 0xec4e6c89, 0x452821e6, 0x38d01377, 0xbe5466cf, 0x34e90c6c,
  0xc0ac29b7, 0xc97c50dd, 0x3f84d5b5, 0xb5470917, 0x9216d5d9, 0x8979fb1b
];
var BF_INIT_S0 = [
  0xd1310ba6, 0x98dfb5ac, 0x2ffd72db, 0xd01adfb7, 0xb8e1afed, 0x6a267e96,
  0xba7c9045, 0xf12c7f99, 0x24a19947, 0xb3916cf7, 0x801f2e2, 0x858efc16,
  0x636920d8, 0x71574e69, 0xa458fea3, 0xf4933d7e, 0xd95748f, 0x728eb658,
  0x718bcd58, 0x82154aee, 0x7b54a41d, 0xc25a59b5, 0x9c30d539, 0x2af26013,
  0xc5d1b023, 0x286085f0, 0xca417918, 0xb8db38ef, 0x8e79dcb0, 0x603a180e,
  0x6c9e0e8b, 0xb01e8a3e, 0xd71577c1, 0xbd314b27, 0x78af2fda, 0x55605c60,
  0xe65525f3, 0xaa55ab94, 0x57489862, 0x63e81440, 0x55ca396a, 0x2aab10b6,
  0xb4cc5c34, 0x1141e8ce, 0xa15486af, 0x7c72e993, 0xb3ee1411, 0x636fbc2a,
  0x2ba9c55d, 0x741831f6, 0xce5c3e16, 0x9b87931e, 0xafd6ba33, 0x6c24cf5c,
  0x7a325381, 0x28958677, 0x3b8f4898, 0x6b4bb9af, 0xc4bfe81b, 0x66282193,
  0x61d809cc, 0xfb21a991, 0x487cac60, 0x5dec8032, 0xef845d5d, 0xe98575b1,
  0xdc262302, 0xeb651b88, 0x23893e81, 0xd396acc5, 0xf6d6ff3, 0x83f44239,
  0x2e0b4482, 0xa4842004, 0x69c8f04a, 0x9e1f9b5e, 0x21c66842, 0xf6e96c9a,
  0x670c9c61, 0xabd388f0, 0x6a51a0d2, 0xd8542f68, 0x960fa728, 0xab5133a3,
  0x6eef0b6c, 0x137a3be4, 0xba3bf050, 0x7efb2a98, 0xa1f1651d, 0x39af0176,
  0x66ca593e, 0x82430e88, 0x8cee8619, 0x456f9fb4, 0x7d84a5c3, 0x3b8b5ebe,
  0xe06f75d8, 0x85c12073, 0x401a449f, 0x56c16aa6, 0x4ed3aa62, 0x363f7706,
  0x1bfedf72, 0x429b023d, 0x37d0d724, 0xd00a1248, 0xdb0fead3, 0x49f1c09b,
  0x75372c9, 0x80991b7b, 0x25d479d8, 0xf6e8def7, 0xe3fe501a, 0xb6794c3b,
  0x976ce0bd, 0x4c006ba, 0xc1a94fb6, 0x409f60c4, 0x5e5c9ec2, 0x196a2463,
  0x68fb6faf, 0x3e6c53b5, 0x1339b2eb, 0x3b52ec6f, 0x6dfc511f, 0x9b30952c,
  0xcc814544, 0xaf5ebd09, 0xbee3d004, 0xde334afd, 0x660f2807, 0x192e4bb3,
  0xc0cba857, 0x45c8740f, 0xd20b5f39, 0xb9d3fbdb, 0x5579c0bd, 0x1a60320a,
  0xd6a100c6, 0x402c7279, 0x679f25fe, 0xfb1fa3cc, 0x8ea5e9f8, 0xdb3222f8,
  0x3c7516df, 0xfd616b15, 0x2f501ec8, 0xad0552ab, 0x323db5fa, 0xfd238760,
  0x53317b48, 0x3e00df82, 0x9e5c57bb, 0xca6f8ca0, 0x1a87562e, 0xdf1769db,
  0xd542a8f6, 0x287effc3, 0xac6732c6, 0x8c4f5573, 0x695b27b0, 0xbbca58c8,
  0xe1ffa35d, 0xb8f011a0, 0x10fa3d98, 0xfd2183b8, 0x4afcb56c, 0x2dd1d35b,
  0x9a53e479, 0xb6f84565, 0xd28e49bc, 0x4bfb9790, 0xe1ddf2da, 0xa4cb7e33,
  0x62fb1341, 0xcee4c6e8, 0xef20cada, 0x36774c01, 0xd07e9efe, 0x2bf11fb4,
  0x95dbda4d, 0xae909198, 0xeaad8e71, 0x6b93d5a0, 0xd08ed1d0, 0xafc725e0,
  0x8e3c5b2f, 0x8e7594b7, 0x8ff6e2fb, 0xf2122b64, 0x8888b812, 0x900df01c,
  0x4fad5ea0, 0x688fc31c, 0xd1cff191, 0xb3a8c1ad, 0x2f2f2218, 0xbe0e1777,
  0xea752dfe, 0x8b021fa1, 0xe5a0cc0f, 0xb56f74e8, 0x18acf3d6, 0xce89e299,
  0xb4a84fe0, 0xfd13e0b7, 0x7cc43b81, 0xd2ada8d9, 0x165fa266, 0x80957705,
  0x93cc7314, 0x211a1477, 0xe6ad2065, 0x77b5fa86, 0xc75442f5, 0xfb9d35cf,
  0xebcdaf0c, 0x7b3e89a0, 0xd6411bd3, 0xae1e7e49, 0x250e2d, 0x2071b35e,
  0x226800bb, 0x57b8e0af, 0x2464369b, 0xf009b91e, 0x5563911d, 0x59dfa6aa,
  0x78c14389, 0xd95a537f, 0x207d5ba2, 0x2e5b9c5, 0x83260376, 0x6295cfa9,
  0x11c81968, 0x4e734a41, 0xb3472dca, 0x7b14a94a, 0x1b510052, 0x9a532915,
  0xd60f573f, 0xbc9bc6e4, 0x2b60a476, 0x81e67400, 0x8ba6fb5, 0x571be91f,
  0xf296ec6b, 0x2a0dd915, 0xb6636521, 0xe7b9f9b6, 0xff34052e, 0xc5855664,
  0x53b02d5d, 0xa99f8fa1, 0x8ba4799, 0x6e85076a
];
var BF_INIT_S1 = [
  0x4b7a70e9, 0xb5b32944, 0xdb75092e, 0xc4192623, 0xad6ea6b0, 0x49a7df7d,
  0x9cee60b8, 0x8fedb266, 0xecaa8c71, 0x699a17ff, 0x5664526c, 0xc2b19ee1,
  0x193602a5, 0x75094c29, 0xa0591340, 0xe4183a3e, 0x3f54989a, 0x5b429d65,
  0x6b8fe4d6, 0x99f73fd6, 0xa1d29c07, 0xefe830f5, 0x4d2d38e6, 0xf0255dc1,
  0x4cdd2086, 0x8470eb26, 0x6382e9c6, 0x21ecc5e, 0x9686b3f, 0x3ebaefc9,
  0x3c971814, 0x6b6a70a1, 0x687f3584, 0x52a0e286, 0xb79c5305, 0xaa500737,
  0x3e07841c, 0x7fdeae5c, 0x8e7d44ec, 0x5716f2b8, 0xb03ada37, 0xf0500c0d,
  0xf01c1f04, 0x200b3ff, 0xae0cf51a, 0x3cb574b2, 0x25837a58, 0xdc0921bd,
  0xd19113f9, 0x7ca92ff6, 0x94324773, 0x22f54701, 0x3ae5e581, 0x37c2dadc,
  0xc8b57634, 0x9af3dda7, 0xa9446146, 0xfd0030e, 0xecc8c73e, 0xa4751e41,
  0xe238cd99, 0x3bea0e2f, 0x3280bba1, 0x183eb331, 0x4e548b38, 0x4f6db908,
  0x6f420d03, 0xf60a04bf, 0x2cb81290, 0x24977c79, 0x5679b072, 0xbcaf89af,
  0xde9a771f, 0xd9930810, 0xb38bae12, 0xdccf3f2e, 0x5512721f, 0x2e6b7124,
  0x501adde6, 0x9f84cd87, 0x7a584718, 0x7408da17, 0xbc9f9abc, 0xe94b7d8c,
  0xec7aec3a, 0xdb851dfa, 0x63094366, 0xc464c3d2, 0xef1c1847, 0x3215d908,
  0xdd433b37, 0x24c2ba16, 0x12a14d43, 0x2a65c451, 0x50940002, 0x133ae4dd,
  0x71dff89e, 0x10314e55, 0x81ac77d6, 0x5f11199b, 0x43556f1, 0xd7a3c76b,
  0x3c11183b, 0x5924a509, 0xf28fe6ed, 0x97f1fbfa, 0x9ebabf2c, 0x1e153c6e,
  0x86e34570, 0xeae96fb1, 0x860e5e0a, 0x5a3e2ab3, 0x771fe71c, 0x4e3d06fa,
  0x2965dcb9, 0x99e71d0f, 0x803e89d6, 0x5266c825, 0x2e4cc978, 0x9c10b36a,
  0xc6150eba, 0x94e2ea78, 0xa5fc3c53, 0x1e0a2df4, 0xf2f74ea7, 0x361d2b3d,
  0x1939260f, 0x19c27960, 0x5223a708, 0xf71312b6, 0xebadfe6e, 0xeac31f66,
  0xe3bc4595, 0xa67bc883, 0xb17f37d1, 0x18cff28, 0xc332ddef, 0xbe6c5aa5,
  0x65582185, 0x68ab9802, 0xeecea50f, 0xdb2f953b, 0x2aef7dad, 0x5b6e2f84,
  0x1521b628, 0x29076170, 0xecdd4775, 0x619f1510, 0x13cca830, 0xeb61bd96,
  0x334fe1e, 0xaa0363cf, 0xb5735c90, 0x4c70a239, 0xd59e9e0b, 0xcbaade14,
  0xeecc86bc, 0x60622ca7, 0x9cab5cab, 0xb2f3846e, 0x648b1eaf, 0x19bdf0ca,
  0xa02369b9, 0x655abb50, 0x40685a32, 0x3c2ab4b3, 0x319ee9d5, 0xc021b8f7,
  0x9b540b19, 0x875fa099, 0x95f7997e, 0x623d7da8, 0xf837889a, 0x97e32d77,
  0x11ed935f, 0x16681281, 0xe358829, 0xc7e61fd6, 0x96dedfa1, 0x7858ba99,
  0x57f584a5, 0x1b227263, 0x9b83c3ff, 0x1ac24696, 0xcdb30aeb, 0x532e3054,
  0x8fd948e4, 0x6dbc3128, 0x58ebf2ef, 0x34c6ffea, 0xfe28ed61, 0xee7c3c73,
  0x5d4a14d9, 0xe864b7e3, 0x42105d14, 0x203e13e0, 0x45eee2b6, 0xa3aaabea,
  0xdb6c4f15, 0xfacb4fd0, 0xc742f442, 0xef6abbb5, 0x654f3b1d, 0x41cd2105,
  0xd81e799e, 0x86854dc7, 0xe44b476a, 0x3d816250, 0xcf62a1f2, 0x5b8d2646,
  0xfc8883a0, 0xc1c7b6a3, 0x7f1524c3, 0x69cb7492, 0x47848a0b, 0x5692b285,
  0x95bbf00, 0xad19489d, 0x1462b174, 0x23820e00, 0x58428d2a, 0xc55f5ea,
  0x1dadf43e, 0x233f7061, 0x3372f092, 0x8d937e41, 0xd65fecf1, 0x6c223bdb,
  0x7cde3759, 0xcbee7460, 0x4085f2a7, 0xce77326e, 0xa6078084, 0x19f8509e,
  0xe8efd855, 0x61d99735, 0xa969a7aa, 0xc50c06c2, 0x5a04abfc, 0x800bcadc,
  0x9e447a2e, 0xc3453484, 0xfdd56705, 0xe1e9ec9, 0xdb73dbd3, 0x105588cd,
  0x675fda79, 0xe3674340, 0xc5c43465, 0x713e38d8, 0x3d28f89e, 0xf16dff20,
  0x153e21e7, 0x8fb03d4a, 0xe6e39f2b, 0xdb83adf7
];
var BF_INIT_S2 = [
  0xe93d5a68, 0x948140f7, 0xf64c261c, 0x94692934, 0x411520f7, 0x7602d4f7,
  0xbcf46b2e, 0xd4a20068, 0xd4082471, 0x3320f46a, 0x43b7d4b7, 0x500061af,
  0x1e39f62e, 0x97244546, 0x14214f74, 0xbf8b8840, 0x4d95fc1d, 0x96b591af,
  0x70f4ddd3, 0x66a02f45, 0xbfbc09ec, 0x3bd9785, 0x7fac6dd0, 0x31cb8504,
  0x96eb27b3, 0x55fd3941, 0xda2547e6, 0xabca0a9a, 0x28507825, 0x530429f4,
  0xa2c86da, 0xe9b66dfb, 0x68dc1462, 0xd7486900, 0x680ec0a4, 0x27a18dee,
  0x4f3ffea2, 0xe887ad8c, 0xb58ce006, 0x7af4d6b6, 0xaace1e7c, 0xd3375fec,
  0xce78a399, 0x406b2a42, 0x20fe9e35, 0xd9f385b9, 0xee39d7ab, 0x3b124e8b,
  0x1dc9faf7, 0x4b6d1856, 0x26a36631, 0xeae397b2, 0x3a6efa74, 0xdd5b4332,
  0x6841e7f7, 0xca7820fb, 0xfb0af54e, 0xd8feb397, 0x454056ac, 0xba489527,
  0x55533a3a, 0x20838d87, 0xfe6ba9b7, 0xd096954b, 0x55a867bc, 0xa1159a58,
  0xcca92963, 0x99e1db33, 0xa62a4a56, 0x3f3125f9, 0x5ef47e1c, 0x9029317c,
  0xfdf8e802, 0x4272f70, 0x80bb155c, 0x5282ce3, 0x95c11548, 0xe4c66d22,
  0x48c1133f, 0xc70f86dc, 0x7f9c9ee, 0x41041f0f, 0x404779a4, 0x5d886e17,
  0x325f51eb, 0xd59bc0d1, 0xf2bcc18f, 0x41113564, 0x257b7834, 0x602a9c60,
  0xdff8e8a3, 0x1f636c1b, 0xe12b4c2, 0x2e1329e, 0xaf664fd1, 0xcad18115,
  0x6b2395e0, 0x333e92e1, 0x3b240b62, 0xeebeb922, 0x85b2a20e, 0xe6ba0d99,
  0xde720c8c, 0x2da2f728, 0xd0127845, 0x95b794fd, 0x647d0862, 0xe7ccf5f0,
  0x5449a36f, 0x877d48fa, 0xc39dfd27, 0xf33e8d1e, 0xa476341, 0x992eff74,
  0x3a6f6eab, 0xf4f8fd37, 0xa812dc60, 0xa1ebddf8, 0x991be14c, 0xdb6e6b0d,
  0xc67b5510, 0x6d672c37, 0x2765d43b, 0xdcd0e804, 0xf1290dc7, 0xcc00ffa3,
  0xb5390f92, 0x690fed0b, 0x667b9ffb, 0xcedb7d9c, 0xa091cf0b, 0xd9155ea3,
  0xbb132f88, 0x515bad24, 0x7b9479bf, 0x763bd6eb, 0x37392eb3, 0xcc115979,
  0x8026e297, 0xf42e312d, 0x6842ada7, 0xc66a2b3b, 0x12754ccc, 0x782ef11c,
  0x6a124237, 0xb79251e7, 0x6a1bbe6, 0x4bfb6350, 0x1a6b1018, 0x11caedfa,
  0x3d25bdd8, 0xe2e1c3c9, 0x44421659, 0xa121386, 0xd90cec6e, 0xd5abea2a,
  0x64af674e, 0xda86a85f, 0xbebfe988, 0x64e4c3fe, 0x9dbc8057, 0xf0f7c086,
  0x60787bf8, 0x6003604d, 0xd1fd8346, 0xf6381fb0, 0x7745ae04, 0xd736fccc,
  0x83426b33, 0xf01eab71, 0xb0804187, 0x3c005e5f, 0x77a057be, 0xbde8ae24,
  0x55464299, 0xbf582e61, 0x4e58f48f, 0xf2ddfda2, 0xf474ef38, 0x8789bdc2,
  0x5366f9c3, 0xc8b38e74, 0xb475f255, 0x46fcd9b9, 0x7aeb2661, 0x8b1ddf84,
  0x846a0e79, 0x915f95e2, 0x466e598e, 0x20b45770, 0x8cd55591, 0xc902de4c,
  0xb90bace1, 0xbb8205d0, 0x11a86248, 0x7574a99e, 0xb77f19b6, 0xe0a9dc09,
  0x662d09a1, 0xc4324633, 0xe85a1f02, 0x9f0be8c, 0x4a99a025, 0x1d6efe10,
  0x1ab93d1d, 0xba5a4df, 0xa186f20f, 0x2868f169, 0xdcb7da83, 0x573906fe,
  0xa1e2ce9b, 0x4fcd7f52, 0x50115e01, 0xa70683fa, 0xa002b5c4, 0xde6d027,
  0x9af88c27, 0x773f8641, 0xc3604c06, 0x61a806b5, 0xf0177a28, 0xc0f586e0,
  0x6058aa, 0x30dc7d62, 0x11e69ed7, 0x2338ea63, 0x53c2dd94, 0xc2c21634,
  0xbbcbee56, 0x90bcb6de, 0xebfc7da1, 0xce591d76, 0x6f05e409, 0x4b7c0188,
  0x39720a3d, 0x7c927c24, 0x86e3725f, 0x724d9db9, 0x1ac15bb4, 0xd39eb8fc,
  0xed545578, 0x8fca5b5, 0xd83d7cd3, 0x4dad0fc4, 0x1e50ef5e, 0xb161e6f8,
  0xa28514d9, 0x6c51133c, 0x6fd5c7e7, 0x56e14ec4, 0x362abfce, 0xddc6c837,
  0xd79a3234, 0x92638212, 0x670efa8e, 0x406000e0
];
var BF_INIT_S3 = [
  0x3a39ce37, 0xd3faf5cf, 0xabc27737, 0x5ac52d1b, 0x5cb0679e, 0x4fa33742,
  0xd3822740, 0x99bc9bbe, 0xd5118e9d, 0xbf0f7315, 0xd62d1c7e, 0xc700c47b,
  0xb78c1b6b, 0x21a19045, 0xb26eb1be, 0x6a366eb4, 0x5748ab2f, 0xbc946e79,
  0xc6a376d2, 0x6549c2c8, 0x530ff8ee, 0x468dde7d, 0xd5730a1d, 0x4cd04dc6,
  0x2939bbdb, 0xa9ba4650, 0xac9526e8, 0xbe5ee304, 0xa1fad5f0, 0x6a2d519a,
  0x63ef8ce2, 0x9a86ee22, 0xc089c2b8, 0x43242ef6, 0xa51e03aa, 0x9cf2d0a4,
  0x83c061ba, 0x9be96a4d, 0x8fe51550, 0xba645bd6, 0x2826a2f9, 0xa73a3ae1,
  0x4ba99586, 0xef5562e9, 0xc72fefd3, 0xf752f7da, 0x3f046f69, 0x77fa0a59,
  0x80e4a915, 0x87b08601, 0x9b09e6ad, 0x3b3ee593, 0xe990fd5a, 0x9e34d797,
  0x2cf0b7d9, 0x22b8b51, 0x96d5ac3a, 0x17da67d, 0xd1cf3ed6, 0x7c7d2d28,
  0x1f9f25cf, 0xadf2b89b, 0x5ad6b472, 0x5a88f54c, 0xe029ac71, 0xe019a5e6,
  0x47b0acfd, 0xed93fa9b, 0xe8d3c48d, 0x283b57cc, 0xf8d56629, 0x79132e28,
  0x785f0191, 0xed756055, 0xf7960e44, 0xe3d35e8c, 0x15056dd4, 0x88f46dba,
  0x3a16125, 0x564f0bd, 0xc3eb9e15, 0x3c9057a2, 0x97271aec, 0xa93a072a,
  0x1b3f6d9b, 0x1e6321f5, 0xf59c66fb, 0x26dcf319, 0x7533d928, 0xb155fdf5,
  0x3563482, 0x8aba3cbb, 0x28517711, 0xc20ad9f8, 0xabcc5167, 0xccad925f,
  0x4de81751, 0x3830dc8e, 0x379d5862, 0x9320f991, 0xea7a90c2, 0xfb3e7bce,
  0x5121ce64, 0x774fbe32, 0xa8b6e37e, 0xc3293d46, 0x48de5369, 0x6413e680,
  0xa2ae0810, 0xdd6db224, 0x69852dfd, 0x9072166, 0xb39a460a, 0x6445c0dd,
  0x586cdecf, 0x1c20c8ae, 0x5bbef7dd, 0x1b588d40, 0xccd2017f, 0x6bb4e3bb,
  0xdda26a7e, 0x3a59ff45, 0x3e350a44, 0xbcb4cdd5, 0x72eacea8, 0xfa6484bb,
  0x8d6612ae, 0xbf3c6f47, 0xd29be463, 0x542f5d9e, 0xaec2771b, 0xf64e6370,
  0x740e0d8d, 0xe75b1357, 0xf8721671, 0xaf537d5d, 0x4040cb08, 0x4eb4e2cc,
  0x34d2466a, 0x115af84, 0xe1b00428, 0x95983a1d, 0x6b89fb4, 0xce6ea048,
  0x6f3f3b82, 0x3520ab82, 0x11a1d4b, 0x277227f8, 0x611560b1, 0xe7933fdc,
  0xbb3a792b, 0x344525bd, 0xa08839e1, 0x51ce794b, 0x2f32c9b7, 0xa01fbac9,
  0xe01cc87e, 0xbcc7d1f6, 0xcf0111c3, 0xa1e8aac7, 0x1a908749, 0xd44fbd9a,
  0xd0dadecb, 0xd50ada38, 0x339c32a, 0xc6913667, 0x8df9317c, 0xe0b12b4f,
  0xf79e59b7, 0x43f5bb3a, 0xf2d519ff, 0x27d9459c, 0xbf97222c, 0x15e6fc2a,
  0xf91fc71, 0x9b941525, 0xfae59361, 0xceb69ceb, 0xc2a86459, 0x12baa8d1,
  0xb6c1075e, 0xe3056a0c, 0x10d25065, 0xcb03a442, 0xe0ec6e0e, 0x1698db3b,
  0x4c98a0be, 0x3278e964, 0x9f1f9532, 0xe0d392df, 0xd3a0342b, 0x8971f21e,
  0x1b0a7441, 0x4ba3348c, 0xc5be7120, 0xc37632d8, 0xdf359f8d, 0x9b992f2e,
  0xe60b6f47, 0xfe3f11d, 0xe54cda54, 0x1edad891, 0xce6279cf, 0xcd3e7e6f,
  0x1618b166, 0xfd2c1d05, 0x848fd2c5, 0xf6fb2299, 0xf523f357, 0xa6327623,
  0x93a83531, 0x56cccd02, 0xacf08162, 0x5a75ebb5, 0x6e163697, 0x88d273cc,
  0xde966292, 0x81b949d0, 0x4c50901b, 0x71c65614, 0xe6c6c7bd, 0x327a140a,
  0x45e1d006, 0xc3f27b9a, 0xc9aa53fd, 0x62a80f00, 0xbb25bfe2, 0x35bdd2f6,
  0x71126905, 0xb2040222, 0xb6cbcf7c, 0xcd769c2b, 0x53113ec0, 0x1640e3d3,
  0x38abbd60, 0x2547adf0, 0xba38209c, 0xf746ce76, 0x77afa1c5, 0x20756060,
  0x85cbfe4e, 0x8ae88dd8, 0x7aaaf9b0, 0x4cf9aa7e, 0x1948c25c, 0x2fb8a8c,
  0x1c36ae4, 0xd6ebe1f9, 0x90d4f869, 0xa65cdea0, 0x3f09252d, 0xc208e69f,
  0xb74e6132, 0xce77e25b, 0x578fdfe3, 0x3ac372e6
];

function bfF(S0, S1, S2, S3, x) {
  return (((S0[x >>> 24] + S1[(x >>> 16) & 255]) ^ S2[(x >>> 8) & 255]) + S3[x & 255]) >>> 0;
}

function bfEncryptBlock(P, S0, S1, S2, S3, L, R) {
  for (var t = 0; t < 16; t++) {
    L = (L ^ P[t]) >>> 0;
    var tmp = (R ^ bfF(S0, S1, S2, S3, L)) >>> 0;
    R = L;
    L = tmp;
  }
  return [(R ^ P[17]) >>> 0, (L ^ P[16]) >>> 0];
}

function bfKeySchedule(keyBytes) {
  var P = new Uint32Array(BF_INIT_P);
  var S0 = new Uint32Array(BF_INIT_S0);
  var S1 = new Uint32Array(BF_INIT_S1);
  var S2 = new Uint32Array(BF_INIT_S2);
  var S3 = new Uint32Array(BF_INIT_S3);
  var klen = keyBytes.length;
  for (var i = 0; i < 18; i++) {
    var w = 0;
    for (var b = 0; b < 4; b++) w = ((w << 8) | keyBytes[(i * 4 + b) % klen]) >>> 0;
    P[i] = (P[i] ^ w) >>> 0;
  }
  var L = 0;
  var R = 0;
  for (var j = 0; j < 18; j += 2) {
    var u = bfEncryptBlock(P, S0, S1, S2, S3, L, R);
    L = u[0];
    R = u[1];
    P[j] = L;
    P[j + 1] = R;
  }
  for (var a = 0; a < 4; a++) {
    var S = a === 0 ? S0 : a === 1 ? S1 : a === 2 ? S2 : S3;
    for (var c = 0; c < 256; c += 2) {
      var v = bfEncryptBlock(P, S0, S1, S2, S3, L, R);
      L = v[0];
      R = v[1];
      S[c] = L;
      S[c + 1] = R;
    }
  }
  return { P: P, S0: S0, S1: S1, S2: S2, S3: S3 };
}

// Decrypts one 2048-byte Deezer stripe head (Blowfish CBC, IV 00 01 02 03 04 05 06 07).
function bfDecrypt2048(ks, src, srcOff, out, outOff) {
  var P = ks.P;
  var S0 = ks.S0;
  var S1 = ks.S1;
  var S2 = ks.S2;
  var S3 = ks.S3;
  var prevL = 0x00010203;
  var prevR = 0x04050607;
  for (var i = 0; i < 2048; i += 8) {
    var o = srcOff + i;
    var cL = ((src[o] << 24) | (src[o + 1] << 16) | (src[o + 2] << 8) | src[o + 3]) >>> 0;
    var cR = ((src[o + 4] << 24) | (src[o + 5] << 16) | (src[o + 6] << 8) | src[o + 7]) >>> 0;
    var L = cL;
    var R = cR;
    for (var t = 17; t >= 2; t--) {
      L = (L ^ P[t]) >>> 0;
      var f = (((S0[L >>> 24] + S1[(L >>> 16) & 255]) ^ S2[(L >>> 8) & 255]) + S3[L & 255]) >>> 0;
      var tmp = (R ^ f) >>> 0;
      R = L;
      L = tmp;
    }
    var pL = ((R ^ P[0]) ^ prevL) >>> 0;
    var pR = ((L ^ P[1]) ^ prevR) >>> 0;
    var w = outOff + i;
    out[w] = (pL >>> 24) & 255;
    out[w + 1] = (pL >>> 16) & 255;
    out[w + 2] = (pL >>> 8) & 255;
    out[w + 3] = pL & 255;
    out[w + 4] = (pR >>> 24) & 255;
    out[w + 5] = (pR >>> 16) & 255;
    out[w + 6] = (pR >>> 8) & 255;
    out[w + 7] = pR & 255;
    prevL = cL;
    prevR = cR;
  }
}

// Derives the 16-byte Blowfish key of a Deezer track from its ID.
function deezerBlowfishKey(trackId) {
  var md5 = String(caye.crypto.digest("md5", caye.encoding.utf8.encode(String(trackId)), { output: "hex" })).toLowerCase();
  var secret = "g4el58wc0zvf9na1";
  var key = [];
  for (var i = 0; i < 16; i++) {
    key.push(md5.charCodeAt(i) ^ md5.charCodeAt(i + 16) ^ secret.charCodeAt(i));
  }
  return key;
}

// Decrypts one downloaded chunk and returns it as base64 text. Every 6144-byte stripe
// starts with 2048 encrypted bytes; the rest of the stripe stays as it is. A last
// partial stripe shorter than 2048 bytes stays as it is too.
function deezerDecryptChunk(ks, base64) {
  var srcBytes = null;
  try {
    srcBytes = caye.encoding.base64.decode(String(base64 || ""));
  } catch (error) {
    return "";
  }
  var length = srcBytes ? srcBytes.length : 0;
  if (!length) return "";
  var out = new Uint8Array(length);
  out.set(srcBytes);
  for (var off = 0; off < length; off += DZ_STRIPE_BYTES) {
    if (length - off < DZ_STRIPE_HEAD) break;
    bfDecrypt2048(ks, srcBytes, off, out, off);
  }
  try {
    return String(caye.encoding.base64.encode(out));
  } catch (error) {
    return "";
  }
}

function deezerArtwork(item) {
  if (!item) return "";
  var urls = [item.cover_xl, item.cover_big, item.cover_medium, item.picture_xl, item.picture_big, item.cover];
  for (var i = 0; i < urls.length; i++) {
    var url = String(urls[i] || "");
    if (url.indexOf("https://") === 0) return url;
  }
  return "";
}

function deezerYear(value) {
  var match = /^(\d{4})/.exec(String(value || ""));
  return match ? parseInt(match[1], 10) || 0 : 0;
}

function trimDeezerTrack(item) {
  if (!item || !item.id) return null;
  var artist = item.artist && item.artist.name ? item.artist.name : "";
  var album = item.album && typeof item.album === "object" ? item.album : {};
  var title = clean(item.title || item.title_short || "", 300);
  if (!title) return null;
  return {
    source: "deezer",
    id: String(item.id),
    title: title,
    artist: cleanArtistName(artist),
    album: clean(album.title || "", 300),
    year: deezerYear(item.release_date),
    duration: Math.max(1, Math.round(Number(item.duration) || 0)),
    preview: false,
    artwork: deezerArtwork(item) || deezerArtwork(album),
    pageUrl: String(item.link || ("https://www.deezer.com/track/" + item.id))
  };
}

async function searchDeezer(context, text, limit) {
  var data = await deezerGet(context, "/search?q=" + encodeURIComponent(text) + "&limit=" + encodeURIComponent(String(limit)));
  var rows = data && Array.isArray(data.data) ? data.data : [];
  var out = [];
  var seen = {};
  for (var i = 0; i < rows.length && out.length < limit; i++) {
    var row = rows[i] || {};
    var track = trimDeezerTrack(row);
    if (!track || seen[track.id]) continue;
    seen[track.id] = true;
    out.push(track);
  }
  return out;
}

async function searchDeezerAlbums(context, text, limit) {
  var data = await deezerGet(context, "/search/album?q=" + encodeURIComponent(text) + "&limit=" + encodeURIComponent(String(limit)));
  var rows = data && Array.isArray(data.data) ? data.data : [];
  var out = [];
  var seen = {};
  for (var i = 0; i < rows.length && out.length < limit; i++) {
    var row = rows[i] || {};
    var id = String(row.id || "");
    if (!/^\d{1,20}$/.test(id) || seen[id]) continue;
    var title = clean(row.title, 300);
    if (!title) continue;
    seen[id] = true;
    out.push({
      source: "deezer",
      id: id,
      title: title,
      artist: cleanArtistName(row.artist && row.artist.name ? row.artist.name : ""),
      releaseType: "Album",
      year: deezerYear(row.release_date),
      artwork: deezerArtwork(row),
      pageUrl: String(row.link || ("https://www.deezer.com/album/" + id))
    });
  }
  return out;
}

async function fetchDeezerTrack(context, id) {
  var data = await deezerGet(context, "/track/" + encodeURIComponent(id));
  if (!data || String(data.id || "") !== String(id)) return null;
  return data;
}

async function fetchDeezerAlbum(context, id) {
  var album = await deezerGet(context, "/album/" + encodeURIComponent(id));
  if (!album || String(album.id || "") !== String(id)) return null;
  var tracks = album.tracks && Array.isArray(album.tracks.data) ? album.tracks.data : [];
  var list = await deezerGet(context, "/album/" + encodeURIComponent(id) + "/tracks?limit=100");
  if (list && Array.isArray(list.data) && list.data.length > 0) tracks = list.data;
  return { album: album, tracks: tracks };
}

// ---------- Deezer account session and full FLAC stream ----------

function deezerCacheKey(submissionId, index, chunk) {
  var sub = String(submissionId || "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 48);
  return "ffdl:dz:" + sub + ":" + index + ":" + chunk;
}

// Reads one decrypted chunk from Caye's cache. Returns "" when it is missing.
async function deezerChunkGet(submissionId, index, chunk) {
  try {
    var value = await caye.cache.get({ key: deezerCacheKey(submissionId, index, chunk) });
    if (value && value.kind === "text" && value.text) return String(value.text);
  } catch (error) {}
  return "";
}

// Saves one decrypted chunk (base64 text) in Caye's cache.
async function deezerChunkPut(submissionId, index, chunk, base64) {
  try {
    await caye.cache.set({
      key: deezerCacheKey(submissionId, index, chunk),
      value: { kind: "text", text: base64 },
      ttlSeconds: DZ_CHUNK_TTL
    });
    return true;
  } catch (error) {
    return false;
  }
}

async function deezerFirstMissing(submissionId, index, count) {
  for (var c = 0; c < count; c++) {
    if (!(await deezerChunkGet(submissionId, index, c))) return c;
  }
  return -1;
}

// Reads and normalizes the Deezer account cookie (arl) from the connection settings.
// Accepts the bare value or a copied "arl=..." pair.
async function deezerArl(context) {
  var cfg = (context && context.config) || {};
  if (!cfg.deezerArl) return "";
  var raw = "";
  try {
    raw = String((await caye.secret(cfg.deezerArl)) || "");
  } catch (error) {
    return "";
  }
  raw = raw.trim();
  var match = /(?:^|[;\s])arl=([^;\s]+)/.exec(raw);
  if (match) raw = match[1];
  raw = raw.replace(/^["']+|["']+$/g, "").trim();
  if (raw.length < 16 || raw.length > 1024 || /[\s;,"'\\]/.test(raw)) return "";
  return raw;
}

// Calls one Deezer gw-light method with the account cookie. Returns the parsed reply,
// or null when Deezer did not send JSON.
async function deezerGw(method, args, token, arl) {
  var url = DEEZER_GW_URL + "?api_version=1.0&input=3&method=" + encodeURIComponent(method) +
    "&api_token=" + encodeURIComponent(token || "null");
  var headers = {
    "User-Agent": CHROME_UA,
    "Content-Type": "application/json",
    Accept: "*/*",
    Origin: "https://www.deezer.com",
    Referer: "https://www.deezer.com/"
  };
  if (arl) headers.Cookie = "arl=" + arl;
  var response = await httpCall({ url: url, method: "POST", headers: headers, body: JSON.stringify(args || {}), timeoutMs: 15000 });
  if (response.status === 429) fail("rate-limited", "Deezer asked us to slow down. Try again soon.");
  if (response.status < 200 || response.status >= 300) return null;
  try {
    return JSON.parse(response.body || "{}");
  } catch (error) {
    return null;
  }
}

// Says why a gw-light reply failed: "" when it is fine, "empty" when there was no
// reply, "token" for a stale session token and "error" for other errors.
function deezerGwError(data) {
  if (!data) return "empty";
  var error = data.error;
  if (!error) return "";
  if (Array.isArray(error)) return error.length > 0 ? "error" : "";
  if (typeof error === "object") {
    if (Object.keys(error).length === 0) return "";
    return error.GATEWAY_ERROR || error.VALID_TOKEN_REQUIRED ? "token" : "error";
  }
  return "error";
}

// Opens a Deezer web session with the account cookie and reads the license data.
async function deezerSession(arl) {
  var data = await deezerGw("deezer.getUserData", {}, "null", arl);
  if (deezerGwError(data) !== "") {
    return { ok: false, code: "unavailable", problem: "Deezer did not answer the account check. Try again later." };
  }
  var results = data.results || {};
  var user = results.USER || {};
  var options = user.OPTIONS || {};
  var userId = Number(user.USER_ID) || 0;
  if (!(userId > 0)) return { ok: false, code: "needs-auth", problem: DZ_ARL_PROBLEM };
  return {
    ok: true,
    token: String(results.checkForm || ""),
    licenseToken: String(options.license_token || ""),
    lossless: !!(options.web_lossless || options.mobile_lossless)
  };
}

function deezerGetUrlError(body) {
  var code = 0;
  var message = "";
  if (body) {
    var list = [];
    if (Array.isArray(body.errors)) list = body.errors;
    else if (Array.isArray(body.data) && body.data[0] && Array.isArray(body.data[0].errors)) list = body.data[0].errors;
    if (list.length > 0 && list[0]) {
      code = Number(list[0].code) || 0;
      message = String(list[0].message || "");
    }
  }
  return { code: code, message: message };
}

// Asks media.deezer.com for the FULL FLAC stream of one track.
async function deezerFlacUrl(session, trackToken, track) {
  var name = clean(track && track.title, 80) || "this track";
  var response = await httpCall({
    url: DEEZER_GET_URL,
    method: "POST",
    headers: {
      "User-Agent": CHROME_UA,
      "Content-Type": "application/json",
      Accept: "application/json",
      Origin: "https://www.deezer.com",
      Referer: "https://www.deezer.com/"
    },
    body: JSON.stringify({
      license_token: session.licenseToken,
      media: [{ type: "FULL", formats: [{ cipher: "BF_CBC_STRIPE", format: "FLAC" }] }],
      track_tokens: [trackToken]
    }),
    timeoutMs: 15000
  });
  if (response.status === 429) fail("rate-limited", "Deezer asked us to slow down. Try again soon.");
  var body = null;
  try {
    body = JSON.parse(response.body || "{}");
  } catch (error) {
    body = null;
  }
  var entry = body && Array.isArray(body.data) ? body.data[0] : null;
  var media = entry && Array.isArray(entry.media) ? entry.media[0] : null;
  var url = media && Array.isArray(media.sources) && media.sources[0] ? String(media.sources[0].url || "") : "";
  if (url.indexOf("https://") === 0) return url;
  var err = deezerGetUrlError(body);
  if (err.code === 2002) {
    fail("unavailable", "Deezer does not allow \"" + name + "\" in this country (error 2002).");
  }
  if (err.code === 1002) {
    fail("unavailable", "Deezer did not allow FLAC for \"" + name + "\" (error 1002: the license token has no rights). A Deezer HiFi plan is needed, and the track must be playable in your country.");
  }
  if (err.code) {
    fail("unavailable", "Deezer did not give a FLAC stream for \"" + name + "\" (error " + err.code + (err.message ? ": " + clean(err.message, 120) : "") + ").");
  }
  if (response.status === 401 || response.status === 403) {
    fail("unavailable", "Deezer did not give a FLAC stream for \"" + name + "\" (status " + response.status + "). A Deezer HiFi plan is needed for FLAC.");
  }
  fail("unavailable", "Deezer did not give a FLAC stream for \"" + name + "\"" + (response.status ? " (status " + response.status + ")" : "") + ".");
}

// Resolves a fresh FLAC stream URL and the FLAC size for one Deezer track.
async function deezerResolveTrack(context, job, track) {
  var trackId = String((track && (track.targetId || track.videoId)) || job.targetId || "");
  var name = clean(track && track.title, 80) || "this track";
  if (!/^\d{1,20}$/.test(trackId)) fail("unavailable", "This Deezer track has no valid ID.");
  var arl = await deezerArl(context);
  if (!arl) {
    fail("needs-auth", "Deezer tracks download in full FLAC and need a Deezer account cookie (arl). Add the cookie in the connection settings, then start the download again.");
  }
  var session = await deezerSession(arl);
  if (!session.ok) fail(session.code, session.problem);
  if (!session.lossless || !session.licenseToken) fail("unavailable", DZ_HIFI_PROBLEM);

  // Reads the track page. A stale session token is renewed once.
  var data = null;
  for (var attempt = 0; attempt < 2 && !data; attempt++) {
    var page = await deezerGw("deezer.pageTrack", { SNG_ID: trackId }, session.token, arl);
    var kind = deezerGwError(page);
    if (kind === "" && page && page.results && page.results.DATA) {
      data = page.results.DATA;
      break;
    }
    if (kind === "token" && attempt === 0) {
      var renewed = await deezerSession(arl);
      if (!renewed.ok) fail(renewed.code, renewed.problem);
      session = renewed;
      if (!session.lossless || !session.licenseToken) fail("unavailable", DZ_HIFI_PROBLEM);
      continue;
    }
    if (kind === "empty") fail("unavailable", "Deezer did not answer the track request. Try again later.");
    break;
  }
  if (!data) fail("unavailable", "Deezer did not return \"" + name + "\" for this account. Copy a fresh arl cookie from a signed-in deezer.com tab and try again; the track may also be unavailable on Deezer.");
  var trackToken = String(data.TRACK_TOKEN || "");
  if (!trackToken) fail("unavailable", "Deezer did not give a stream token for \"" + name + "\".");
  var flacSize = Number(data.FILESIZE_FLAC) || 0;
  if (!(flacSize > 0)) {
    fail("unavailable", "Deezer has no FLAC file for \"" + name + "\" on this account. A Deezer HiFi plan is needed for FLAC.");
  }
  if (flacSize > DZ_MAX_BYTES) {
    fail("unavailable", "\"" + name + "\" is " + ((flacSize / 1048576).toFixed(1)) + " MiB in FLAC. Caye stages at most 64 MiB per file for FFmpeg, so this track is too large.");
  }
  var url = await deezerFlacUrl(session, trackToken, track);
  return {
    i: job.index,
    url: url,
    crypt: url.indexOf("/media/") >= 0 || url.indexOf("/mobile/") >= 0,
    size: flacSize,
    count: Math.ceil(flacSize / DZ_CHUNK_BYTES),
    got: 0
  };
}

// Downloads one byte range of the encrypted FLAC stream.
// Returns { ok: true, base64, total, bytes } or { ok: false, expired, status }.
async function deezerFetchChunk(url, start, end) {
  var response = await httpCall({
    url: url,
    headers: {
      "User-Agent": CHROME_UA,
      Accept: "*/*",
      "Accept-Encoding": "identity",
      Range: "bytes=" + start + "-" + end,
      "Cache-Control": "no-cache"
    },
    mode: "base64",
    timeoutMs: 10000
  });
  var status = Number(response.status) || 0;
  if (status === 429) fail("rate-limited", "Deezer asked us to slow down. Try again soon.");
  var expired = status === 401 || status === 403 || status === 404 || status === 410;
  if (status !== 206 && status !== 200) return { ok: false, expired: expired, status: status };
  var base64 = String(response.bodyBase64 || "");
  if (!base64) return { ok: false, expired: false, status: status };
  var bytes = Math.floor(base64.replace(/=+$/, "").length * 3 / 4);
  if (!(bytes > 0) || bytes > DZ_CHUNK_BYTES) return { ok: false, expired: false, status: status };
  if (status === 206) {
    var match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(String((response.headers || {})["content-range"] || "").trim());
    if (!match) return { ok: false, expired: false, status: status };
    if ((parseInt(match[1], 10) || 0) !== start) return { ok: false, expired: false, status: status };
    var total = parseInt(match[3], 10) || 0;
    if (!(total > 0)) return { ok: false, expired: false, status: status };
    return { ok: true, base64: base64, total: total, bytes: bytes };
  }
  // A 200 reply carries the whole file. Accept it only as the first chunk of a small file.
  if (start !== 0) return { ok: false, expired: false, status: status };
  return { ok: true, base64: base64, total: bytes, bytes: bytes };
}

// Stages the cached FLAC chunks as one input handle and runs the ffmpeg-flac-copy tool.
// Returns { status: "moved" } when the track is saved, { status: "wait" } when the step
// stopped or time ran out, or { status: "missing", chunk: n } when a chunk left the cache.
async function deezerStageAndEncode(context, job, track, plan) {
  if (msLeft(context) < DZ_STAGE_MIN_MS) return { status: "wait" };
  var index = job.index;
  var dz = job.dz;
  var sub = job.submissionId;
  var name = clean(track.title, 80) || "this track";

  var missing = await deezerFirstMissing(sub, index, dz.count);
  if (missing >= 0) return { status: "missing", chunk: missing };

  // Cover art first, so a cover problem stops nothing after the staging work.
  var cover = await fetchImageHandle(plan.coverUrl);
  if (!cover && plan.fallbackCoverUrl && plan.fallbackCoverUrl !== plan.coverUrl) cover = await fetchImageHandle(plan.fallbackCoverUrl);
  if (!cover && track.fallbackCover && track.fallbackCover !== plan.fallbackCoverUrl) cover = await fetchImageHandle(track.fallbackCover);
  if (!cover) cover = await defaultCoverHandle();
  if (!cover) fail("unavailable", "Could not fetch the cover art for \"" + name + "\".");
  // A slow cover host must not use up the time that staging, FFmpeg and saving need.
  if (msLeft(context) < 14000) return { status: "wait" };
  // Lyrics first too: the text is kept in the job plan, so a wait for time costs nothing.
  await lyricsForTrack(context, job, track);

  // Stage the decrypted FLAC as one input handle. caye.stage takes at most 1 MiB of
  // base64 text (about 768 KiB of bytes) per call and 64 MiB per handle.
  var stageId = "";
  var handleId = "";
  for (var chunk = 0; chunk < dz.count; chunk++) {
    var b64 = await deezerChunkGet(sub, index, chunk);
    if (!b64) return { status: "missing", chunk: chunk };
    for (var pos = 0; pos < b64.length; pos += DZ_STAGE_B64) {
      if (msLeft(context) < 7000) return { status: "wait" };
      var piece = b64.slice(pos, pos + DZ_STAGE_B64);
      var isLast = chunk === dz.count - 1 && pos + DZ_STAGE_B64 >= b64.length;
      var staged = null;
      try {
        staged = await caye.stage({
          id: stageId || undefined,
          data: piece,
          mediaType: isLast ? "audio/flac" : undefined,
          final: isLast
        });
      } catch (error) {
        fail("unavailable", "Caye could not stage the Deezer FLAC file for \"" + name + "\": " + errorText(error));
      }
      if (staged && staged.id) stageId = String(staged.id);
      if (isLast) {
        var handle = staged && staged.handle ? staged.handle : staged;
        handleId = handle && handle.id ? String(handle.id) : "";
      }
    }
  }
  if (!handleId) fail("unavailable", "Caye did not give an input handle for the Deezer FLAC file.");

  // FFmpeg copies the FLAC stream into a new FLAC file, adds the cover and the tags.
  var run = null;
  try {
    run = await caye.tool.run({
      name: "ffmpeg-flac-copy",
      inputs: { src: handleId, cover: cover.id },
      outputs: { audio: "out.flac" },
      values: richValues(track, cover.codec)
    });
  } catch (error) {
    var message = errorText(error);
    if (!permanentToolError(message)) {
      dz.fail = (dz.fail || 0) + 1;
      if (dz.fail < DZ_TRACK_TRIES) {
        await saveJob(job);
        return { status: "wait" };
      }
    }
    fail("unavailable", "FFmpeg could not run: " + message);
  }
  if (!run || run.exitCode !== 0) fail("unavailable", ffmpegProblem(run));
  var outHandle = run.outputs && run.outputs.audio ? run.outputs.audio : null;
  var outId = "";
  if (typeof outHandle === "string") outId = outHandle;
  else if (outHandle && outHandle.id) outId = String(outHandle.id);
  if (!outId) fail("unavailable", "FFmpeg did not write \"" + track.file + "\".");

  var folder = await ensureDestinationFolder(job.destination);
  if (!folder.ok) fail("unavailable", folder.problem);
  var outPath = joinPath(job.destination, track.file);
  await saveToolOutput(track, outId, outPath);

  var size = 0;
  try {
    var entry = await caye.files.stat({ path: outPath });
    size = Number(entry && entry.size) || 0;
  } catch (error) {}
  job.outputs.push({ path: track.file, size: size, done: true });
  job.bytesDone = (job.bytesDone || 0) + size;
  job.index = job.index + 1;
  job.tries = 0;
  job.dz = null;
  job.dzTries = 0;
  if (job.index >= plan.tracks.length) {
    job.state = "done";
    job.bytesTotal = job.bytesDone;
  }
  await saveJob(job);
  return { status: "moved" };
}

// Runs one Deezer step: resolves the FLAC stream, downloads and decrypts chunks into
// Caye's cache, and, when every chunk is cached and enough time is left, stages the
// FLAC bytes, runs the ffmpeg-flac-copy tool and saves the file.
// Returns true when the track index moved forward.
async function deezerNext(context, job, track, plan) {
  var index = job.index;
  var dz = job.dz && job.dz.i === index ? job.dz : null;
  if (!dz || !dz.url || !(dz.size > 0) || !(dz.count > 0) || dz.size > DZ_MAX_BYTES) {
    if (msLeft(context) < DZ_FETCH_MIN_MS) return false;
    dz = await deezerResolveTrack(context, job, track);
    job.dz = dz;
    await saveJob(job);
  }
  if (dz.got >= dz.count && msLeft(context) < DZ_STAGE_MIN_MS) return false;

  var ks = null;
  var rounds = 0;
  while (true) {
    while (dz.got < dz.count) {
      if (msLeft(context) < DZ_FETCH_MIN_MS) return false;
      if (await deezerChunkGet(job.submissionId, index, dz.got)) {
        dz.got = dz.got + 1;
        await saveJob(job);
        continue;
      }
      if (!ks) {
        ks = bfKeySchedule(deezerBlowfishKey(String(track.targetId || track.videoId || job.targetId || "")));
      }
      var start = dz.got * DZ_CHUNK_BYTES;
      var end = Math.min(dz.size, start + DZ_CHUNK_BYTES) - 1;
      var part = await deezerFetchChunk(dz.url, start, end);
      var bad = !part.ok;
      if (part.ok && part.total !== dz.size) {
        dz.size = part.total;
        dz.count = Math.ceil(part.total / DZ_CHUNK_BYTES);
        if (dz.count <= 0 || dz.size > DZ_MAX_BYTES) {
          fail("unavailable", "Deezer sent an unexpected size for \"" + (clean(track.title, 80) || "this track") + "\".");
        }
      }
      if (part.ok) {
        var want = Math.min(DZ_CHUNK_BYTES, dz.size - start);
        if (part.bytes !== want) bad = true;
      }
      if (bad) {
        // The retry counter lives in the job record, so it also counts URL renewals.
        job.dzTries = (Number(job.dzTries) || 0) + 1;
        if (job.dzTries >= DZ_TRACK_TRIES) {
          fail("unavailable", "Deezer did not send the audio for \"" + (clean(track.title, 80) || "this track") + "\" (HTTP " + (part.status || "error") + "). Try again later.");
        }
        if (part.expired) {
          // The stream URL can expire. Get a fresh one and continue.
          job.dz = null;
          await saveJob(job);
          if (msLeft(context) < DZ_FETCH_MIN_MS + 4000) return false;
          return await deezerNext(context, job, track, plan);
        }
        await saveJob(job);
        if (msLeft(context) < DZ_FETCH_MIN_MS + 2000) return false;
        continue;
      }
      // Streams under /media/ or /mobile/ are Blowfish-encrypted (same rule as deemix).
      var audio = dz.crypt === false ? part.base64 : deezerDecryptChunk(ks, part.base64);
      if (!audio) fail("unavailable", "Could not decrypt the Deezer audio for \"" + (clean(track.title, 80) || "this track") + "\".");
      if (!(await deezerChunkPut(job.submissionId, index, dz.got, audio))) {
        fail("unavailable", "Caye could not keep the decrypted Deezer audio in its cache.");
      }
      dz.got = dz.got + 1;
      job.dzTries = 0;
      await saveJob(job);
    }

    rounds++;
    if (rounds > 3) return false;
    var outcome = await deezerStageAndEncode(context, job, track, plan);
    if (outcome.status === "moved") return true;
    if (outcome.status === "wait") return false;
    // A cached chunk left the cache. Download it again.
    dz.got = outcome.chunk;
    await saveJob(job);
    if (msLeft(context) < DZ_FETCH_MIN_MS) return false;
  }
}


// ---------- Audiomack ----------

async function randomHex(bytes) {
  try {
    var random = await caye.crypto.random({ bytes: bytes, output: "hex" });
    return String(random && random.value ? random.value : random);
  } catch (error) {
    var out = "";
    for (var i = 0; i < bytes * 2; i++) out += Math.floor(Math.random() * 16).toString(16);
    return out;
  }
}

function oauthEncode(value) {
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, function (c) {
    return "%" + c.charCodeAt(0).toString(16).toUpperCase();
  });
}

function baseStringUri(url) {
  var text = String(url || "").split("#")[0].split("?")[0];
  var match = /^(https?):\/\/([^\/]+)(\/.*)?$/i.exec(text);
  if (!match) return text;
  var scheme = match[1].toLowerCase();
  var host = match[2].toLowerCase();
  if (scheme === "https" && /:443$/.test(host)) host = host.slice(0, -4);
  if (scheme === "http" && /:80$/.test(host)) host = host.slice(0, -3);
  return scheme + "://" + host + (match[3] || "/");
}

function hmacSha1Base64(keyText, dataText) {
  var mac = caye.crypto.mac(
    "sha1",
    caye.encoding.utf8.encode(keyText),
    caye.encoding.utf8.encode(dataText),
    { output: "base64" }
  );
  if (typeof mac === "string") return mac;
  if (mac && typeof mac.value === "string") return mac.value;
  if (mac && typeof mac.base64 === "string") return mac.base64;
  if (mac && typeof mac.length === "number") {
    try {
      return String(caye.encoding.base64.encode(mac));
    } catch (error) {}
  }
  return String(mac || "");
}

async function audiomackSignedUrl(method, path, query) {
  var url = AUDIOMACK_API_BASE + path;
  var oauth = {
    oauth_consumer_key: AUDIOMACK_CONSUMER_KEY,
    oauth_nonce: await randomHex(12),
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_version: "1.0"
  };
  var all = {};
  var key;
  var source = query || {};
  for (key in source) {
    if (!Object.prototype.hasOwnProperty.call(source, key)) continue;
    var value = source[key];
    if (value === undefined || value === null || value === "" || value === 0 || value === "0") continue;
    all[key] = String(value);
  }
  for (key in oauth) {
    if (Object.prototype.hasOwnProperty.call(oauth, key)) all[key] = String(oauth[key]);
  }
  var pairs = [];
  for (key in all) {
    if (Object.prototype.hasOwnProperty.call(all, key)) pairs.push([oauthEncode(key), oauthEncode(all[key])]);
  }
  pairs.sort(function (a, b) {
    if (a[0] < b[0]) return -1;
    if (a[0] > b[0]) return 1;
    if (a[1] < b[1]) return -1;
    if (a[1] > b[1]) return 1;
    return 0;
  });
  var normalized = "";
  for (var i = 0; i < pairs.length; i++) {
    if (i > 0) normalized += "&";
    normalized += pairs[i][0] + "=" + pairs[i][1];
  }
  var base = String(method || "GET").toUpperCase() + "&" + oauthEncode(baseStringUri(url)) + "&" + oauthEncode(normalized);
  var signingKey = oauthEncode(AUDIOMACK_CONSUMER_SECRET) + "&";
  all.oauth_signature = hmacSha1Base64(signingKey, base);
  var keys = Object.keys(all).sort();
  var parts = [];
  for (var k = 0; k < keys.length; k++) parts.push(oauthEncode(keys[k]) + "=" + oauthEncode(all[keys[k]]));
  return baseStringUri(url) + "?" + parts.join("&");
}

async function audiomackCall(context, method, path, query) {
  var verb = String(method || "GET").toUpperCase();
  var url = await audiomackSignedUrl(verb, path, query);
  var response = await httpCall({
    url: url,
    method: verb,
    headers: {
      Accept: "application/json; charset=utf-8",
      "User-Agent": CHROME_UA,
      Origin: "https://audiomack.com",
      Referer: "https://audiomack.com/"
    },
    timeoutMs: 20000
  });
  if (response.status === 429) fail("rate-limited", "Audiomack asked us to slow down. Try again soon.");
  return response;
}

function unwrapAmObject(data) {
  if (!data) return null;
  if (Array.isArray(data)) return data[0] && typeof data[0] === "object" ? data[0] : null;
  if (typeof data !== "object") return null;
  if (data.results !== undefined && data.results !== null) {
    if (Array.isArray(data.results)) return data.results[0] && typeof data.results[0] === "object" ? data.results[0] : null;
    if (typeof data.results === "object") return data.results;
  }
  return data;
}

function unwrapAmList(data) {
  if (Array.isArray(data)) return data;
  if (data && typeof data === "object") {
    if (Array.isArray(data.results)) return data.results;
    if (Array.isArray(data.data)) return data.data;
    if (Array.isArray(data.music)) return data.music;
    if (Array.isArray(data.tracks)) return data.tracks;
  }
  return [];
}

function amStreamUrl(value) {
  var url = String(value || "").trim();
  if (!url) return "";
  if (url.indexOf("//") === 0) url = "https:" + url;
  if (url.indexOf("https://") !== 0) return "";
  return url;
}

function amPlayUrlFrom(data) {
  if (typeof data === "string") return amStreamUrl(data);
  if (data && typeof data === "object") {
    var keys = ["signedUrl", "signed_url", "streaming_url", "streamUrl", "url"];
    for (var i = 0; i < keys.length; i++) {
      var found = amStreamUrl(data[keys[i]]);
      if (found) return found;
    }
    if (data.results !== undefined && data.results !== null) {
      var nested = amPlayUrlFrom(data.results);
      if (nested) return nested;
    }
  }
  return "";
}

function amErrorDetail(body) {
  var text = String(body || "").trim();
  if (!text) return "";
  try {
    var data = JSON.parse(text);
    return clean(data.message || data.error_description || data.error || data.detail || "", 160);
  } catch (error) {
    return clean(text, 160);
  }
}

function amYear(track) {
  var raw = Number(track && (track.year || track.released || track.release_date || track.original_release_date) || 0);
  if (!(raw > 0)) raw = 0;
  if (raw > 1000000000000) raw = Math.floor(raw / 1000);
  if (raw > 100000000000) raw = Math.floor(raw / 1000);
  if (raw > 0 && raw < 100000000000) {
    var date = new Date(raw * 1000);
    var year = date.getUTCFullYear();
    if (year >= 1900 && year <= 2100) return year;
  }
  var match = /^(19|20)\d{2}/.exec(String((track && (track.released || track.release_date || track.original_release_date)) || ""));
  return match ? parseInt(match[0], 10) : 0;
}

function amIsPlusOnly(track) {
  var audiomod = String(track && track.audiomod || "").toLowerCase();
  return !!(track && (track.plusOnly === true || audiomod === "plus-only" || String(track.premium_user_only || "").toLowerCase() === "yes"));
}

function amTrackPage(track) {
  var uploader = track && track.uploader && typeof track.uploader === "object" ? track.uploader : {};
  var uploaderSlug = clean(track.uploaderSlug || uploader.url_slug || track.uploader_url_slug, 120);
  var urlSlug = clean(track.urlSlug || track.url_slug, 200);
  if (!uploaderSlug || !urlSlug) return "";
  return "https://audiomack.com/" + encodeURIComponent(uploaderSlug) + "/song/" + encodeURIComponent(urlSlug);
}

function amTrackFromRow(row) {
  if (!row || typeof row !== "object") return null;
  var id = String(row.id || "").trim();
  if (!/^\d{1,20}$/.test(id)) return null;
  var title = clean(row.title, 300);
  if (!title) return null;
  var uploader = row.uploader && typeof row.uploader === "object" ? row.uploader : {};
  var artwork = String(row.image || row.image_base || row.artwork || uploader.image || (row.album_details && row.album_details.image) || "").trim();
  if (artwork.indexOf("//") === 0) artwork = "https:" + artwork;
  if (artwork.indexOf("https://") !== 0) artwork = "";
  var durationSeconds = Math.round(Number(row.durationSeconds !== undefined ? row.durationSeconds : row.duration) || 0);
  var preview = !!row.preview && String(row.preview).toLowerCase() !== "0" && String(row.preview).toLowerCase() !== "false";
  if (preview) durationSeconds = PREVIEW_SECONDS;
  return {
    source: "audiomack",
    id: id,
    title: title,
    artist: cleanArtistName(row.artist || uploader.name || ""),
    album: clean(row.album || (row.album_details && row.album_details.title) || "", 300),
    year: amYear(row),
    duration: durationSeconds,
    preview: preview,
    artwork: artwork,
    pageUrl: amTrackPage(row),
    type: String(row.type || "song").toLowerCase(),
    plusOnly: amIsPlusOnly(row),
    geoRestricted: row.geo_restricted === true || String(row.geo_restricted || "").toLowerCase() === "true"
  };
}

async function searchAudiomack(context, text, limit) {
  var response = await audiomackCall(context, "GET", "/search", { q: text, show: "songs", sort: "popular", limit: limit });
  if (response.status < 200 || response.status >= 300) return [];
  var data = null;
  try {
    data = JSON.parse(response.body || "{}");
  } catch (error) {
    return [];
  }
  var rows = unwrapAmList(data);
  var out = [];
  var seen = {};
  for (var i = 0; i < rows.length && out.length < limit; i++) {
    var track = amTrackFromRow(rows[i]);
    if (!track || seen[track.id]) continue;
    if (track.type && track.type !== "song") continue;
    if (track.plusOnly || track.geoRestricted) continue;
    seen[track.id] = true;
    out.push(track);
  }
  out.sort(function (a, b) {
    return (a.preview ? 1 : 0) - (b.preview ? 1 : 0);
  });
  return out;
}

async function fetchAudiomackTrack(context, id) {
  var response = await audiomackCall(context, "GET", "/music/" + encodeURIComponent(id), {});
  if (response.status < 200 || response.status >= 300) return null;
  var data = null;
  try {
    data = JSON.parse(response.body || "null");
  } catch (error) {
    return null;
  }
  var raw = unwrapAmObject(data);
  if (!raw) return null;
  var track = amTrackFromRow(raw);
  if (!track || track.id !== String(id)) return null;
  return track;
}

async function fetchAudiomackPlayUrl(context, id) {
  var attempts = [
    { method: "POST", path: "/music/" + encodeURIComponent(id) + "/play", query: { hq: "true", session: "caye-" + (await randomHex(8)) } },
    { method: "GET", path: "/music/play/" + encodeURIComponent(id), query: { environment: "desktop-web", hq: "true", section: "/search" } }
  ];
  var lastDetail = "";
  for (var i = 0; i < attempts.length; i++) {
    var response = await audiomackCall(context, attempts[i].method, attempts[i].path, attempts[i].query);
    if (response.status < 200 || response.status >= 300) {
      lastDetail = amErrorDetail(response.body);
      continue;
    }
    try {
      var body = JSON.parse(response.body || "null");
      var url = amPlayUrlFrom(body);
      if (url) return url;
    } catch (error) {}
  }
  if (/plus|unauthor|not authorized|premium|restricted/i.test(lastDetail)) {
    fail("unavailable", "Audiomack did not allow playback for this track. It may need Audiomack Plus, or it may be restricted in your region.");
  }
  fail("unavailable", "Audiomack did not return a playable stream for this track." + (lastDetail ? " " + lastDetail : ""));
}

async function amPlaylistHandle(context, id, seconds) {
  var url = await fetchAudiomackPlayUrl(context, id);
  var handle = await directUrlPlaylistHandle(url, seconds);
  if (!handle) fail("unavailable", "Could not prepare the Audiomack audio stream.");
  return handle;
}

// ---------- Search merging and stream dispatch ----------

async function searchYtmTracks(context, text, limit) {
  var rows = await searchSongs(context, text, limit);
  var out = [];
  for (var i = 0; i < rows.length; i++) {
    var row = rows[i];
    out.push({
      source: "ytm",
      id: row.videoId,
      title: row.title,
      artist: row.artist,
      album: row.album,
      year: row.year,
      duration: row.duration,
      preview: false,
      artwork: row.thumbnail,
      pageUrl: "https://music.youtube.com/watch?v=" + row.videoId
    });
  }
  return out;
}

async function searchYtmAlbums(context, text, limit) {
  var rows = await searchAlbums(context, text, limit);
  var out = [];
  for (var i = 0; i < rows.length; i++) {
    var row = rows[i];
    out.push({
      source: "ytm",
      id: row.browseId,
      title: row.title,
      artist: row.artist,
      releaseType: row.releaseType,
      year: row.year,
      artwork: row.thumbnail,
      pageUrl: "https://music.youtube.com/browse/" + row.browseId
    });
  }
  return out;
}

// YouTube Music is the main source. It gets most of every result list (60 percent);
// SoundCloud, Audiomack and Deezer share the rest in equal parts. Deezer gets a share
// only when a Deezer account cookie (arl) is set.
function sourceQuotas(limit, deezerOn) {
  var total = Math.max(1, limit);
  var quotas = { ytm: total, soundcloud: 0, audiomack: 0, deezer: 0 };
  if (total < 4) return quotas;
  var ytm = Math.max(1, Math.ceil(total * 0.6));
  var rest = total - ytm;
  if (rest < 3) return quotas;
  quotas.ytm = ytm;
  if (deezerOn) {
    quotas.soundcloud = Math.ceil(rest / 3);
    quotas.audiomack = Math.ceil(rest / 3);
    quotas.deezer = rest - quotas.soundcloud - quotas.audiomack;
    if (quotas.deezer < 1) {
      quotas.deezer = 1;
      if (quotas.soundcloud >= quotas.audiomack && quotas.soundcloud > 1) quotas.soundcloud--;
      else quotas.audiomack--;
    }
  } else {
    quotas.soundcloud = Math.ceil(rest / 2);
    quotas.audiomack = rest - quotas.soundcloud;
  }
  return quotas;
}

function sourceCap(quotas, name, fallback) {
  if (quotas && typeof quotas[name] === "number") return quotas[name];
  return fallback;
}

function mergeTrackLists(lists, limit, quotas) {
  var merged = [];
  var used = {};
  var rounds = 0;
  var s;
  for (s = 0; s < SOURCE_ORDER.length; s++) {
    var name = SOURCE_ORDER[s];
    var cap = sourceCap(quotas, name, limit);
    var have = lists[name] ? lists[name].length : 0;
    var count = Math.min(cap, have);
    if (count > rounds) rounds = count;
  }
  for (var round = 0; round < rounds && merged.length < limit; round++) {
    for (s = 0; s < SOURCE_ORDER.length && merged.length < limit; s++) {
      var source = SOURCE_ORDER[s];
      var list = lists[source] || [];
      var limitForSource = sourceCap(quotas, source, limit);
      if (round >= limitForSource || round >= list.length) continue;
      var key = source + ":" + list[round].id;
      if (used[key]) continue;
      used[key] = true;
      merged.push(list[round]);
    }
  }
  // When a source has fewer results than its share, the other sources fill the list.
  for (s = 0; s < SOURCE_ORDER.length && merged.length < limit; s++) {
    var restSource = SOURCE_ORDER[s];
    var rest = lists[restSource] || [];
    for (var i = 0; i < rest.length && merged.length < limit; i++) {
      var restKey = restSource + ":" + rest[i].id;
      if (used[restKey]) continue;
      used[restKey] = true;
      merged.push(rest[i]);
    }
  }
  return merged.slice(0, limit);
}

async function searchAllTracks(context, text, limit) {
  var deezerOn = !!(await deezerArl(context));
  var quotas = sourceQuotas(limit, deezerOn);
  var jobs = [
    { source: "ytm", run: function () { return searchYtmTracks(context, text, limit); } }
  ];
  if (quotas.soundcloud > 0) jobs.push({ source: "soundcloud", run: function () { return searchSoundCloud(context, text, limit); } });
  if (quotas.audiomack > 0) jobs.push({ source: "audiomack", run: function () { return searchAudiomack(context, text, limit); } });
  if (deezerOn && quotas.deezer > 0) jobs.push({ source: "deezer", run: function () { return searchDeezer(context, text, limit); } });
  var results = await Promise.all(jobs.map(function (job) {
    return job.run().then(function (items) {
      return { source: job.source, items: Array.isArray(items) ? items : [], error: null };
    }, function (error) {
      return { source: job.source, items: [], error: error };
    });
  }));
  var lists = {};
  var errors = [];
  for (var i = 0; i < results.length; i++) {
    lists[results[i].source] = results[i].items;
    if (results[i].error) errors.push(results[i].error);
  }
  return { items: mergeTrackLists(lists, limit, quotas), errors: errors };
}

async function searchAllAlbums(context, text, limit) {
  var deezerOn = !!(await deezerArl(context));
  var ytmQuota = deezerOn ? Math.max(1, Math.ceil(limit * 0.75)) : limit;
  var deezerQuota = deezerOn ? Math.max(1, limit - ytmQuota) : 0;
  var albumJobs = [
    searchYtmAlbums(context, text, limit).then(function (items) {
      return { source: "ytm", items: Array.isArray(items) ? items : [], error: null };
    }, function (error) {
      return { source: "ytm", items: [], error: error };
    })
  ];
  if (deezerOn) {
    albumJobs.push(searchDeezerAlbums(context, text, limit).then(function (items) {
      return { source: "deezer", items: Array.isArray(items) ? items : [], error: null };
    }, function (error) {
      return { source: "deezer", items: [], error: error };
    }));
  }
  var results = await Promise.all(albumJobs);
  var lists = {};
  var errors = [];
  for (var i = 0; i < results.length; i++) {
    lists[results[i].source] = results[i].items;
    if (results[i].error) errors.push(results[i].error);
  }
  var ytmList = lists.ytm || [];
  var deezerList = lists.deezer || [];
  var merged = [];
  var used = {};
  var rounds = Math.max(
    Math.min(ytmQuota, ytmList.length),
    Math.min(deezerQuota, deezerList.length)
  );
  for (var round = 0; round < rounds && merged.length < limit; round++) {
    if (round < ytmQuota && round < ytmList.length) {
      merged.push(ytmList[round]);
      used["ytm:" + ytmList[round].id] = true;
    }
    if (merged.length < limit && round < deezerQuota && round < deezerList.length) {
      merged.push(deezerList[round]);
      used["deezer:" + deezerList[round].id] = true;
    }
  }
  var rest = ytmList.concat(deezerList);
  for (var r = 0; r < rest.length && merged.length < limit; r++) {
    var key = rest[r].source + ":" + rest[r].id;
    if (used[key]) continue;
    used[key] = true;
    merged.push(rest[r]);
  }
  return { items: merged.slice(0, limit), errors: errors };
}

async function trackPlaylistHandle(context, job, track) {
  var source = normalizeSource((track && track.source) || (job && job.source));
  var targetId = String((track && (track.targetId || track.videoId)) || (job && job.targetId) || "");
  if (source === "soundcloud") return await scPlaylistHandle(context, targetId);
  if (source === "audiomack") return await amPlaylistHandle(context, targetId, Number(track && track.duration) || 0);
  return await audioPlaylistHandle(context, targetId);
}

// ---------- Text matching ----------

function normText(value) {
  var s = String(value === undefined || value === null ? "" : value);
  try {
    s = s.normalize("NFKD");
  } catch (error) {}
  s = s.replace(/[\u0300-\u036f]/g, "");
  s = s.toLowerCase();
  s = s.replace(/\((?:feat\.?|ft\.?|featuring|with|from)[^)]*\)/g, " ");
  s = s.replace(/\[(?:feat\.?|ft\.?|featuring|with|from)[^\]]*\]/g, " ");
  s = s.replace(/&/g, " and ");
  s = s.replace(/[^a-z0-9]+/g, " ").trim();
  return s;
}

function stripFeaturing(value) {
  return String(value === undefined || value === null ? "" : value)
    .replace(/\s*[(\[]\s*(?:feat\.?|ft\.?|featuring|with)\b[^)\]]*[)\]]/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

function firstArtist(value) {
  return String(value || "").split(/\s*(?:,|;|&|\bfeat\.?\b|\bft\.?\b|\bwith\b|\bx\b)\s*/i)[0].trim();
}

// Dice score over word tokens: 1 means the same words, 0 means no shared words.
function titleSim(a, b) {
  var ta = normText(a).split(" ").filter(Boolean);
  var tb = normText(b).split(" ").filter(Boolean);
  if (ta.length === 0 || tb.length === 0) return 0;
  var map = {};
  var i;
  for (i = 0; i < tb.length; i++) map[tb[i]] = (map[tb[i]] || 0) + 1;
  var common = 0;
  for (i = 0; i < ta.length; i++) {
    if (map[ta[i]] > 0) {
      common++;
      map[ta[i]]--;
    }
  }
  return (2 * common) / (ta.length + tb.length);
}

function escQuery(value) {
  return String(value || "").replace(/["\\]/g, " ").replace(/\s+/g, " ").trim();
}

// ---------- MusicBrainz ----------

var mbLastAt = 0;

// MusicBrainz allows about one request per second. Retries a busy reply.
async function mbGet(context, url) {
  for (var attempt = 0; attempt < 3; attempt++) {
    var wait = 1150 - (Date.now() - mbLastAt);
    if (wait > 0) await sleep(wait);
    var response = await httpCall({
      url: url,
      headers: { "User-Agent": MB_UA, Accept: "application/json" },
      timeoutMs: 15000
    });
    mbLastAt = Date.now();
    if (response.status === 503 || response.status === 429) {
      await sleep(1300);
      continue;
    }
    if (response.status === 404) return null;
    if (response.status < 200 || response.status >= 300) return null;
    try {
      return JSON.parse(response.body || "{}");
    } catch (error) {
      return null;
    }
  }
  return null;
}

function mbArtistCredit(list) {
  if (!Array.isArray(list)) return "";
  var out = "";
  for (var i = 0; i < list.length; i++) {
    var entry = list[i] || {};
    var name = entry.name || (entry.artist && entry.artist.name) || "";
    out += String(name) + String(entry.joinphrase || "");
  }
  return clean(out, 300);
}

function mbArtistId(entity) {
  var list = entity && Array.isArray(entity["artist-credit"]) ? entity["artist-credit"] : [];
  for (var i = 0; i < list.length; i++) {
    var entry = list[i] || {};
    if (entry.artist && entry.artist.id) return String(entry.artist.id);
  }
  return "";
}

async function mbSearchRecording(context, title, artist) {
  var name = escQuery(stripFeaturing(title));
  if (!name) return null;
  var by = escQuery(firstArtist(stripFeaturing(artist)));
  var queries = [];
  queries.push("recording:\"" + name + "\"" + (by ? " AND artist:\"" + by + "\"" : ""));
  if (by) queries.push("recording:\"" + name + "\"");
  for (var q = 0; q < queries.length; q++) {
    var raw = await mbGet(context, "https://musicbrainz.org/ws/2/recording?query=" + encodeURIComponent(queries[q]) + "&fmt=json&limit=5");
    var list = raw && Array.isArray(raw.recordings) ? raw.recordings : [];
    var best = null;
    var bestRank = 0;
    for (var i = 0; i < list.length; i++) {
      var rec = list[i] || {};
      var sim = titleSim(title, rec.title);
      var score = Number(rec.score) || 0;
      if (sim < 0.45) continue;
      // Do not take a recording from a different artist, even when the title is the same.
      if (by && titleSim(by, mbArtistCredit(rec["artist-credit"])) < 0.5) continue;
      var rank = score + 25 * sim + (sim >= 0.95 ? 10 : 0);
      if (by) rank += 8;
      if (rank > bestRank) {
        bestRank = rank;
        best = rec;
      }
    }
    if (best) return best;
    if (raw) return null;
  }
  return null;
}

function releaseRank(album, artist, preferTracks, r) {
  var rank = (Number(r.score) || 0) + 45 * titleSim(album, r.title);
  var status = String(r.status || "");
  if (/official/i.test(status)) rank += 25;
  else if (/bootleg/i.test(status)) rank -= 40;
  else if (/promotion/i.test(status)) rank += 5;
  var group = r["release-group"] || {};
  var primary = String(group["primary-type"] || "");
  var secondary = (group["secondary-types"] || []).join(" ");
  if (/album/i.test(primary)) rank += 10;
  if (/compilation/i.test(secondary)) rank -= 5;
  if (/live/i.test(secondary)) rank -= 12;
  if (/bootleg/i.test(secondary)) rank -= 25;
  var count = Number(r["track-count"]);
  if (preferTracks && count > 0) {
    var diff = Math.abs(count - preferTracks);
    if (diff === 0) rank += 20;
    else if (diff <= 2) rank += 8;
    else if (diff > 6) rank -= 12;
  }
  if (artist && titleSim(artist, mbArtistCredit(r["artist-credit"])) >= 0.6) rank += 10;
  return rank;
}

function pickRecordingRelease(rec, album, artist) {
  var releases = rec && Array.isArray(rec.releases) ? rec.releases : [];
  var best = null;
  var bestRank = 0;
  for (var i = 0; i < releases.length; i++) {
    var r = releases[i] || {};
    if (!r.id) continue;
    var group = r["release-group"] || {};
    var secondary = (group["secondary-types"] || []).join(" ");
    var rank = 1;
    if (/official/i.test(String(r.status || ""))) rank += 10;
    if (/bootleg/i.test(String(r.status || "")) || /bootleg/i.test(secondary)) rank -= 20;
    if (/album/i.test(String(group["primary-type"] || ""))) rank += 6;
    if (/live/i.test(secondary)) rank -= 6;
    if (album) rank += 30 * titleSim(album, r.title);
    if (artist && titleSim(artist, mbArtistCredit(r["artist-credit"])) >= 0.6) rank += 5;
    if (rank > bestRank) {
      bestRank = rank;
      best = r;
    }
  }
  return best;
}

async function mbSearchRelease(context, album, artist, preferTracks) {
  var name = escQuery(stripFeaturing(album));
  if (!name) return null;
  var by = escQuery(firstArtist(stripFeaturing(artist)));
  var query = "release:\"" + name + "\"" + (by ? " AND artist:\"" + by + "\"" : "");
  var raw = await mbGet(context, "https://musicbrainz.org/ws/2/release?query=" + encodeURIComponent(query) + "&fmt=json&limit=6");
  var list = raw && Array.isArray(raw.releases) ? raw.releases : [];
  var best = null;
  var bestRank = 0;
  for (var i = 0; i < list.length; i++) {
    var r = list[i] || {};
    if (!r.id) continue;
    if (titleSim(album, r.title) < 0.4) continue;
    if (by && titleSim(artist, mbArtistCredit(r["artist-credit"])) < 0.5) continue;
    var rank = releaseRank(album, artist, preferTracks, r);
    if (rank > bestRank) {
      bestRank = rank;
      best = r;
    }
  }
  return best;
}

async function mbRelease(context, releaseId) {
  if (!releaseId) return null;
  var inc = "artist-credits+labels+recordings+release-groups+genres+tags+isrcs";
  return await mbGet(context, "https://musicbrainz.org/ws/2/release/" + encodeURIComponent(releaseId) + "?inc=" + inc + "&fmt=json");
}

function releaseExtras(release) {
  var genre = "";
  var genres = release.genres || [];
  if (genres.length > 0 && genres[0].name) genre = String(genres[0].name);
  if (!genre) {
    var tags = (release.tags || []).slice();
    tags.sort(function (a, b) {
      return (Number(b.count) || 0) - (Number(a.count) || 0);
    });
    if (tags.length > 0 && tags[0].name) genre = String(tags[0].name);
  }
  var label = "";
  var catno = "";
  var infos = release["label-info"] || [];
  for (var i = 0; i < infos.length; i++) {
    var info = infos[i] || {};
    var name = info.label && info.label.name ? String(info.label.name) : "";
    if (!label && name && name.toLowerCase() !== "[none]") label = name;
    var number = info["catalog-number"] ? String(info["catalog-number"]) : "";
    if (!catno && number && number.toLowerCase() !== "[none]") catno = number;
    if (label && catno) break;
  }
  return {
    genre: clean(genre, 80),
    label: clean(label, 120),
    catno: clean(catno, 60),
    date: String(release.date || "")
  };
}

// Finds one track inside a MusicBrainz release (full lookup reply).
function mbTrackFromRelease(release, target) {
  var media = release && Array.isArray(release.media) ? release.media : [];
  var wantNo = target.trackNo || 0;
  var best = null;
  var bestRank = 0;
  for (var mi = 0; mi < media.length; mi++) {
    var m = media[mi] || {};
    var disc = parseInt(m.position, 10) || (mi + 1);
    var list = m.tracks || [];
    for (var ti = 0; ti < list.length; ti++) {
      var t = list[ti] || {};
      var rec = t.recording || {};
      var sim = titleSim(target.title, t.title);
      var rank = 0;
      if (target.recordingId && rec.id === target.recordingId) rank += 100;
      if (sim >= 0.45) rank += sim * 50;
      var no = parseInt(t.number, 10) || 0;
      if (wantNo > 0 && no === wantNo) rank += 18;
      else if (wantNo > 0 && Math.abs(no - wantNo) === 1) rank += 4;
      if (target.discNo && disc === target.discNo) rank += 5;
      if (rank > bestRank) {
        bestRank = rank;
        best = { track: t, media: m, disc: disc, discTotal: media.length };
      }
    }
  }
  if (!best || bestRank < 35) return null;
  var track = best.track;
  var recording = track.recording || {};
  var medium = best.media;
  return {
    title: clean(track.title || release.title, 300),
    artist: mbArtistCredit(track["artist-credit"]) || mbArtistCredit(release["artist-credit"]),
    album: clean(release.title, 300),
    albumArtist: mbArtistCredit(release["artist-credit"]),
    date: String(release.date || ""),
    trackNo: parseInt(track.number, 10) || 0,
    trackTotal: Number(medium["track-count"]) || (medium.tracks || []).length || 0,
    discNo: best.disc,
    discTotal: best.discTotal,
    isrc: recording.isrcs && recording.isrcs.length > 0 ? String(recording.isrcs[0]) : "",
    mbTrackId: String(recording.id || ""),
    mbAlbumId: String(release.id || ""),
    mbArtistId: mbArtistId(release)
  };
}

// ---------- Discogs ----------

async function discogsToken(context) {
  var cfg = (context && context.config) || {};
  if (!cfg.discogsToken) return "";
  try {
    var value = await caye.secret(cfg.discogsToken);
    return String(value || "").trim();
  } catch (error) {
    return "";
  }
}

async function discogsGet(context, token, url) {
  var response = await httpCall({
    url: url,
    headers: {
      "User-Agent": DISCOGS_UA,
      Authorization: "Discogs token=" + token,
      Accept: "application/json"
    },
    timeoutMs: 15000
  });
  if (response.status < 200 || response.status >= 300) return null;
  try {
    return JSON.parse(response.body || "{}");
  } catch (error) {
    return null;
  }
}

async function discogsFindRelease(context, token, artist, album, title) {
  var q = [stripFeaturing(artist), stripFeaturing(album || title)].filter(Boolean).join(" ").trim();
  if (!q) return null;
  var data = await discogsGet(context, token, "https://api.discogs.com/database/search?q=" + encodeURIComponent(q) + "&type=release&per_page=8");
  var list = data && Array.isArray(data.results) ? data.results : [];
  var want = album || title;
  var best = null;
  var bestRank = 0;
  for (var i = 0; i < list.length; i++) {
    var r = list[i] || {};
    if (!r.id) continue;
    var full = String(r.title || "");
    var parts = full.split(" - ");
    var name = parts.length > 1 ? parts.slice(1).join(" - ") : full;
    var sim = Math.max(titleSim(want, full), titleSim(want, name));
    if (sim < 0.45) continue;
    var rank = sim * 60;
    var formats = Array.isArray(r.format) ? r.format.join(" ") : "";
    if (/file|digital/i.test(formats)) rank += 15;
    else if (/cd/i.test(formats)) rank += 6;
    else if (/vinyl|lp/i.test(formats)) rank -= 5;
    if (rank > bestRank) {
      bestRank = rank;
      best = r;
    }
  }
  if (!best) return null;
  return await discogsGet(context, token, "https://api.discogs.com/releases/" + encodeURIComponent(String(best.id)));
}

function discogsExtras(release) {
  var labels = Array.isArray(release.labels) ? release.labels : [];
  var label = labels.length > 0 && labels[0].name ? String(labels[0].name) : "";
  var catno = labels.length > 0 && labels[0].catno ? String(labels[0].catno) : "";
  if (label.toLowerCase() === "none" || label.toLowerCase() === "[none]") label = "";
  if (catno.toLowerCase() === "none" || catno.toLowerCase() === "[none]") catno = "";
  var styles = Array.isArray(release.styles) ? release.styles : [];
  var genres = Array.isArray(release.genres) ? release.genres : [];
  var year = Number(release.year) || 0;
  var date = release.released ? String(release.released) : (year > 0 ? String(year) : "");
  return {
    title: clean(release.title || "", 300),
    date: date,
    genre: clean(styles.length > 0 ? styles[0] : (genres.length > 0 ? genres[0] : ""), 80),
    label: clean(label, 120),
    catno: clean(catno, 60),
    id: release.id ? String(release.id) : ""
  };
}

function discogsTrack(release, title, trackNo) {
  var list = Array.isArray(release.tracklist) ? release.tracklist : [];
  var best = null;
  var bestRank = 0;
  for (var i = 0; i < list.length; i++) {
    var t = list[i] || {};
    if (t.type_ && String(t.type_).toLowerCase() !== "track") continue;
    var rank = titleSim(title, t.title) * 60;
    var pos = parseInt(String(t.position || "").replace(/[^0-9]/g, ""), 10) || 0;
    if (trackNo > 0 && pos === trackNo) rank += 12;
    if (rank > bestRank) {
      bestRank = rank;
      best = t;
    }
  }
  if (!best || bestRank < 28) return null;
  return {
    title: clean(best.title || "", 300),
    artist: best.artists && best.artists.length > 0 && best.artists[0].name ? String(best.artists[0].name) : ""
  };
}

// ---------- Lyrics (LRCLIB) ----------

var LRCLIB_BASE = "https://lrclib.net";
var LRCLIB_UA = "CayeFFmpegDownload/0.5.0 (https://github.com/shido275/ext4)";
var LYRICS_MAX_CHARS = 8000;

function lyricsMode(config) {
  var key = String((config && config.lyrics) || "off").toLowerCase();
  return key === "plain" || key === "synced" ? key : "off";
}

// Keeps lyrics text tidy: unix line ends, no NUL bytes or trailing spaces, and a
// length cap that cuts at a line break.
function cleanLyrics(text, maxChars) {
  var value = String(text === undefined || text === null ? "" : text);
  value = value.replace(/\r\n?/g, "\n").replace(/\u0000/g, "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  var max = maxChars || LYRICS_MAX_CHARS;
  if (value.length > max) {
    value = value.slice(0, max);
    var cut = value.lastIndexOf("\n");
    if (cut > max * 0.6) value = value.slice(0, cut);
    value = value.trim();
  }
  return value;
}

// Removes LRC time stamps from synced lyrics to get plain text.
function plainFromSynced(synced) {
  var lines = String(synced || "").split(/\n/);
  var out = [];
  for (var i = 0; i < lines.length; i++) {
    if (/^\s*\[[a-zA-Z#]+:[^\]]*\]\s*$/.test(lines[i])) continue;
    var line = lines[i].replace(/^\s*(?:\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\])+\s*/g, "").replace(/\s+$/, "");
    if (line) out.push(line);
  }
  return out.join("\n");
}

// Picks the lyrics text of one LRCLIB record for the chosen mode: "plain" or
// "synced" (LRC time stamps). Falls back to the other kind when one is missing.
function lyricsRecordText(record, mode) {
  if (!record || record.instrumental === true) return "";
  var synced = cleanLyrics(record.syncedLyrics || "");
  var plain = cleanLyrics(record.plainLyrics || "");
  if (!plain && synced) plain = cleanLyrics(plainFromSynced(synced));
  if (mode === "synced") return synced || plain;
  return plain || (synced ? cleanLyrics(plainFromSynced(synced)) : "");
}

// Picks the best LRCLIB search record for a track: same title and artist, with a
// bonus for a length within a few seconds of the track.
function pickLyricsRecord(list, title, artist, duration, mode) {
  if (!Array.isArray(list)) return null;
  var best = null;
  var bestRank = 0;
  for (var i = 0; i < list.length; i++) {
    var record = list[i] || {};
    if (record.instrumental === true) continue;
    if (!lyricsRecordText(record, mode)) continue;
    var nameSim = titleSim(title, record.trackName || record.name || "");
    if (nameSim < 0.6) continue;
    var artistSim = titleSim(artist, record.artistName || "");
    if (artist && artistSim < 0.4) continue;
    var rank = nameSim * 50 + (artist ? artistSim * 20 : 0);
    if (duration > 0 && Number(record.duration) > 0) {
      var diff = Math.abs(Number(record.duration) - duration);
      if (diff <= 2) rank += 30;
      else if (diff <= 5) rank += 12;
      else if (diff > 15) rank -= 25;
    }
    if (mode === "synced" && record.syncedLyrics) rank += 8;
    if (rank > bestRank) {
      bestRank = rank;
      best = record;
    }
  }
  return best;
}

async function lrclibCall(path) {
  return await httpCall({
    url: LRCLIB_BASE + path,
    headers: { "User-Agent": LRCLIB_UA, "X-User-Agent": LRCLIB_UA, Accept: "application/json" },
    timeoutMs: 6000
  });
}

// Looks up lyrics on LRCLIB: first the exact match (/api/get with title, artist,
// album and length), then a search. Returns "" when nothing is found. A lyrics
// problem never stops a download.
async function fetchLyrics(context, track) {
  var mode = lyricsMode(context && context.config);
  if (mode === "off") return "";
  var title = clean(track && track.title, 200);
  var artist = clean(track && (track.artist || track.albumArtist), 200);
  if (!title || !artist) return "";
  var album = clean(track && track.album, 200);
  var duration = Math.round(Number(track && track.duration) || 0);
  if (duration < 1 || duration > 3600) duration = 0;
  var query = "track_name=" + encodeURIComponent(title) + "&artist_name=" + encodeURIComponent(artist);
  if (album) query += "&album_name=" + encodeURIComponent(album);
  if (duration > 0) query += "&duration=" + encodeURIComponent(String(duration));
  try {
    var direct = await lrclibCall("/api/get?" + query);
    if (direct.status === 200) {
      var record = null;
      try {
        record = JSON.parse(direct.body || "{}");
      } catch (error) {
        record = null;
      }
      if (record && record.instrumental === true) return "";
      var text = lyricsRecordText(record, mode);
      if (text) return text;
    } else if (direct.status === 429) {
      return "";
    }
    var search = await lrclibCall("/api/search?track_name=" + encodeURIComponent(title) + "&artist_name=" + encodeURIComponent(artist));
    if (search.status !== 200) return "";
    var list = null;
    try {
      list = JSON.parse(search.body || "[]");
    } catch (error) {
      list = null;
    }
    var best = pickLyricsRecord(list, title, artist, duration, mode);
    return best ? lyricsRecordText(best, mode) : "";
  } catch (error) {
    return "";
  }
}

// Fetches the lyrics of a track once and keeps them in the job plan, so a tool
// retry or a later status call does not ask LRCLIB again.
async function lyricsForTrack(context, job, track) {
  if (lyricsMode(context && context.config) === "off") return "";
  if (typeof track.lyrics === "string") return track.lyrics;
  var text = await fetchLyrics(context, track);
  track.lyrics = text || "";
  if (job) {
    try {
      await saveJob(job);
    } catch (error) {}
  }
  return track.lyrics;
}

// ---------- File names and tags ----------

function sanitizeFileName(value, maxLength) {
  var text = String(value === undefined || value === null ? "" : value);
  text = text.replace(/[\u0000-\u001f\u007f]/g, " ");
  text = text.replace(/[\\\/:*?"<>|]/g, " ");
  text = text.replace(/\s+/g, " ").trim();
  text = text.replace(/[. ]+$/g, "");
  var max = maxLength || 80;
  if (text.length > max) text = text.slice(0, max).trim();
  if (!text) text = "track";
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(text)) text = "_" + text;
  return text;
}

function pad2(value) {
  var n = parseInt(value, 10) || 0;
  return n < 10 ? "0" + n : String(n);
}

// The yt-dlp style file name template from the connection settings ("" when off).
function filenameTemplateOf(context) {
  var cfg = (context && context.config) || {};
  var text = String(cfg.filenameTemplate || "").trim().slice(0, 200);
  // A limit cut inside a token must not leave a piece like "{tit" in file names.
  return text.replace(/\{[a-z_]*$/i, "").trim();
}

// Fills a file name template from track metadata. Tokens: {artist}, {album_artist},
// {title}, {album}, {track} (two digits), {disc} and {year}. Unknown tokens become
// empty text and path separators become spaces. Returns "" for an empty result.
function renderFileName(template, track, ext) {
  var pattern = String(template || "").trim();
  if (!pattern) return "";
  var meta = track || {};
  var year = /^(\d{4})/.exec(String(meta.date || ""));
  var values = {
    artist: cleanArtistName(meta.artist || ""),
    album_artist: cleanArtistName(meta.albumArtist || meta.artist || ""),
    title: clean(meta.title || "", 300),
    album: clean(meta.album || "", 300),
    year: year ? year[1] : "",
    track: parseInt(meta.track, 10) > 0 ? pad2(parseInt(meta.track, 10)) : "",
    disc: parseInt(meta.disc, 10) > 0 ? String(parseInt(meta.disc, 10)) : ""
  };
  var text = pattern.replace(/\{([a-z_]+)\}/gi, function (all, name) {
    var key = String(name).toLowerCase();
    return Object.prototype.hasOwnProperty.call(values, key) ? values[key] : "";
  });
  text = text.replace(/\s+/g, " ").trim();
  if (!text) return "";
  return sanitizeFileName(text, 120) + "." + ext;
}

function buildComment(track) {
  var parts = [];
  if (track.isrc) parts.push("ISRC " + track.isrc);
  var lab = [track.label, track.catno].filter(Boolean).join(" ");
  if (lab) parts.push(lab);
  var mb = [];
  if (track.mbTrackId) mb.push("recording " + track.mbTrackId);
  if (track.mbAlbumId) mb.push("release " + track.mbAlbumId);
  if (track.mbArtistId) mb.push("artist " + track.mbArtistId);
  if (mb.length > 0) parts.push("MusicBrainz " + mb.join(", "));
  if (track.discogsId) parts.push("Discogs release " + track.discogsId);
  return clean(parts.join(" | "), 900);
}

// Values for the MP3 and FLAC tools: 16 values (cover codec, 15 tags).
// The audio playlist, cover art and output travel as handles.
function richValues(track, coverCodec) {
  return {
    t_cover_fmt: coverCodec,
    t_title: "title=" + track.title,
    t_artist: "artist=" + track.artist,
    t_album: "album=" + track.album,
    t_album_artist: "album_artist=" + track.albumArtist,
    t_date: "date=" + track.date,
    t_genre: "genre=" + track.genre,
    t_track: "track=" + track.track,
    t_disc: "disc=" + track.disc,
    t_isrc: "isrc=" + track.isrc,
    t_label: "label=" + track.label,
    t_catalognumber: "catalognumber=" + track.catno,
    t_mb_trackid: "MUSICBRAINZ_TRACKID=" + track.mbTrackId,
    t_mb_albumid: "MUSICBRAINZ_ALBUMID=" + track.mbAlbumId,
    t_mb_artistid: "MUSICBRAINZ_ARTISTID=" + track.mbArtistId,
    t_lyrics: "lyrics=" + String((track && track.lyrics) || "")
  };
}

// Values for the M4A tool: 12 values (cover codec, 11 iTunes tags).
// The audio playlist, cover art and output travel as handles.
function appleValues(track, coverCodec) {
  var copyright = [track.label, track.catno].filter(Boolean).join(" · ");
  return {
    t_cover_fmt: coverCodec,
    t_title: "title=" + track.title,
    t_artist: "artist=" + track.artist,
    t_album: "album=" + track.album,
    t_album_artist: "album_artist=" + track.albumArtist,
    t_date: "date=" + track.date,
    t_genre: "genre=" + track.genre,
    t_track: "track=" + track.track,
    t_disc: "disc=" + track.disc,
    t_comment: "comment=" + buildComment(track),
    t_copyright: "copyright=" + copyright,
    t_lyrics: "lyrics=" + String((track && track.lyrics) || "")
  };
}

// ---------- Metadata plans ----------

function finalTrackMeta(base, mb, mbX, dgX, dgTrack) {
  var title = base.title;
  if (mb && mb.title && titleSim(base.title, mb.title) >= 0.6) title = mb.title;
  // MusicBrainz data applies only when the release has the same artist as the track, and
  // (when the source names an album) a release with the same album title. A busy
  // MusicBrainz reply must never replace the source data with an unrelated release.
  var mbArtistOk = !!(mb && mb.artist && (!base.artist || titleSim(base.artist, mb.artist) >= 0.5));
  var mbAlbumOk = !!(mbArtistOk && mb.album && (!base.album || titleSim(base.album, mb.album) >= 0.5));
  var artist = (mbArtistOk && mb.artist) || base.artist || (dgTrack && dgTrack.artist) || "";
  var album = (mbAlbumOk && mb.album) || base.album || (mbArtistOk && mb.album) || "";
  var albumArtist = (mbAlbumOk && mb.albumArtist) || base.albumArtist || base.artist || (mbArtistOk && mb.albumArtist) || "";
  var date = (mbAlbumOk && mb.date) || (mbAlbumOk && mbX && mbX.date) || (dgX && dgX.date) || (base.year > 0 ? String(base.year) : "");
  var genre = (mbAlbumOk && mbX && mbX.genre) || (dgX && dgX.genre) || "";
  var label = (mbAlbumOk && mbX && mbX.label) || (dgX && dgX.label) || "";
  var catno = (mbAlbumOk && mbX && mbX.catno) || (dgX && dgX.catno) || "";
  var trackNo = mbAlbumOk ? mb.trackNo : (base.trackNo || 0);
  var trackTotal = mbAlbumOk ? mb.trackTotal : (base.trackTotal || 0);
  var discNo = mbAlbumOk ? mb.discNo : (base.discNo || 0);
  var discTotal = mbAlbumOk ? mb.discTotal : (base.discTotal || 0);
  return {
    source: base.source || "ytm",
    targetId: base.targetId || base.videoId || "",
    videoId: base.videoId || "",
    preview: !!base.preview,
    file: base.file,
    duration: base.duration || 0,
    title: clean(title || base.title, 300),
    artist: clean(artist, 300),
    album: clean(album, 300),
    albumArtist: clean(albumArtist, 300),
    date: clean(date, 30),
    genre: clean(genre, 80),
    track: trackNo > 0 ? String(trackNo) + (trackTotal > 0 ? "/" + trackTotal : "") : "",
    disc: discNo > 0 ? String(discNo) + (discTotal > 0 ? "/" + discTotal : "") : "",
    isrc: clean(mbArtistOk && mb.isrc ? mb.isrc : "", 30),
    label: clean(label, 120),
    catno: clean(catno, 60),
    mbTrackId: mbArtistOk && mb.mbTrackId ? mb.mbTrackId : "",
    mbAlbumId: mbAlbumOk && mb.mbAlbumId ? mb.mbAlbumId : "",
    mbArtistId: mbArtistOk && mb.mbArtistId ? mb.mbArtistId : "",
    discogsId: dgX && dgX.id ? dgX.id : "",
    fallbackCover: base.fallbackCover || ""
  };
}

function uniqueName(name, used) {
  var base = name;
  var dot = name.lastIndexOf(".");
  var stem = dot > 0 ? name.slice(0, dot) : name;
  var ext = dot > 0 ? name.slice(dot) : "";
  var counter = 2;
  while (used[name.toLowerCase()]) {
    name = stem + " (" + counter + ")" + ext;
    counter++;
  }
  used[name.toLowerCase()] = true;
  return name;
}

function coverArtUrl(releaseId) {
  if (!releaseId) return "";
  return "https://coverartarchive.org/release/" + encodeURIComponent(releaseId) + "/front-500";
}

function thumbUrl(videoId) {
  return "https://i.ytimg.com/vi/" + encodeURIComponent(videoId) + "/hqdefault.jpg";
}

// Reads the base track details from the download's source. Each source returns the same
// shape: title, artist, album, year, duration, preview and artwork.
async function planBaseTrack(context, job, hints) {
  var source = normalizeSource(job.source);
  var id = String(job.targetId || "");
  if (source === "deezer") {
    var deezer = await fetchDeezerTrack(context, id);
    if (!deezer) fail("not-found", "Deezer did not find this track.");
    var dz = trimDeezerTrack(deezer);
    if (!dz) fail("not-found", "Deezer did not find this track.");
    return {
      title: dz.title,
      artist: dz.artist,
      album: dz.album || clean(hints.al, 300),
      year: dz.year || (parseInt(hints.y, 10) || 0),
      duration: dz.duration || (parseInt(hints.d, 10) || 0),
      preview: false,
      artwork: dz.artwork || ""
    };
  }
  if (source === "soundcloud") {
    var sc = await fetchSoundCloudTrack(context, id);
    if (!sc) fail("not-found", "SoundCloud did not find this track.");
    if (!scPickTranscoding(sc)) fail("unavailable", "SoundCloud protects this track, so it cannot be downloaded.");
    var preview = scTrackPreview(sc);
    var fullDuration = Math.max(1, Math.round((Number(sc.duration) || 0) / 1000));
    var year = 0;
    var match = /^(\d{4})/.exec(String(sc.created_at || ""));
    if (match) year = parseInt(match[1], 10) || 0;
    var user = sc.user || {};
    return {
      title: clean(sc.title, 300) || clean(hints.t, 300),
      artist: cleanArtistName(user.username || user.full_name || "") || clean(hints.a, 300),
      album: clean(sc.publisher_metadata && sc.publisher_metadata.album_title ? sc.publisher_metadata.album_title : hints.al, 300),
      year: year || (parseInt(hints.y, 10) || 0),
      duration: preview ? PREVIEW_SECONDS : (fullDuration || (parseInt(hints.d, 10) || 0)),
      preview: preview,
      artwork: scUpgradeArtwork(sc.artwork_url || user.avatar_url || "")
    };
  }
  if (source === "audiomack") {
    var am = await fetchAudiomackTrack(context, id);
    if (!am) fail("not-found", "Audiomack did not find this track.");
    if (am.plusOnly) fail("unavailable", "This track needs Audiomack Plus, so Caye cannot download it.");
    return {
      title: am.title || clean(hints.t, 300),
      artist: am.artist || clean(hints.a, 300),
      album: am.album || clean(hints.al, 300),
      year: am.year || (parseInt(hints.y, 10) || 0),
      duration: am.preview ? PREVIEW_SECONDS : (am.duration || (parseInt(hints.d, 10) || 0)),
      preview: am.preview,
      artwork: am.artwork || ""
    };
  }
  // YouTube Music
  var videoId = id;
  var info = await songInfo(context, videoId);
  var title = (info && info.title) || clean(hints.t, 300);
  var artist = (info && info.artist) || clean(hints.a, 300);
  var runtime = (info && info.runtime) || (parseInt(hints.d, 10) || 0);
  var album = clean(hints.al, 300);
  var artwork = (info && info.artwork) || "";
  if (!title || !album) {
    try {
      var query = (artist + " " + title).trim() || title || clean(hints.t, 200);
      if (query) {
        var rows = await searchSongs(context, query, 8);
        var hit = null;
        for (var i = 0; i < rows.length; i++) {
          if (rows[i].videoId === videoId) { hit = rows[i]; break; }
        }
        if (!hit && !title && rows.length > 0) hit = rows[0];
        if (hit) {
          if (!title) title = hit.title;
          if (!artist) artist = hit.artist;
          if (!album) album = hit.album;
          if (!runtime) runtime = hit.duration;
          if (!artwork) artwork = hit.thumbnail;
        }
      }
    } catch (error) {}
  }
  if (!title) fail("not-found", "Could not read the details for this YouTube Music track.");
  return {
    title: title,
    artist: artist,
    album: album,
    year: parseInt(hints.y, 10) || 0,
    duration: runtime,
    preview: false,
    artwork: artwork
  };
}

async function planTrack(context, job, format, token) {
  var source = normalizeSource(job.source);
  var hints = job.hints || {};
  var base = await planBaseTrack(context, job, hints);
  var title = base.title;
  var artist = base.artist;
  var album = base.album;

  // MusicBrainz: first the recording, then its release.
  var mb = null;
  var mbX = null;
  var release = null;
  try {
    var recording = await mbSearchRecording(context, title, artist);
    var picked = null;
    if (album) picked = await mbSearchRelease(context, album, artist, 0);
    if (!picked && recording) picked = pickRecordingRelease(recording, album, artist);
    if (!picked && recording) picked = pickRecordingRelease(recording, "", artist);
    if (!picked && album) picked = await mbSearchRelease(context, title, artist, 0);
    if (picked && picked.id) release = await mbRelease(context, picked.id);
    if (release) {
      mbX = releaseExtras(release);
      mb = mbTrackFromRelease(release, {
        recordingId: recording && recording.id ? recording.id : "",
        title: title,
        trackNo: 0,
        discNo: 0
      });
    }
  } catch (error) {}

  // Discogs (only with a token).
  var dgX = null;
  var dgTrack = null;
  if (token) {
    try {
      var dgRelease = await discogsFindRelease(context, token, artist, (release && release.title) || album, title);
      if (dgRelease) {
        dgX = discogsExtras(dgRelease);
        dgTrack = discogsTrack(dgRelease, title, mb ? mb.trackNo : 0);
      }
    } catch (error) {}
  }

  var baseMeta = {
    source: source,
    targetId: String(job.targetId || ""),
    videoId: source === "ytm" ? String(job.targetId || "") : "",
    file: "",
    duration: base.duration || 0,
    title: title,
    artist: artist,
    album: album || (dgX && dgX.title) || "",
    albumArtist: artist,
    year: base.year || 0,
    trackNo: 0,
    trackTotal: 0,
    discNo: 0,
    discTotal: 0,
    preview: !!base.preview,
    fallbackCover: base.artwork || (source === "ytm" ? thumbUrl(job.targetId) : "")
  };
  var meta = finalTrackMeta(baseMeta, mb, mbX, dgX, dgTrack);
  var fileArtist = sanitizeFileName(firstArtist(meta.artist) || meta.artist || "Track", 40);
  var fileTitle = sanitizeFileName(meta.title, 70);
  var template = filenameTemplateOf(context);
  var templated = template ? renderFileName(template, meta, format.ext) : "";
  meta.file = uniqueName(templated || (fileArtist + " - " + fileTitle + "." + format.ext), {});
  meta.estimate = Math.max(4000, Math.round((meta.duration > 0 ? meta.duration : 210) * format.bytesPerSecond));
  return {
    coverUrl: coverArtUrl(release && release.id ? release.id : ""),
    fallbackCoverUrl: baseMeta.fallbackCover,
    tracks: [meta]
  };
}

// Finds MusicBrainz and Discogs metadata for an album once, for every track in it.
async function albumMetadata(context, token, albumTitle, albumArtist, total) {
  var release = null;
  var mbX = null;
  try {
    var picked = await mbSearchRelease(context, albumTitle, albumArtist, total);
    if (picked && picked.id) release = await mbRelease(context, picked.id);
    if (release) mbX = releaseExtras(release);
  } catch (error) {}
  var dgRelease = null;
  var dgX = null;
  if (token) {
    try {
      dgRelease = await discogsFindRelease(context, token, albumArtist, albumTitle, albumTitle);
      if (dgRelease) dgX = discogsExtras(dgRelease);
    } catch (error) {}
  }
  return { release: release, mbX: mbX, dgRelease: dgRelease, dgX: dgX };
}

async function planAlbum(context, job, format, token) {
  var source = normalizeSource(job.source);
  if (source === "deezer") return await planDeezerAlbum(context, job, format, token);
  if (source !== "ytm") fail("not-supported", "This source does not offer album downloads.");
  var hints = job.hints || {};
  var album = await browseAlbum(context, job.targetId);
  if (!album.tracks || album.tracks.length === 0) {
    fail("not-found", "This album has no playable tracks on YouTube Music.");
  }
  var albumTitle = album.title || clean(hints.t, 300);
  var albumArtist = album.artist || clean(hints.a, 300);
  var albumYear = album.year || (parseInt(hints.y, 10) || 0);
  var total = album.tracks.length;
  var extra = await albumMetadata(context, token, albumTitle, albumArtist, total);
  var release = extra.release;
  var mbX = extra.mbX;
  var dgRelease = extra.dgRelease;
  var dgX = extra.dgX;

  var used = {};
  var template = filenameTemplateOf(context);
  var fallbackCover = album.artwork || album.tracks[0].thumbnail || thumbUrl(album.tracks[0].videoId);
  var tracks = [];
  for (var i = 0; i < album.tracks.length; i++) {
    var t = album.tracks[i];
    var trackNo = i + 1;
    var base = {
      source: "ytm",
      targetId: t.videoId,
      videoId: t.videoId,
      preview: false,
      file: "",
      duration: t.duration,
      title: t.title,
      artist: t.artist || albumArtist,
      album: albumTitle,
      albumArtist: albumArtist,
      year: albumYear,
      trackNo: trackNo,
      trackTotal: total,
      discNo: 1,
      discTotal: 1,
      fallbackCover: t.thumbnail || fallbackCover
    };
    var mb = null;
    if (release) {
      mb = mbTrackFromRelease(release, {
        recordingId: "",
        title: t.title,
        trackNo: trackNo,
        discNo: 0
      });
    }
    var dgTrack = null;
    if (dgRelease) {
      try {
        dgTrack = discogsTrack(dgRelease, t.title, trackNo);
      } catch (error) {}
    }
    var meta = finalTrackMeta(base, mb, mbX, dgX, dgTrack);
    var baseNo = mb && mb.trackNo > 0 ? mb.trackNo : trackNo;
    var fileName = (mb && mb.discTotal > 1 ? String(mb.discNo) + "-" : "") + pad2(baseNo) + " - " + sanitizeFileName(meta.title, 70) + "." + format.ext;
    if (template) fileName = renderFileName(template, meta, format.ext) || fileName;
    meta.file = uniqueName(fileName, used);
    meta.estimate = Math.max(4000, Math.round((meta.duration > 0 ? meta.duration : 210) * format.bytesPerSecond));
    tracks.push(meta);
  }
  return {
    coverUrl: coverArtUrl(release && release.id ? release.id : ""),
    fallbackCoverUrl: fallbackCover,
    tracks: tracks
  };
}

async function planDeezerAlbum(context, job, format, token) {
  var hints = job.hints || {};
  var data = await fetchDeezerAlbum(context, job.targetId);
  if (!data || !data.tracks || data.tracks.length === 0) {
    fail("not-found", "This album has no tracks on Deezer.");
  }
  var album = data.album;
  var albumTitle = clean(album.title || hints.t, 300);
  var albumArtist = cleanArtistName(album.artist && album.artist.name ? album.artist.name : hints.a);
  var albumYear = deezerYear(album.release_date) || (parseInt(hints.y, 10) || 0);
  var fallbackCover = deezerArtwork(album);
  var rows = [];
  for (var r = 0; r < data.tracks.length; r++) {
    var row = data.tracks[r] || {};
    var rowTitle = clean(row.title || row.title_short || "", 300);
    if (!rowTitle || !row.id) continue;
    rows.push(row);
  }
  var total = rows.length;
  if (total === 0) fail("not-found", "This album has no tracks on Deezer.");
  var extra = await albumMetadata(context, token, albumTitle, albumArtist, total);
  var release = extra.release;
  var mbX = extra.mbX;
  var dgRelease = extra.dgRelease;
  var dgX = extra.dgX;

  var discTotal = 1;
  for (var d = 0; d < rows.length; d++) {
    var dn = parseInt(rows[d].disk_number, 10) || 0;
    if (dn > discTotal) discTotal = dn;
  }
  var used = {};
  var template = filenameTemplateOf(context);
  var tracks = [];
  for (var i = 0; i < rows.length; i++) {
    var t = rows[i];
    var trackNo = parseInt(t.track_position, 10) || (i + 1);
    var discNo = parseInt(t.disk_number, 10) || 1;
    var title = clean(t.title || t.title_short || "", 300);
    var artist = cleanArtistName(t.artist && t.artist.name ? t.artist.name : "") || albumArtist;
    var base = {
      source: "deezer",
      targetId: String(t.id),
      videoId: "",
      preview: false,
      file: "",
      duration: Math.max(1, Math.round(Number(t.duration) || 0)),
      title: title,
      artist: artist,
      album: albumTitle,
      albumArtist: albumArtist,
      year: albumYear,
      trackNo: trackNo,
      trackTotal: total,
      discNo: discNo,
      discTotal: discTotal,
      fallbackCover: fallbackCover
    };
    var mb = null;
    if (release) {
      mb = mbTrackFromRelease(release, {
        recordingId: "",
        title: title,
        trackNo: trackNo,
        discNo: discNo
      });
    }
    var dgTrack = null;
    if (dgRelease) {
      try {
        dgTrack = discogsTrack(dgRelease, title, trackNo);
      } catch (error) {}
    }
    var meta = finalTrackMeta(base, mb, mbX, dgX, dgTrack);
    var baseNo = mb && mb.trackNo > 0 ? mb.trackNo : trackNo;
    var fileName = (mb && mb.discTotal > 1 ? String(mb.discNo) + "-" : "") + pad2(baseNo) + " - " + sanitizeFileName(meta.title, 70) + "." + format.ext;
    if (template) fileName = renderFileName(template, meta, format.ext) || fileName;
    meta.file = uniqueName(fileName, used);
    meta.estimate = Math.max(4000, Math.round((meta.duration > 0 ? meta.duration : 210) * format.bytesPerSecond));
    tracks.push(meta);
  }
  return {
    coverUrl: coverArtUrl(release && release.id ? release.id : ""),
    fallbackCoverUrl: fallbackCover,
    tracks: tracks
  };
}

async function buildPlan(context, job) {
  // Deezer downloads are always full FLAC files.
  if (normalizeSource(job.source) === "deezer") job.format = "flac";
  var format = formatOf({ format: job.format });
  var token = await discogsToken(context);
  var plan = job.kind === "album"
    ? await planAlbum(context, job, format, token)
    : await planTrack(context, job, format, token);
  job.plan = plan;
  var total = 0;
  for (var i = 0; i < plan.tracks.length; i++) total += plan.tracks[i].estimate || 0;
  job.bytesTotal = total;
  job.index = 0;
  job.outputs = [];
  job.bytesDone = 0;
  job.tries = 0;
}

// ---------- Job records ----------

function jobKey(submissionId) {
  return "ffdl:job:" + submissionId;
}

async function loadJob(submissionId) {
  if (!submissionId) return null;
  try {
    var rec = await caye.records.get({ key: jobKey(submissionId) });
    var value = rec && rec.value ? rec.value : rec;
    if (value && value.kind === "text" && value.text) return JSON.parse(value.text);
    return null;
  } catch (error) {
    return null;
  }
}

async function saveJob(job) {
  job.updatedAt = new Date().toISOString();
  await caye.records.set({
    key: jobKey(job.submissionId),
    label: "FFmpeg Download job",
    value: { kind: "text", text: JSON.stringify(job) }
  });
}

function lookupIds(input) {
  var ids = [];
  var sub = clean(input && input.submissionId, 200);
  var ext = clean(input && input.externalId, 240);
  if (sub) ids.push(sub);
  if (ext.indexOf("ffdl-") === 0) ids.push(ext.slice(5));
  else if (ext) ids.push(ext);
  return ids;
}

async function findJob(input) {
  var ids = lookupIds(input);
  for (var i = 0; i < ids.length; i++) {
    var job = await loadJob(ids[i]);
    if (job) return job;
  }
  return null;
}

function jobStateName(job) {
  if (!job) return "unknown";
  if (job.state === "new") return "queued";
  if (job.state === "planning") return "resolving";
  if (job.state === "encoding") return "downloading";
  if (job.state === "done") return "completed";
  if (job.state === "failed") return "failed";
  if (job.state === "cancelled") return "cancelled";
  return "unknown";
}

function controlsFor(job) {
  var state = jobStateName(job);
  if (state === "completed" || state === "failed" || state === "cancelled") {
    return ["deleteFiles", "remove"];
  }
  return ["cancel", "deleteFiles", "remove"];
}

function statusFiles(job) {
  var out = [];
  if (!job.plan || !Array.isArray(job.plan.tracks)) return out;
  var outputs = Array.isArray(job.outputs) ? job.outputs : [];
  var dz = job.dz;
  for (var i = 0; i < job.plan.tracks.length && out.length < 200; i++) {
    var track = job.plan.tracks[i];
    var done = i < job.index && outputs[i];
    var size = done && outputs[i] ? outputs[i].size || 0 : track.estimate || 0;
    if (!done && dz && dz.i === i && dz.size > 0) size = dz.size;
    out.push({
      path: track.file,
      size: size,
      done: !!done
    });
  }
  return out;
}

function buildStatus(job) {
  var state = jobStateName(job);
  var bytesDone = job.bytesDone || 0;
  var bytesTotal = job.bytesTotal || 0;
  var dz = job.dz;
  if (state === "downloading" && dz && dz.i === job.index && dz.size > 0 && job.plan && Array.isArray(job.plan.tracks)) {
    var current = job.plan.tracks[job.index];
    var frac = Math.max(0, Math.min(1, (dz.got || 0) / (dz.count || 1)));
    bytesDone += Math.round(dz.size * frac);
    if (current && current.estimate > 0) bytesTotal = Math.max(0, bytesTotal - current.estimate + dz.size);
  }
  var result = {
    externalId: job.externalId,
    state: state,
    bytesDone: bytesDone,
    supportedControls: controlsFor(job)
  };
  var total = Math.max(bytesTotal, bytesDone);
  if (total > 0) result.bytesTotal = total;
  var files = statusFiles(job);
  if (files.length > 0) result.files = files;
  if (state === "failed") result.problem = job.problem || "The download failed.";
  return result;
}

// ---------- Encoding ----------

function errorText(error) {
  if (!error) return "unknown error";
  if (typeof error === "string") return error;
  if (error.message) return String(error.message);
  if (error.code) return String(error.code);
  try {
    return JSON.stringify(error);
  } catch (e) {
    return String(error);
  }
}

function permanentToolError(message) {
  return /(approv|denied|permission|declared|disabled|unknown tool|not found|no such tool|not allowed)/i.test(message);
}

function ffmpegProblem(run) {
  var log = String((run && run.log) || "");
  var lines = log.split(/\r?\n/);
  var last = "";
  for (var i = 0; i < lines.length; i++) {
    var line = clean(lines[i], 300);
    if (line) last = line;
  }
  if (!last) return "FFmpeg could not encode this track.";
  return "FFmpeg failed: " + last;
}

async function fetchImageHandle(url) {
  if (!url || url.indexOf("https://") !== 0) return null;
  var res = await httpCall({ url: url, mode: "handle", timeoutMs: COVER_TIMEOUT_MS });
  if (!(res && res.status >= 200 && res.status < 300 && res.handle && res.handle.id)) return null;
  // Staged input files have no filename extension, so FFmpeg needs the cover codec.
  // The bundled FFmpeg decodes JPEG and PNG only.
  var type = String((res.headers && res.headers["content-type"]) || (res.handle && res.handle.mediaType) || "").toLowerCase();
  var codec = "";
  if (type.indexOf("image/png") >= 0) codec = "png";
  else if (type.indexOf("image/jpeg") >= 0 || type.indexOf("image/jpg") >= 0) codec = "mjpeg";
  if (!codec) return null;
  return { id: String(res.handle.id), codec: codec };
}

// Returns the packaged default cover as a FFmpeg input handle. It is the last cover choice
// when the release has no cover on Cover Art Archive and the source artwork is not JPEG or PNG.
async function defaultCoverHandle() {
  try {
    var asset = await caye.asset(DEFAULT_COVER_FILE);
    if (asset && asset.id) return { id: String(asset.id), codec: "mjpeg" };
  } catch (error) {}
  return null;
}

// Creates the download folder when it does not exist yet. FFmpeg never writes to a folder
// that Caye has not made, and Caye creates the folder on the first file save.
async function ensureDestinationFolder(destination) {
  var dir = String(destination || "").trim();
  if (!dir) return { ok: false, problem: "The download has no save folder." };
  try {
    var entry = await caye.files.stat({ path: dir });
    if (entry && entry.kind === "folder") return { ok: true };
    if (entry && entry.kind) return { ok: false, problem: "The save path \"" + dir + "\" is not a folder." };
  } catch (error) {}
  try {
    var made = await caye.files.mkdir({ path: dir });
    if (made && made.status === "review") {
      return { ok: false, problem: "Caye did not allow the plugin to create the download folder \"" + dir + "\". Approve write access for the folder, then try again." };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, problem: "Caye could not create the download folder \"" + dir + "\": " + errorText(error) };
  }
}

// Copies the FFmpeg output handle into the download folder in 1 MiB chunks.
async function saveToolOutput(track, handleId, outPath) {
  var offset = 0;
  var first = true;
  var wrote = false;
  for (var guard = 0; guard < 4096; guard++) {
    var chunk = null;
    var readError = null;
    try {
      chunk = await caye.files.read({ handle: handleId, offset: offset, length: 1048576, encoding: "base64" });
    } catch (error) {
      readError = error;
    }
    if (readError) {
      if (wrote) {
        try { await caye.files.remove({ path: outPath }); } catch (removeError) {}
      }
      fail("unavailable", "Caye could not read the FFmpeg output for \"" + track.title + "\": " + errorText(readError));
    }
    var base64 = chunk && chunk.base64 ? String(chunk.base64) : "";
    var size = chunk && typeof chunk.size === "number" ? chunk.size : 0;
    var bytes = Math.floor(base64.replace(/=+$/, "").length * 3 / 4);
    var next = chunk && typeof chunk.next === "number" && chunk.next > offset ? chunk.next : offset + bytes;
    if (base64) {
      var saved = null;
      try {
        saved = await caye.files.write({ path: outPath, base64: base64, mode: first ? "replace" : "append" });
      } catch (error) {
        if (wrote) {
          try { await caye.files.remove({ path: outPath }); } catch (removeError) {}
        }
        fail("unavailable", "Caye could not save \"" + track.file + "\" in the download folder: " + errorText(error));
      }
      if (saved && saved.status === "review") {
        if (wrote) {
          try { await caye.files.remove({ path: outPath }); } catch (removeError) {}
        }
        fail("unavailable", "Caye did not allow saving \"" + track.file + "\" in the download folder. Approve write access for the download folder, then try again.");
      }
      first = false;
      wrote = true;
    }
    if (size > 0) {
      if (next >= size) break;
    } else if (!base64 || next <= offset) {
      break;
    }
    if (next <= offset) break;
    offset = next;
  }
  if (!wrote) fail("unavailable", "FFmpeg did not write any audio for \"" + track.title + "\".");
}

// Puts one try back, so a status call that ran out of time while a third-party
// service was slow does not count against the track.
async function deferEncodeTry(job) {
  job.tries = Math.max(0, (job.tries || 0) - 1);
  await saveJob(job);
  return false;
}

// Runs one encode step. Returns true when the track index moved forward.
async function encodeNext(context, job) {
  var plan = job.plan;
  var format = formatOf({ format: job.format });
  var track = plan.tracks[job.index];
  if (!track) {
    job.state = "done";
    await saveJob(job);
    return false;
  }
  // Deezer tracks have their own FLAC flow: fetch, decrypt, stage, copy.
  if (normalizeSource((track && track.source) || job.source) === "deezer") {
    return await deezerNext(context, job, track, plan);
  }
  if ((job.tries || 0) >= MAX_TOOL_TRIES) {
    fail("unavailable", "FFmpeg did not finish \"" + track.title + "\" after " + MAX_TOOL_TRIES + " tries.");
  }
  job.tries = (job.tries || 0) + 1;
  await saveJob(job);
  // Slow third-party replies (SponsorBlock, LRCLIB) must not push FFmpeg past the
  // status-call deadline: wait for the next call instead and keep this try.
  if (sponsorBlockMode(context && context.config) !== "off" && msLeft(context) < 13000) return await deferEncodeTry(job);

  var srcHandle = await trackPlaylistHandle(context, job, track);
  if (!srcHandle) {
    var sourceName = SOURCE_LABEL[normalizeSource((track && track.source) || job.source)] || "The source";
    fail("unavailable", sourceName + " did not give an audio stream for \"" + track.title + "\".");
  }
  var cover = await fetchImageHandle(plan.coverUrl);
  if (!cover && plan.fallbackCoverUrl && plan.fallbackCoverUrl !== plan.coverUrl) {
    cover = await fetchImageHandle(plan.fallbackCoverUrl);
  }
  if (!cover && track.fallbackCover && track.fallbackCover !== plan.fallbackCoverUrl) {
    cover = await fetchImageHandle(track.fallbackCover);
  }
  if (!cover) cover = await defaultCoverHandle();
  if (!cover) {
    fail("unavailable", "Could not fetch the cover art for \"" + track.title + "\".");
  }

  // Lyrics (LRCLIB): optional, cached in the job plan, never stops a download.
  if (typeof track.lyrics !== "string" && lyricsMode(context && context.config) !== "off" && msLeft(context) < 12000) {
    return await deferEncodeTry(job);
  }
  await lyricsForTrack(context, job, track);
  if (msLeft(context) < 10000) return await deferEncodeTry(job);
  var values = format.tags === "apple"
    ? appleValues(track, cover.codec)
    : richValues(track, cover.codec);
  var run = null;
  try {
    run = await caye.tool.run({
      name: format.tool,
      inputs: { src: srcHandle, cover: cover.id },
      outputs: { audio: "out." + format.ext },
      values: values
    });
  } catch (error) {
    var message = errorText(error);
    if (!permanentToolError(message) && job.tries < MAX_TOOL_TRIES) {
      // Keep the job in "encoding". The next status call tries this track again.
      return false;
    }
    fail("unavailable", "FFmpeg could not run: " + message);
  }
  if (!run || run.exitCode !== 0) {
    fail("unavailable", ffmpegProblem(run));
  }
  var outHandle = run.outputs && run.outputs.audio ? run.outputs.audio : null;
  var handleId = "";
  if (typeof outHandle === "string") handleId = outHandle;
  else if (outHandle && outHandle.id) handleId = String(outHandle.id);
  if (!handleId) {
    fail("unavailable", "FFmpeg did not write \"" + track.file + "\".");
  }

  var folder = await ensureDestinationFolder(job.destination);
  if (!folder.ok) fail("unavailable", folder.problem);
  var outPath = joinPath(job.destination, track.file);
  await saveToolOutput(track, handleId, outPath);

  var size = 0;
  try {
    var entry = await caye.files.stat({ path: outPath });
    size = Number(entry && entry.size) || 0;
  } catch (error) {}
  job.outputs.push({ path: track.file, size: size, done: true });
  job.bytesDone = (job.bytesDone || 0) + size;
  job.index = job.index + 1;
  job.tries = 0;
  if (job.index >= plan.tracks.length) {
    job.state = "done";
    job.bytesTotal = job.bytesDone;
  }
  await saveJob(job);
  return true;
}

// ---------- Removing files ----------

async function removeOutputs(job) {
  var outputs = Array.isArray(job.outputs) ? job.outputs : [];
  var kept = [];
  var removed = 0;
  for (var i = 0; i < outputs.length; i++) {
    var entry = outputs[i];
    if (!entry || !entry.path) continue;
    try {
      var res = await caye.files.remove({ path: joinPath(job.destination, entry.path) });
      if (res && res.status === "review") kept.push(entry);
      else removed++;
    } catch (error) {
      kept.push(entry);
    }
  }
  job.outputs = kept;
  job.bytesDone = 0;
  return { removed: removed, kept: kept };
}

function keptPaths(kept) {
  var out = [];
  for (var i = 0; i < kept.length; i++) out.push(kept[i].path);
  return out;
}

// ---------- Option building and caching ----------

function buildQuery(params) {
  var parts = [];
  for (var key in params) {
    if (!Object.prototype.hasOwnProperty.call(params, key)) continue;
    var value = params[key];
    if (value === undefined || value === null || value === "" || value === 0 || value === "0") continue;
    parts.push(encodeURIComponent(key) + "=" + encodeURIComponent(String(value)));
  }
  return parts.join("&");
}

function parseQuery(text) {
  var out = {};
  var parts = String(text || "").split("&");
  for (var i = 0; i < parts.length; i++) {
    if (!parts[i]) continue;
    var eq = parts[i].indexOf("=");
    var key = eq >= 0 ? parts[i].slice(0, eq) : parts[i];
    var value = eq >= 0 ? parts[i].slice(eq + 1) : "";
    try {
      out[decodeURIComponent(key)] = clean(decodeURIComponent(value.replace(/\+/g, " ")), 300);
    } catch (error) {}
  }
  return out;
}

function parseUri(uri) {
  var text = String(uri || "");
  if (text.indexOf(URI_PREFIX) !== 0) return null;
  var rest = text.slice(URI_PREFIX.length);
  var q = rest.indexOf("?");
  var pathPart = q >= 0 ? rest.slice(0, q) : rest;
  var queryPart = q >= 0 ? rest.slice(q + 1) : "";
  var parts = pathPart.split("/");
  var source = "ytm";
  var kind = "";
  var id = "";
  var first = String(parts[0] || "");
  if (SOURCE_LABEL[first] && parts.length >= 3) {
    source = first;
    kind = String(parts[1] || "");
    id = parts.slice(2).join("/");
  } else {
    kind = first;
    id = parts.slice(1).join("/");
  }
  var hints = parseQuery(queryPart);
  if (kind !== "track" && kind !== "album") return null;
  if (!validSourceId(source, kind, id)) return null;
  return { source: source, kind: kind, id: id, hints: hints };
}

function parseOptionId(optionId) {
  var text = String(optionId || "");
  var match = /^ffdl-(ytm|deezer|soundcloud|audiomack)-(track|album)-(.+)$/.exec(text);
  if (match && validSourceId(match[1], match[2], match[3])) {
    return { source: match[1], kind: match[2], id: match[3], hints: {} };
  }
  var trackMatch = /^ffdl-track-([A-Za-z0-9_-]{6,20})$/.exec(text);
  if (trackMatch && validVideoId(trackMatch[1])) return { source: "ytm", kind: "track", id: trackMatch[1], hints: {} };
  var albumMatch = /^ffdl-album-((?:MPRE|OLAK5uy_)[A-Za-z0-9_-]{4,60})$/.exec(text);
  if (albumMatch && validAlbumId(albumMatch[1])) return { source: "ytm", kind: "album", id: albumMatch[1], hints: {} };
  return null;
}

async function cachePut(key, value, ttlSeconds) {
  try {
    await caye.cache.set({ key: key, value: { kind: "text", text: JSON.stringify(value) }, ttlSeconds: ttlSeconds });
  } catch (error) {}
}

async function cacheGetJson(key) {
  try {
    var value = await caye.cache.get({ key: key });
    if (value && value.kind === "text" && value.text) return JSON.parse(value.text);
  } catch (error) {}
  return null;
}

function trackOption(track, format, preferred) {
  var source = normalizeSource(track.source);
  var deezer = source === "deezer";
  var preview = !!track.preview && !deezer;
  var formatLabel = deezer ? "FLAC" : format.label;
  var uri = URI_PREFIX + source + "/track/" + track.id + "?" + buildQuery({
    t: track.title,
    a: track.artist,
    al: track.album,
    d: track.duration,
    y: track.year,
    p: preview ? "1" : ""
  });
  var label = track.artist ? track.artist : "Unknown artist";
  var name = track.title + " – " + label + (track.album ? " · " + track.album : "") +
    " · " + sourceDisplayName(source, preview) + " · FFmpeg " + formatLabel;
  var option = {
    id: "ffdl-" + source + "-track-" + track.id,
    name: clean(name, 500),
    kind: "external",
    uri: uri,
    files: [],
    facts: [],
    availability: "available",
    eligible: true,
    reasons: [],
    pageUrl: String(track.pageUrl || "")
  };
  if (track.duration > 0) option.size = Math.max(4000, Math.round(track.duration * (deezer ? FORMATS.flac.bytesPerSecond : format.bytesPerSecond)));
  if (preferred) {
    option.best = true;
    option.confirmed = true;
  }
  return option;
}

function albumOption(album, format, preferred) {
  var source = normalizeSource(album.source);
  var label = SOURCE_LABEL[source] || "FFmpeg Download";
  var uri = URI_PREFIX + source + "/album/" + album.id + "?" + buildQuery({
    t: album.title,
    a: album.artist,
    y: album.year
  });
  var name = album.title + (album.artist ? " – " + album.artist : "") + (album.year > 0 ? " (" + album.year + ")" : "") +
    " · Album · " + label + " · FFmpeg " + (source === "deezer" ? "FLAC" : format.label);
  var option = {
    id: "ffdl-" + source + "-album-" + album.id,
    name: clean(name, 500),
    kind: "external",
    uri: uri,
    files: [],
    facts: [],
    availability: "available",
    eligible: true,
    reasons: [],
    pageUrl: String(album.pageUrl || (source === "ytm" ? ytmAlbumPageUrl(album.id) : ""))
  };
  if (preferred) {
    option.best = true;
    option.confirmed = true;
  }
  return option;
}

// ---------- Pasted links ----------

// Reads a pasted YouTube, YouTube Music, SoundCloud or Deezer link. Returns
// { source, kind, id } (a SoundCloud link carries resolveUrl until resolved).
function parseMediaLink(value) {
  var raw = clean(value, 300);
  if (!raw || /\s/.test(raw)) return null;
  if (raw.indexOf("://") < 0) {
    if (!/^(?:www\.|m\.|music\.)?(?:youtube\.com|youtu\.be|soundcloud\.com|deezer\.com)\//i.test(raw)) return null;
    raw = "https://" + raw;
  }
  var match;
  match = /^https?:\/\/youtu\.be\/([A-Za-z0-9_-]{6,20})(?:[\/?#].*)?$/i.exec(raw);
  if (match && validVideoId(match[1])) return { source: "ytm", kind: "track", id: match[1] };
  match = /^https?:\/\/(?:www\.|m\.|music\.)?youtube\.com\/([^#]*)/i.exec(raw);
  if (match) {
    var rest = match[1];
    var q = rest.indexOf("?");
    var pathPart = (q >= 0 ? rest.slice(0, q) : rest).replace(/\/+$/, "");
    var params = q >= 0 ? parseQuery(rest.slice(q + 1)) : {};
    var direct = /^(?:watch|shorts|embed|live)\/([A-Za-z0-9_-]{6,20})$/i.exec(pathPart);
    if (direct && validVideoId(direct[1])) return { source: "ytm", kind: "track", id: direct[1] };
    if (/^(?:watch|shorts|embed|live)$/i.test(pathPart)) {
      if (validVideoId(params.v)) return { source: "ytm", kind: "track", id: params.v };
      return null;
    }
    var album = /^browse\/(MPRE[A-Za-z0-9_-]{4,60})$/i.exec(pathPart);
    if (album && validAlbumId(album[1])) return { source: "ytm", kind: "album", id: album[1] };
    // YouTube Music shares an album as /playlist?list=OLAK5uy_... (audio playlist).
    if (/^playlist$/i.test(pathPart) && /^OLAK5uy_[A-Za-z0-9_-]{4,60}$/.test(String(params.list || ""))) {
      return { source: "ytm", kind: "album", id: String(params.list) };
    }
    return null;
  }
  match = /^https?:\/\/(?:www\.|m\.)?soundcloud\.com\/([^?#]*)/i.exec(raw);
  if (match) {
    var scPath = match[1].replace(/^\/+|\/+$/g, "");
    var parts = scPath.split("/");
    if (parts.length !== 2) return null;
    if (!/^[A-Za-z0-9_-]+$/.test(parts[0]) || !/^[A-Za-z0-9._-]+$/.test(parts[1])) return null;
    if (/^(?:discover|stream|search|you|upload|settings|notifications|messages|feed|charts|people|tags|pages|mobile|signin|logout|popular|terms-of-use)$/i.test(parts[0])) return null;
    if (/^(?:sets|likes|tracks|reposts|followers|following|comments|popular-tracks)$/i.test(parts[1])) return null;
    return { source: "soundcloud", kind: "track", id: "", resolveUrl: "https://soundcloud.com/" + parts[0] + "/" + parts[1] };
  }
  match = /^https?:\/\/(?:www\.|m\.)?deezer\.com\/(?:[a-z]{2}\/)?(track|album)\/(\d{1,20})(?:[\/?#].*)?$/i.exec(raw);
  if (match) return { source: "deezer", kind: match[1].toLowerCase(), id: match[2] };
  return null;
}

// Builds the search options for a pasted link. Returns [] when the link cannot be
// resolved (find() then falls back to a normal text search).
async function linkOptions(context, ref, format) {
  if (ref.source === "ytm" && ref.kind === "track") {
    var info = await songInfo(context, ref.id);
    return [trackOption({
      source: "ytm",
      id: ref.id,
      title: (info && info.title) || "YouTube Music track",
      artist: (info && info.artist) || "",
      album: "",
      year: 0,
      duration: (info && info.runtime) || 0,
      preview: false,
      artwork: (info && info.artwork) || "",
      pageUrl: "https://music.youtube.com/watch?v=" + ref.id
    }, format, true)];
  }
  if (ref.source === "ytm" && ref.kind === "album") {
    var album = null;
    try {
      album = await browseAlbum(context, ref.id);
    } catch (error) {
      album = null;
    }
    return [albumOption({
      source: "ytm",
      id: ref.id,
      title: (album && album.title) || "YouTube Music album",
      artist: (album && album.artist) || "",
      releaseType: (album && album.releaseType) || "Album",
      year: (album && album.year) || 0,
      artwork: (album && album.artwork) || "",
      pageUrl: ytmAlbumPageUrl(ref.id)
    }, format, true)];
  }
  if (ref.source === "soundcloud") {
    var resolved = await scApiGet("https://api-v2.soundcloud.com/resolve?url=" + encodeURIComponent(ref.resolveUrl));
    if (!resolved || String(resolved.kind || "") !== "track" || !/^\d{1,20}$/.test(String(resolved.id || ""))) return [];
    var scRow = resolved;
    if (scRow.streamable === false || !scPickTranscoding(scRow)) return [];
    var scTitle = clean(scRow.title, 300);
    if (!scTitle) return [];
    var scPreview = scTrackPreview(scRow);
    var scUser = scRow.user || {};
    var scYear = /^(\d{4})/.exec(String(scRow.created_at || ""));
    return [trackOption({
      source: "soundcloud",
      id: String(scRow.id),
      title: scTitle,
      artist: cleanArtistName(scUser.username || scUser.full_name || ""),
      album: clean(scRow.publisher_metadata && scRow.publisher_metadata.album_title ? scRow.publisher_metadata.album_title : "", 300),
      year: scYear ? parseInt(scYear[1], 10) || 0 : 0,
      duration: scPreview ? PREVIEW_SECONDS : Math.max(1, Math.round((Number(scRow.duration) || 0) / 1000)),
      preview: scPreview,
      artwork: scUpgradeArtwork(scRow.artwork_url || scUser.avatar_url || ""),
      pageUrl: String(scRow.permalink_url || ref.resolveUrl)
    }, format, true)];
  }
  var arl = await deezerArl(context);
  var noArl = "Deezer tracks download in full FLAC and need a Deezer account cookie (arl). Add the cookie in the connection settings.";
  function gateDeezer(option) {
    if (!arl) {
      option.availability = "unavailable";
      option.eligible = false;
      option.best = false;
      option.confirmed = false;
      option.reasons = [noArl];
    }
    return option;
  }
  if (ref.source === "deezer" && ref.kind === "track") {
    var dzTrack = trimDeezerTrack(await fetchDeezerTrack(context, ref.id));
    if (!dzTrack) return [];
    return [gateDeezer(trackOption(dzTrack, format, true))];
  }
  if (ref.source === "deezer" && ref.kind === "album") {
    var dzAlbum = await deezerGet(context, "/album/" + encodeURIComponent(ref.id));
    if (!dzAlbum || String(dzAlbum.id || "") !== String(ref.id)) return [];
    var dzOption = albumOption({
      source: "deezer",
      id: ref.id,
      title: clean(dzAlbum.title || "", 300) || "Deezer album",
      artist: cleanArtistName(dzAlbum.artist && dzAlbum.artist.name ? dzAlbum.artist.name : ""),
      year: deezerYear(dzAlbum.release_date),
      artwork: deezerArtwork(dzAlbum),
      pageUrl: String(dzAlbum.link || ("https://www.deezer.com/album/" + ref.id))
    }, format, true);
    return [gateDeezer(dzOption)];
  }
  return [];
}

// Reads a Caye library item: its kind, name and artist (when the fields carry one).
async function readItem(itemId) {
  if (!itemId || typeof caye.request !== "function") return null;
  try {
    var raw = await caye.request("getItem", { path: { itemId: itemId } });
    if (!raw || typeof raw !== "object") return null;
    var fields = {};
    if (Array.isArray(raw.fields)) {
      for (var i = 0; i < raw.fields.length; i++) {
        var entry = raw.fields[i];
        if (entry && typeof entry.field === "string") fields[entry.field] = entry.value;
      }
    }
    var artist = "";
    var suffixes = [":albumArtist", ":artist", ":artists"];
    for (var s = 0; s < suffixes.length && !artist; s++) {
      for (var key in fields) {
        if (!Object.prototype.hasOwnProperty.call(fields, key) || key.slice(-suffixes[s].length) !== suffixes[s]) continue;
        var value = fields[key];
        if (value && value.kind === "text" && value.text) {
          artist = clean(value.text, 200);
          break;
        }
        if (value && value.kind === "list" && Array.isArray(value.list)) {
          for (var j = 0; j < value.list.length; j++) {
            var part = value.list[j];
            if (part && part.text) {
              artist = clean(part.text, 200);
              break;
            }
          }
          if (artist) break;
        }
      }
    }
    return {
      kindId: String(raw.kindId || ""),
      name: clean(raw.name, 200),
      artist: artist
    };
  } catch (error) {
    return null;
  }
}

// ---------- Acquisition handlers ----------

async function find(context, query) {
  var ctx = context || {};
  var q = query || {};
  var format = formatOf(ctx.config);
  var limit = clampLimit(q.limit, 15);
  var text = clean(q.text, 200);
  var item = await readItem(clean(q.itemId, 200));
  var itemTitle = item ? item.name : "";
  var itemArtist = item ? item.artist : "";
  var isAlbumItem = item && item.kindId === "caye.music:album";
  if (!text && !itemTitle) return { items: [], state: "complete" };

  // A pasted link (YouTube, YouTube Music, SoundCloud, Deezer) goes straight to
  // that track or album, like yt-dlp and YTDLnis do with a shared link.
  if (!item && text) {
    var linkRef = parseMediaLink(text);
    if (linkRef) {
      var linked = [];
      try {
        linked = await linkOptions(ctx, linkRef, format);
      } catch (error) {
        linked = [];
      }
      if (linked.length > 0) {
        var linkItems = linked.slice(0, limit);
        for (var li = 0; li < linkItems.length; li++) {
          await cachePut("ffdl:opt:" + linkItems[li].id, linkItems[li], 604800);
        }
        return { items: linkItems, state: "complete" };
      }
    }
  }

  var options = [];
  var seen = {};
  function add(option) {
    var key = option.id;
    if (seen[key]) return;
    seen[key] = true;
    options.push(option);
  }
  function addTracks(tracks) {
    for (var i = 0; i < tracks.length && options.length < limit; i++) {
      add(trackOption(tracks[i], format, options.length === 0));
    }
  }
  function addAlbums(albums) {
    for (var i = 0; i < albums.length && options.length < limit; i++) {
      add(albumOption(albums[i], format, options.length === 0));
    }
  }

  if (isAlbumItem) {
    var albumQuery = text || ((itemArtist ? itemArtist + " " : "") + itemTitle).trim();
    var albumResult = await searchAllAlbums(ctx, albumQuery, limit);
    if (albumResult.items.length === 0 && text && itemTitle && text !== itemTitle) {
      albumResult = await searchAllAlbums(ctx, ((itemArtist ? itemArtist + " " : "") + itemTitle).trim(), limit);
    }
    addAlbums(albumResult.items);
    if (options.length === 0) {
      // No album result. Offer the matching songs from every source instead.
      var fallback = await searchAllTracks(ctx, albumQuery, Math.min(limit, 8));
      addTracks(fallback.items);
      if (options.length === 0 && !text) {
        if (fallback.errors.length > 0) throw fallback.errors[0];
        if (albumResult.errors.length > 0) throw albumResult.errors[0];
      }
    }
  } else {
    var songQuery = text || ((itemArtist && itemTitle.toLowerCase().indexOf(itemArtist.toLowerCase()) < 0 ? itemArtist + " " : "") + itemTitle).trim();
    var songResult = await searchAllTracks(ctx, songQuery, limit);
    if (!item && text && limit > 4) {
      // A plain text search also lists matching albums. Keep three slots for them.
      var trackSlots = limit - 3;
      addTracks(songResult.items.slice(0, trackSlots));
      var albumHits = await searchAllAlbums(ctx, text, Math.max(1, limit - options.length));
      addAlbums(albumHits.items);
      var extraSongs = songResult.items.slice(trackSlots);
      for (var e = 0; e < extraSongs.length && options.length < limit; e++) {
        add(trackOption(extraSongs[e], format, false));
      }
    } else {
      addTracks(songResult.items);
    }
    if (options.length === 0 && !text && songResult.errors.length > 0) throw songResult.errors[0];
  }

  var result = options.slice(0, limit);
  for (var c = 0; c < result.length; c++) {
    await cachePut("ffdl:opt:" + result[c].id, result[c], 604800);
  }
  return { items: result, state: "complete" };
}

async function resolve(context, input) {
  var ctx = context || {};
  var inp = input || {};
  var format = formatOf(ctx.config);
  var optionId = clean(inp.optionId, 200);
  if (optionId) {
    var cached = await cacheGetJson("ffdl:opt:" + optionId);
    if (cached && cached.id) return cached;
    var ref = parseOptionId(optionId);
    if (ref) {
      if (ref.kind === "track") {
        return trackOption({
          source: ref.source,
          id: ref.id,
          title: (SOURCE_LABEL[ref.source] || "FFmpeg Download") + " track",
          artist: "",
          album: "",
          duration: 0,
          year: 0,
          preview: false
        }, format, false);
      }
      return albumOption({
        source: ref.source,
        id: ref.id,
        title: (SOURCE_LABEL[ref.source] || "FFmpeg Download") + " album",
        artist: "",
        year: 0
      }, format, false);
    }
  }
  return {
    id: optionId || "ffdl-unknown",
    name: "FFmpeg Download",
    kind: "external",
    uri: URI_PREFIX + "unknown",
    files: [],
    facts: [],
    availability: "unavailable",
    eligible: false,
    reasons: ["This option is no longer known. Search again."]
  };
}

function rejectSubmission(problem) {
  return {
    accepted: false,
    externalId: "",
    state: "failed",
    code: "unsupported-input",
    problem: problem,
    retryable: false
  };
}

async function submit(context, input) {
  var ctx = context || {};
  var inp = input || {};
  if (inp.kind !== "external") {
    return rejectSubmission("FFmpeg Download accepts its own options only.");
  }
  var ref = parseUri(inp.uri);
  if (!ref) {
    var fromOption = parseOptionId(clean(inp.optionId, 200));
    if (fromOption) ref = fromOption;
  }
  if (!ref) return rejectSubmission("This link is not an FFmpeg Download track or album option.");
  var submissionId = clean(inp.submissionId, 200);
  var destination = String(inp.destination || "").trim();
  if (!submissionId || !destination) {
    return rejectSubmission("The download has no submission ID or save folder.");
  }
  var existing = await loadJob(submissionId);
  if (existing && existing.externalId) {
    return {
      accepted: true,
      externalId: existing.externalId,
      state: jobStateName(existing),
      supportedControls: controlsFor(existing)
    };
  }
  var source = normalizeSource(ref.source);
  var format = formatOf(ctx.config);
  if (source === "deezer" && !(await deezerArl(ctx))) {
    return rejectSubmission("Deezer tracks download in full FLAC and need a Deezer account cookie (arl). Add the cookie in the connection settings, then search again.");
  }
  var externalId = "ffdl-" + submissionId;
  var job = {
    v: 1,
    submissionId: submissionId,
    externalId: externalId,
    kind: ref.kind,
    source: source,
    targetId: ref.id,
    hints: ref.hints || {},
    name: clean(inp.name, 300) || clean((ref.hints && ref.hints.t) || "", 300) || "FFmpeg Download",
    destination: destination,
    format: source === "deezer" ? "flac" : format.key,
    state: "new",
    problem: "",
    plan: null,
    index: 0,
    tries: 0,
    outputs: [],
    bytesDone: 0,
    bytesTotal: 0,
    createdAt: new Date().toISOString(),
    updatedAt: ""
  };
  await saveJob(job);
  return {
    accepted: true,
    externalId: externalId,
    state: "queued",
    supportedControls: ["cancel", "deleteFiles", "remove"]
  };
}

async function status(context, input) {
  var ctx = context || {};
  var inp = input || {};
  var job = await findJob(inp);
  var wanted = clean(inp.externalId, 240);
  if (!job) return { externalId: wanted, state: "unknown" };
  if (wanted && job.externalId !== wanted) return { externalId: wanted, state: "unknown" };

  try {
    if (job.state === "new" || job.state === "planning") {
      if (msLeft(ctx) < 9000) return buildStatus(job);
      job.state = "planning";
      await saveJob(job);
      await buildPlan(ctx, job);
      job.state = "encoding";
      job.tries = 0;
      await saveJob(job);
      return buildStatus(job);
    }
    if (job.state === "encoding") {
      var encoded = 0;
      while (job.state === "encoding" && encoded < MAX_ENCODES_PER_CALL) {
        if (msLeft(ctx) < ENCODE_MIN_BUDGET_MS) break;
        var before = job.index;
        var moved = await encodeNext(ctx, job);
        if (!moved && job.index === before) break;
        if (job.index === before) break;
        encoded++;
      }
      return buildStatus(job);
    }
  } catch (error) {
    job.state = "failed";
    job.problem = clean(errorText(error), 500);
    try {
      await saveJob(job);
    } catch (saveError) {}
    return buildStatus(job);
  }
  return buildStatus(job);
}

async function control(context, input) {
  var inp = input || {};
  var command = clean(inp.command, 32);
  var job = await findJob(inp);
  var wanted = clean(inp.externalId, 240);
  if (!job || (wanted && job.externalId !== wanted)) return { state: "unknown", applied: false };
  try {
    if (command === "remove") {
      try {
        await caye.records.delete({ key: jobKey(job.submissionId) });
      } catch (error) {}
      return { state: "removed", applied: true, supportedControls: [] };
    }
    if (command === "cancel") {
      var mode = clean(inp.files, 16) || "keep";
      job.state = "cancelled";
      var result = { state: "cancelled", applied: true, supportedControls: ["deleteFiles", "remove"] };
      if (mode === "all") {
        var removed = await removeOutputs(job);
        result.filesDeleted = removed.kept.length === 0;
        if (removed.kept.length > 0) result.filesKept = keptPaths(removed.kept);
      } else if (mode === "partial") {
        var kept = Array.isArray(job.outputs) ? job.outputs : [];
        if (kept.length > 0) result.filesKept = keptPaths(kept);
      }
      await saveJob(job);
      return result;
    }
    return { state: jobStateName(job), applied: false, supportedControls: controlsFor(job) };
  } catch (error) {
    return { state: jobStateName(job), applied: false, supportedControls: controlsFor(job) };
  }
}

async function reconcile(context, input) {
  var inp = input || {};
  var job = await findJob(inp);
  if (!job) return { found: false };
  var wanted = clean(inp.externalId, 240);
  if (wanted && job.externalId !== wanted) return { found: false };
  var result = buildStatus(job);
  result.found = true;
  return result;
}

async function test(context) {
  var ctx = context || {};
  var cfg = ctx.config || {};
  var checks = [];
  var res = await httpCall({ url: "https://music.youtube.com/", timeoutMs: 10000 });
  var reachable = res.status >= 200 && res.status < 400;
  checks.push(reachable ? { id: "reachable", ok: true } : { id: "reachable", ok: false, problem: "Could not reach YouTube Music." });
  var problems = [];
  var token = await discogsToken(ctx);
  if (cfg.discogsToken) {
    if (!token) {
      problems.push("Caye could not read the Discogs token.");
    } else {
      var dres = await httpCall({
        url: "https://api.discogs.com/database/search?q=test&type=release&per_page=1",
        headers: { "User-Agent": DISCOGS_UA, Authorization: "Discogs token=" + token },
        timeoutMs: 10000
      });
      if (dres.status === 401 || dres.status === 403) {
        problems.push("Discogs did not accept this token.");
      } else if (dres.status < 200 || dres.status >= 300) {
        problems.push("Discogs returned status " + dres.status + ".");
      }
    }
  }
  if (cfg.deezerArl) {
    var arl = await deezerArl(ctx);
    if (!arl) {
      problems.push("Caye could not read the Deezer account cookie (arl).");
    } else {
      var session = await deezerSession(arl);
      if (!session.ok) problems.push(session.code === "needs-auth" ? "Deezer did not accept the account cookie (arl)." : session.problem);
      else if (!session.lossless) problems.push("Deezer accepted the cookie, but this account cannot stream FLAC. Deezer HiFi is needed for Deezer downloads.");
    }
  }
  if (problems.length > 0) checks.push({ id: "credentials", ok: false, problem: clean(problems.join(" "), 400) });
  else checks.push({ id: "credentials", ok: true });
  var featureProblems = [];
  var featuresOn = false;
  if (sponsorBlockMode(cfg) !== "off") {
    featuresOn = true;
    var sbRes = await httpCall({ url: SB_API_URL + "0000", headers: { "User-Agent": MB_UA, Accept: "application/json" }, timeoutMs: 10000 });
    if (!((sbRes.status >= 200 && sbRes.status < 300) || sbRes.status === 404)) featureProblems.push("SponsorBlock is not reachable.");
  }
  if (lyricsMode(cfg) !== "off") {
    featuresOn = true;
    var lrRes = await httpCall({ url: LRCLIB_BASE + "/api/get?track_name=test&artist_name=test", headers: { "User-Agent": LRCLIB_UA, "X-User-Agent": LRCLIB_UA, Accept: "application/json" }, timeoutMs: 10000 });
    if (!(lrRes.status >= 200 && lrRes.status < 500) || lrRes.status === 429) featureProblems.push("LRCLIB (lyrics) is not reachable.");
  }
  if (featuresOn) {
    if (featureProblems.length > 0) checks.push({ id: "features", ok: false, problem: clean(featureProblems.join(" "), 400) });
    else checks.push({ id: "features", ok: true });
  }
  checks.push({ id: "savePath", ok: true });
  return { checks: checks };
}

caye.register(PROVIDER_ID, {
  acquisition: {
    find: find,
    resolve: resolve,
    submit: submit,
    status: status,
    control: control,
    reconcile: reconcile,
    test: test
  }
});
