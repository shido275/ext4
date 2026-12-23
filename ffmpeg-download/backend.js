// FFMPEG Download: a Caye plugin that downloads music from YouTube Music and
// encodes and tags it with FFmpeg. MusicBrainz and Discogs supply the metadata.
//
// One acquisition provider does two jobs:
//   - Release search (acquisition.find / acquisition.resolve): finds YouTube Music
//     tracks and albums for a Caye music item or a text query. The options use
//     the "external" kind with an "ffmpeg-download://" link.
//   - Download client (acquisition.submit / status / control / reconcile / test):
//     runs the download inside Caye. For each track it reads a fresh audio
//     playlist from YouTube Music, looks up metadata on MusicBrainz and (with a
//     token) Discogs, then runs the approved ffmpeg tool. The tool downloads the
//     audio stream, encodes it (MP3, M4A or FLAC), embeds the cover art and
//     writes the tags. Files go straight into the Caye download folder.
//
// YouTube Music audio streams (googlevideo) now serve only small byte ranges, so
// FFmpeg cannot read a track link directly. The plugin asks YouTube's HLS
// manifest for the audio-only playlist, downloads the playlist file, and passes
// it to FFmpeg as an input handle. FFmpeg fetches the audio segments itself.
//
// The tools must be approved by an administrator before FFmpeg can run.

var PLUGIN_ID = "com.example.ffmpegdownload";
var PROVIDER_ID = PLUGIN_ID + ":client";
var URI_PREFIX = "ffmpeg-download://";

var CHROME_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
var PRODUCER_UA = "com.google.ios.youtubeproducer/0.147.945 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)";
var MB_UA = "CayeFFmpegDownload/0.1.0 (https://github.com/caye-plugins/ffmpeg-download)";
var DISCOGS_UA = "CayeFFmpegDownload/0.1.0";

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

function validAlbumId(value) {
  return /^MPRE[A-Za-z0-9_-]{4,60}$/.test(String(value || ""));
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

// Reads an album page: title, artist, release type, year, artwork and the ordered track list.
async function browseAlbum(context, browseId) {
  var data = await ytmBrowse(context, browseId);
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
  var media = await httpCall({ url: best, headers: { "User-Agent": PRODUCER_UA }, mode: "handle", timeoutMs: 15000 });
  if (!media || media.status < 200 || media.status >= 300 || !media.handle || !media.handle.id) return "";
  return media.handle.id;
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
      var rank = score + 25 * sim + (sim >= 0.95 ? 10 : 0);
      if (by && titleSim(by, mbArtistCredit(rec["artist-credit"])) >= 0.5) rank += 8;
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

// Values for the MP3 and FLAC tools: 16 values (output, cover codec, 14 tags).
// The audio playlist and cover art travel as input handles.
function richValues(track, outPath, coverCodec) {
  return {
    t_out: outPath,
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
    t_mb_artistid: "MUSICBRAINZ_ARTISTID=" + track.mbArtistId
  };
}

// Values for the M4A tool: 12 values (output, cover codec, 10 iTunes tags).
function appleValues(track, outPath, coverCodec) {
  var copyright = [track.label, track.catno].filter(Boolean).join(" · ");
  return {
    t_out: outPath,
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
    t_copyright: "copyright=" + copyright
  };
}

// ---------- Metadata plans ----------

function finalTrackMeta(base, mb, mbX, dgX, dgTrack) {
  var title = base.title;
  if (mb && mb.title && titleSim(base.title, mb.title) >= 0.6) title = mb.title;
  var artist = (mb && mb.artist) || base.artist || (dgTrack && dgTrack.artist) || "";
  var album = (mb && mb.album) || base.album || "";
  var albumArtist = (mb && mb.albumArtist) || base.albumArtist || base.artist || "";
  var date = (mb && mb.date) || (mbX && mbX.date) || (dgX && dgX.date) || (base.year > 0 ? String(base.year) : "");
  var genre = (mbX && mbX.genre) || (dgX && dgX.genre) || "";
  var label = (mbX && mbX.label) || (dgX && dgX.label) || "";
  var catno = (mbX && mbX.catno) || (dgX && dgX.catno) || "";
  var trackNo = mb ? mb.trackNo : (base.trackNo || 0);
  var trackTotal = mb ? mb.trackTotal : (base.trackTotal || 0);
  var discNo = mb ? mb.discNo : (base.discNo || 0);
  var discTotal = mb ? mb.discTotal : (base.discTotal || 0);
  return {
    videoId: base.videoId,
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
    isrc: clean(mb && mb.isrc ? mb.isrc : "", 30),
    label: clean(label, 120),
    catno: clean(catno, 60),
    mbTrackId: mb && mb.mbTrackId ? mb.mbTrackId : "",
    mbAlbumId: mb && mb.mbAlbumId ? mb.mbAlbumId : "",
    mbArtistId: mb && mb.mbArtistId ? mb.mbArtistId : "",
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

async function planTrack(context, job, format, token) {
  var videoId = job.targetId;
  var hints = job.hints || {};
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

  var base = {
    videoId: videoId,
    file: "",
    duration: runtime,
    title: title,
    artist: artist,
    album: album || (dgX && dgX.title) || "",
    albumArtist: artist,
    year: parseInt(hints.y, 10) || 0,
    trackNo: 0,
    trackTotal: 0,
    discNo: 0,
    discTotal: 0,
    fallbackCover: artwork || thumbUrl(videoId)
  };
  var meta = finalTrackMeta(base, mb, mbX, dgX, dgTrack);
  var fileArtist = sanitizeFileName(firstArtist(meta.artist) || meta.artist || "Track", 40);
  var fileTitle = sanitizeFileName(meta.title, 70);
  meta.file = uniqueName(fileArtist + " - " + fileTitle + "." + format.ext, {});
  meta.estimate = Math.max(4000, Math.round((meta.duration > 0 ? meta.duration : 210) * format.bytesPerSecond));
  return {
    coverUrl: coverArtUrl(release && release.id ? release.id : ""),
    fallbackCoverUrl: base.fallbackCover,
    tracks: [meta]
  };
}

async function planAlbum(context, job, format, token) {
  var hints = job.hints || {};
  var album = await browseAlbum(context, job.targetId);
  if (!album.tracks || album.tracks.length === 0) {
    fail("not-found", "This album has no playable tracks on YouTube Music.");
  }
  var albumTitle = album.title || clean(hints.t, 300);
  var albumArtist = album.artist || clean(hints.a, 300);
  var albumYear = album.year || (parseInt(hints.y, 10) || 0);
  var total = album.tracks.length;

  // MusicBrainz: one release lookup covers every track of the album.
  var release = null;
  var mbX = null;
  try {
    var picked = await mbSearchRelease(context, albumTitle, albumArtist, total);
    if (picked && picked.id) release = await mbRelease(context, picked.id);
    if (release) mbX = releaseExtras(release);
  } catch (error) {}

  // Discogs (only with a token).
  var dgRelease = null;
  var dgX = null;
  if (token) {
    try {
      dgRelease = await discogsFindRelease(context, token, albumArtist, albumTitle, albumTitle);
      if (dgRelease) dgX = discogsExtras(dgRelease);
    } catch (error) {}
  }

  var used = {};
  var fallbackCover = album.artwork || album.tracks[0].thumbnail || thumbUrl(album.tracks[0].videoId);
  var tracks = [];
  for (var i = 0; i < album.tracks.length; i++) {
    var t = album.tracks[i];
    var trackNo = i + 1;
    var base = {
      videoId: t.videoId,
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
  for (var i = 0; i < job.plan.tracks.length && out.length < 200; i++) {
    var track = job.plan.tracks[i];
    var done = i < job.index && outputs[i];
    out.push({
      path: track.file,
      size: done && outputs[i] ? outputs[i].size || 0 : track.estimate || 0,
      done: !!done
    });
  }
  return out;
}

function buildStatus(job) {
  var state = jobStateName(job);
  var result = {
    externalId: job.externalId,
    state: state,
    bytesDone: job.bytesDone || 0,
    supportedControls: controlsFor(job)
  };
  var total = Math.max(job.bytesTotal || 0, job.bytesDone || 0);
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
  var type = String((res.headers && res.headers["content-type"]) || "").toLowerCase();
  return { id: res.handle.id, codec: type.indexOf("png") >= 0 ? "png" : "mjpeg" };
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
  if ((job.tries || 0) >= MAX_TOOL_TRIES) {
    fail("unavailable", "FFmpeg did not finish \"" + track.title + "\" after " + MAX_TOOL_TRIES + " tries.");
  }
  job.tries = (job.tries || 0) + 1;
  await saveJob(job);

  var srcHandle = await audioPlaylistHandle(context, track.videoId);
  if (!srcHandle) {
    fail("unavailable", "YouTube Music did not give an audio stream for \"" + track.title + "\".");
  }
  var cover = await fetchImageHandle(plan.coverUrl);
  if (!cover && plan.fallbackCoverUrl && plan.fallbackCoverUrl !== plan.coverUrl) {
    cover = await fetchImageHandle(plan.fallbackCoverUrl);
  }
  if (!cover && track.fallbackCover && track.fallbackCover !== plan.fallbackCoverUrl) {
    cover = await fetchImageHandle(track.fallbackCover);
  }
  if (!cover) {
    fail("unavailable", "Could not fetch the cover art for \"" + track.title + "\".");
  }

  var outPath = joinPath(job.destination, track.file);
  var values = format.tags === "apple"
    ? appleValues(track, outPath, cover.codec)
    : richValues(track, outPath, cover.codec);
  var run = null;
  try {
    run = await caye.tool.run({
      name: format.tool,
      inputs: { src: srcHandle, cover: cover.id },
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
  var slash = pathPart.indexOf("/");
  var kind = slash >= 0 ? pathPart.slice(0, slash) : pathPart;
  var id = slash >= 0 ? pathPart.slice(slash + 1) : "";
  var hints = parseQuery(queryPart);
  if (kind === "track" && validVideoId(id)) return { kind: "track", id: id, hints: hints };
  if (kind === "album" && validAlbumId(id)) return { kind: "album", id: id, hints: hints };
  return null;
}

function parseOptionId(optionId) {
  var text = String(optionId || "");
  var trackMatch = /^ffdl-track-([A-Za-z0-9_-]{6,20})$/.exec(text);
  if (trackMatch && validVideoId(trackMatch[1])) return { kind: "track", id: trackMatch[1], hints: {} };
  var albumMatch = /^ffdl-album-(MPRE[A-Za-z0-9_-]{4,60})$/.exec(text);
  if (albumMatch && validAlbumId(albumMatch[1])) return { kind: "album", id: albumMatch[1], hints: {} };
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
  var uri = URI_PREFIX + "track/" + track.videoId + "?" + buildQuery({
    t: track.title,
    a: track.artist,
    al: track.album,
    d: track.duration,
    y: track.year
  });
  var label = track.artist ? track.artist : "Unknown artist";
  var name = track.title + " – " + label + (track.album ? " · " + track.album : "") + " · YouTube Music · FFmpeg " + format.label;
  var option = {
    id: "ffdl-track-" + track.videoId,
    name: clean(name, 500),
    kind: "external",
    uri: uri,
    files: [],
    facts: [],
    availability: "available",
    eligible: true,
    reasons: [],
    pageUrl: "https://music.youtube.com/watch?v=" + track.videoId
  };
  if (track.duration > 0) option.size = Math.max(4000, Math.round(track.duration * format.bytesPerSecond));
  if (preferred) {
    option.best = true;
    option.confirmed = true;
  }
  return option;
}

function albumOption(album, format, preferred) {
  var uri = URI_PREFIX + "album/" + album.browseId + "?" + buildQuery({
    t: album.title,
    a: album.artist,
    y: album.year
  });
  var name = album.title + (album.artist ? " – " + album.artist : "") + (album.year > 0 ? " (" + album.year + ")" : "") +
    " · Album · YouTube Music · FFmpeg " + format.label;
  var option = {
    id: "ffdl-album-" + album.browseId,
    name: clean(name, 500),
    kind: "external",
    uri: uri,
    files: [],
    facts: [],
    availability: "available",
    eligible: true,
    reasons: [],
    pageUrl: "https://music.youtube.com/browse/" + album.browseId
  };
  if (preferred) {
    option.best = true;
    option.confirmed = true;
  }
  return option;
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

  var options = [];
  var seen = {};
  function add(option) {
    var key = option.id;
    if (seen[key]) return;
    seen[key] = true;
    options.push(option);
  }

  if (isAlbumItem) {
    var albumQuery = text || ((itemArtist ? itemArtist + " " : "") + itemTitle).trim();
    var albums = [];
    try {
      albums = await searchAlbums(ctx, albumQuery, limit);
    } catch (error) {
      if (!text) throw error;
    }
    if (albums.length === 0 && text && itemTitle && text !== itemTitle) {
      try {
        albums = await searchAlbums(ctx, ((itemArtist ? itemArtist + " " : "") + itemTitle).trim(), limit);
      } catch (error) {}
    }
    for (var a = 0; a < albums.length && options.length < limit; a++) {
      add(albumOption(albums[a], format, a === 0));
    }
    if (options.length === 0) {
      // No album result. Offer the matching songs instead.
      var fallbackSongs = [];
      try {
        fallbackSongs = await searchSongs(ctx, albumQuery, 5);
      } catch (error) {
        if (!text) throw error;
      }
      for (var fs = 0; fs < fallbackSongs.length; fs++) add(trackOption(fallbackSongs[fs], format, fs === 0));
    }
  } else {
    var songQuery = text || ((itemArtist && itemTitle.toLowerCase().indexOf(itemArtist.toLowerCase()) < 0 ? itemArtist + " " : "") + itemTitle).trim();
    var songs = [];
    try {
      songs = await searchSongs(ctx, songQuery, limit);
    } catch (error) {
      if (!text) throw error;
    }
    for (var s = 0; s < songs.length && options.length < limit; s++) {
      add(trackOption(songs[s], format, s === 0));
    }
    if (!item && text) {
      var albumHits = [];
      try {
        albumHits = await searchAlbums(ctx, text, 5);
      } catch (error) {}
      for (var ah = 0; ah < albumHits.length && options.length < limit; ah++) {
        add(albumOption(albumHits[ah], format, false));
      }
    }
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
        return trackOption({ videoId: ref.id, title: "YouTube Music track", artist: "", album: "", duration: 0 }, format, false);
      }
      return albumOption({ browseId: ref.id, title: "YouTube Music album", artist: "", year: 0 }, format, false);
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
    return rejectSubmission("FFmpeg Download accepts its own YouTube Music options only.");
  }
  var ref = parseUri(inp.uri);
  if (!ref) {
    var fromOption = parseOptionId(clean(inp.optionId, 200));
    if (fromOption) ref = fromOption;
  }
  if (!ref) return rejectSubmission("This link is not a YouTube Music track or album option.");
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
  var format = formatOf(ctx.config);
  var externalId = "ffdl-" + submissionId;
  var job = {
    v: 1,
    submissionId: submissionId,
    externalId: externalId,
    kind: ref.kind,
    targetId: ref.id,
    hints: ref.hints || {},
    name: clean(inp.name, 300) || clean((ref.hints && ref.hints.t) || "", 300) || "FFmpeg Download",
    destination: destination,
    format: format.key,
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
  var token = await discogsToken(ctx);
  if (cfg.discogsToken && token) {
    var dres = await httpCall({
      url: "https://api.discogs.com/database/search?q=test&type=release&per_page=1",
      headers: { "User-Agent": DISCOGS_UA, Authorization: "Discogs token=" + token },
      timeoutMs: 10000
    });
    if (dres.status === 401 || dres.status === 403) {
      checks.push({ id: "credentials", ok: false, problem: "Discogs did not accept this token." });
    } else if (dres.status >= 200 && dres.status < 300) {
      checks.push({ id: "credentials", ok: true });
    } else {
      checks.push({ id: "credentials", ok: false, problem: "Discogs returned status " + dres.status + "." });
    }
  } else {
    checks.push({ id: "credentials", ok: true });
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
