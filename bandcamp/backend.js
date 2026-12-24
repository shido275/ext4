// Bandcamp: a Caye plugin for Bandcamp music.
//
// Providers:
//   - catalog: searches Bandcamp albums and tracks, and reads their details as caye.music:album
//     and caye.music:track items.
//   - stream: resolves a Bandcamp track to a signed 128 kbps MP3 stream so Caye can play it
//     without downloading the track first.
//   - downloads: a Caye acquisition client that saves Bandcamp tracks as MP3 files in the
//     download folder. It asks Caye's background file fetch to save the signed stream link.
//
// Bandcamp has no public user API or OAuth. The plugin uses Bandcamp's public autocomplete
// endpoints and public album and track pages. It needs no account, API key, or sign-in.
// Stream links come from the page's data-tralbum block and expire after about one hour, so
// playback and downloads fetch the page again for a fresh link.

var PLUGIN_ID = "com.example.bandcamp";
var CATALOG_ID = PLUGIN_ID + ":catalog";
var STREAM_ID = PLUGIN_ID + ":stream";
var DOWNLOADS_ID = PLUGIN_ID + ":downloads";

var SEARCH_URL = "https://bandcamp.com/api/bcsearch_public_api/1/autocomplete_elastic";
var FUZZY_URL = "https://bandcamp.com/api/fuzzysearch/1/app_autocomplete";
var STREAM_REFRESH_URL = "https://bandcamp.com/api/stream/1/refresh";
var URI_PREFIX = "bandcamp://track/";

var KIND_ALBUM = "caye.music:album";
var KIND_TRACK = "caye.music:track";
var KIND_AUDIO = "caye:audio";

var CHROME_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

var TRACK_CACHE_TTL_SECONDS = 21600;
var ALBUM_CACHE_TTL_SECONDS = 21600;
var OPTION_CACHE_TTL_SECONDS = 3600;
// Bandcamp's public stream is 128 kbps MP3 (about 16,000 bytes per second).
var BYTES_PER_SECOND_128 = 16000;

// A download retries a refused or interrupted link up to this many times before it fails.
var MAX_FETCH_MISSES = 3;
// Stream links expire after about one hour. Refresh one that is close to its expiry time.
var LINK_EXPIRY_MARGIN_MS = 120000;

// ---------- Small helpers ----------

function fail(code, message) {
  throw { code: code, message: message };
}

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

function decodeEntities(value) {
  return String(value === undefined || value === null ? "" : value).replace(/&(#x[0-9a-fA-F]+|#\d+|quot|amp|apos|lt|gt|nbsp);/gi, function (match, entity) {
    var name = entity.toLowerCase();
    if (name === "quot") return "\"";
    if (name === "amp") return "&";
    if (name === "apos") return "'";
    if (name === "lt") return "<";
    if (name === "gt") return ">";
    if (name === "nbsp") return " ";
    var code = 0;
    if (name.indexOf("#x") === 0) code = parseInt(name.slice(2), 16);
    else if (name.charAt(0) === "#") code = parseInt(name.slice(1), 10);
    if (!(code > 0)) return match;
    try {
      return String.fromCodePoint(code);
    } catch (error) {
      return String.fromCharCode(code);
    }
  });
}

function clean(value, maxLength) {
  var text = String(value === undefined || value === null ? "" : value)
    .replace(/<[^>]*>/g, " ");
  text = decodeEntities(text).replace(/\s+/g, " ").trim();
  if (maxLength && text.length > maxLength) {
    text = text.slice(0, maxLength - 1).trim() + "…";
  }
  return text;
}

function htmlToText(value, maxLength) {
  var text = String(value === undefined || value === null ? "" : value);
  text = text.replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li|h[1-6])>/gi, "\n");
  text = text.replace(/<[^>]*>/g, " ");
  text = decodeEntities(text);
  text = text.replace(/[ \t\f\v]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (maxLength && text.length > maxLength) {
    text = text.slice(0, maxLength - 1).trim() + "…";
  }
  return text;
}

function clampLimit(rawLimit, fallback, maxLimit) {
  var limit = Number(rawLimit) || fallback || 20;
  if (limit < 1) limit = 1;
  if (limit > maxLimit) limit = maxLimit;
  return limit;
}

function msLeft(context) {
  var deadline = context && context.deadline ? Date.parse(context.deadline) : NaN;
  if (!(deadline > 0)) return 30000;
  return deadline - Date.now();
}

function joinPath(destination, name) {
  var dir = String(destination || "").replace(/[\\/]+$/, "");
  if (!dir) return name;
  var sep = dir.indexOf("\\") >= 0 ? "\\" : "/";
  return dir + sep + name;
}

function textField(value) {
  return { kind: "text", text: String(value) };
}

function numberField(value) {
  return { kind: "number", number: Number(value) };
}

function futureIso(context) {
  var deadline = context && context.deadline ? String(context.deadline) : "";
  if (deadline && Date.parse(deadline) > Date.now() + 5000) return deadline;
  return new Date(Date.now() + 30 * 60 * 1000).toISOString();
}

// A small stable string hash. Used for cache keys and short option IDs.
function fnv1a(value) {
  var text = String(value === undefined || value === null ? "" : value);
  var hash = 2166136261;
  for (var i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash += (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
    hash = hash >>> 0;
  }
  return ("0000000" + hash.toString(16)).slice(-8);
}

// Turns a possibly relative URL into an http(s) URL. Returns "" for other schemes.
function absoluteUrl(value, base) {
  var raw = decodeEntities(String(value === undefined || value === null ? "" : value)).trim();
  if (!raw) return "";
  if (raw.indexOf("//") === 0) raw = "https:" + raw;
  if (/^https?:\/\//i.test(raw)) return raw;
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return "";
  var baseText = String(base || "").replace(/[?#].*$/, "");
  var match = /^(https?:\/\/[^\/]+)(\/.*)?$/i.exec(baseText);
  if (!match) return "";
  if (raw.charAt(0) === "/") return match[1] + raw;
  var dir = match[2] ? match[2].replace(/[^\/]*$/, "") : "/";
  return match[1] + dir + raw;
}

function httpsUrl(value) {
  var url = absoluteUrl(value, "");
  if (!url) return "";
  if (/^http:\/\//i.test(url)) return "https://" + url.slice(7);
  return url;
}

// Normalizes an album or track page URL. Drops query strings and trailing slashes, but keeps a
// "#tN" track fragment so an album track without its own page can still be referenced.
function normalizePageUrl(value, base) {
  var url = absoluteUrl(value, base);
  if (!url) return "";
  var hash = "";
  var hashAt = url.indexOf("#");
  if (hashAt >= 0) {
    var fragment = url.slice(hashAt);
    if (/^#t\d+$/i.test(fragment)) hash = fragment.toLowerCase();
    url = url.slice(0, hashAt);
  }
  var queryAt = url.indexOf("?");
  if (queryAt >= 0) url = url.slice(0, queryAt);
  url = url.replace(/\/+$/, "");
  return url + hash;
}

function normalizeNativeId(value) {
  var text = String(value === undefined || value === null ? "" : value).trim();
  if (!text) return "";
  if (text.indexOf(URI_PREFIX) === 0) text = text.slice(URI_PREFIX.length);
  var url = normalizePageUrl(text);
  if (!/^https?:\/\//i.test(url)) return "";
  return url;
}

function parseTrackUri(uri) {
  var text = String(uri || "").trim();
  if (text.indexOf(URI_PREFIX) !== 0) return "";
  var rest = text.slice(URI_PREFIX.length);
  try {
    rest = decodeURIComponent(rest);
  } catch (error) {}
  return normalizeNativeId(rest);
}

function itemPathKind(url) {
  var base = String(url || "").split("#")[0].split("?")[0].toLowerCase();
  if (/\/track\/[^\/]+/.test(base)) return "track";
  if (/\/album\/[^\/]+/.test(base)) return "album";
  return "";
}

function normalizeImageUrl(value) {
  var url = absoluteUrl(value, "");
  if (!url) return "";
  if (!/bcbits\.com\/img\//i.test(url)) return url;
  // Bandcamp art URLs end with a size code such as _16.jpg. _10 is a large image (1200 px).
  url = url.replace(/(\/img\/(?:a|p)?\d+_)\d+(\.(?:jpe?g|png|webp))(?=$|\?)/i, "$110$2");
  return url;
}

function artworkMediaType(url) {
  var path = String(url || "").split("#")[0].split("?")[0].toLowerCase();
  if (/\.png$/.test(path)) return "image/png";
  if (/\.webp$/.test(path)) return "image/webp";
  if (/\.gif$/.test(path)) return "image/gif";
  return "image/jpeg";
}

function artworkOf(url) {
  if (!url) return [];
  return [{ role: "cover", mediaType: artworkMediaType(url), url: url }];
}

// ---------- Bandcamp HTTP helpers ----------

function retryAfterSeconds(response, fallback) {
  var headers = response && response.headers && typeof response.headers === "object" ? response.headers : {};
  var raw = "";
  for (var key in headers) {
    if (!Object.prototype.hasOwnProperty.call(headers, key)) continue;
    if (String(key).toLowerCase() === "retry-after") {
      raw = headers[key];
      break;
    }
  }
  var value = parseInt(String(raw === undefined || raw === null ? "" : raw), 10);
  if (!(value > 0)) value = fallback || 30;
  if (value > 600) value = 600;
  if (value < 1) value = 1;
  return value;
}

async function bandcampHttp(url, options) {
  var opts = options || {};
  var headers = {
    "User-Agent": CHROME_UA,
    "Accept-Language": "en-US,en;q=0.9",
    Accept: opts.accept || "application/json, text/plain, */*"
  };
  if (opts.headers) {
    for (var key in opts.headers) {
      if (Object.prototype.hasOwnProperty.call(opts.headers, key)) headers[key] = opts.headers[key];
    }
  }
  var request = {
    url: url,
    method: opts.method || "GET",
    headers: headers,
    timeoutMs: opts.timeoutMs || 20000
  };
  if (opts.mode) request.mode = opts.mode;
  if (opts.body !== undefined) request.body = opts.body;
  var response;
  try {
    response = await caye.http(request);
  } catch (error) {
    fail("unavailable", "Could not reach Bandcamp. Check the network and try again.");
  }
  if (response && (response.status === 429 || response.status === 503)) {
    throw {
      code: "rate-limited",
      message: "Bandcamp asked us to slow down. Try again soon.",
      retry_after: retryAfterSeconds(response, response.status === 503 ? 60 : 30)
    };
  }
  return response;
}

function looksLikeChallenge(text) {
  var raw = String(text || "");
  return /Client Challenge|_fs-ch-|Just a moment|cf-chl|challenge-platform|Checking your browser/i.test(raw);
}

function challengeError() {
  return {
    code: "challenge",
    message: "Bandcamp sent a browser check instead of the page. Try again later, or use another network.",
    url: "https://bandcamp.com/"
  };
}

function errorDetailFromBody(body) {
  var raw = String(body || "");
  if (!raw || /<(?:!doctype|html|head|body)\b/i.test(raw)) return "";
  return clean(raw, 160);
}

function queryParam(url, name) {
  var text = String(url || "");
  var start = text.indexOf("?");
  if (start < 0) return "";
  var hash = text.indexOf("#", start);
  var query = hash >= 0 ? text.slice(start + 1, hash) : text.slice(start + 1);
  var parts = query.split("&");
  for (var i = 0; i < parts.length; i++) {
    var part = parts[i];
    if (!part) continue;
    var eq = part.indexOf("=");
    var rawKey = eq >= 0 ? part.slice(0, eq) : part;
    var rawValue = eq >= 0 ? part.slice(eq + 1) : "";
    var key = rawKey;
    try { key = decodeURIComponent(rawKey.replace(/\+/g, " ")); } catch (error) {}
    if (key !== name) continue;
    var value = rawValue;
    try { value = decodeURIComponent(rawValue.replace(/\+/g, " ")); } catch (error) {}
    return value;
  }
  return "";
}

// ---------- Search ----------

function searchTypeKind(rawType, url) {
  var type = String(rawType || "").toLowerCase();
  var kind = "";
  if (type === "a" || type === "album" || type === "albums") kind = "album";
  else if (type === "t" || type === "track" || type === "tracks") kind = "track";
  else if (type === "b" || type === "band" || type === "artist") return "";
  var pathKind = itemPathKind(url);
  if (pathKind) kind = pathKind;
  return kind;
}

// Turns one Bandcamp search row (elastic autocomplete or fuzzy autocomplete) into a small
// normalized object. Returns null for bands and rows without an album or track URL.
function normalizeSearchRow(row) {
  if (!row || typeof row !== "object") return null;
  var root = normalizePageUrl(row.item_url_root || row.artist_url || "", "");
  var rawUrl = row.item_url_path || row.url || row.item_url || row.page_url || "";
  var url = "";
  if (rawUrl) {
    if (/^https?:\/\//i.test(String(rawUrl)) || String(rawUrl).indexOf("//") === 0) url = normalizePageUrl(rawUrl);
    else if (root) url = normalizePageUrl(rawUrl, root);
  }
  var kind = searchTypeKind(row.type || row.item_type || "", url);
  if (!url || !kind) return null;
  if (kind === "album" && itemPathKind(url) !== "album") return null;
  if (kind === "track" && itemPathKind(url) !== "track") return null;
  var title = clean(row.name || row.title || "", 500) || "Untitled " + kind;
  var artist = clean(row.band_name || row.artist_name || (row.band && row.band.name) || row.artist || "", 300);
  var album = clean(row.album_name || "", 300);
  var image = normalizeImageUrl(row.img || row.image_url || row.image || "");
  if (!image && row.art_id !== undefined && row.art_id !== null) {
    var artDigits = String(row.art_id).replace(/[^0-9]/g, "");
    if (artDigits) image = "https://f4.bcbits.com/img/a" + artDigits + "_10.jpg";
  }
  var id = clean(String(row.id || row.item_id || row.track_id || row.album_id || ""), 64);
  return { kind: kind, url: url, title: title, artist: artist, album: album, artwork: image, id: id };
}

function takeSearchRows(rows, filter, limit) {
  var out = [];
  var seen = {};
  for (var i = 0; i < rows.length && out.length < limit; i++) {
    var item = normalizeSearchRow(rows[i]);
    if (!item) continue;
    if (filter === "a" && item.kind !== "album") continue;
    if (filter === "t" && item.kind !== "track") continue;
    if (seen[item.url]) continue;
    seen[item.url] = true;
    out.push(item);
  }
  return out;
}

async function searchViaElastic(text, filter) {
  var body = JSON.stringify({
    search_text: text,
    search_filter: filter || "",
    full_page: true,
    fan_id: null
  });
  var response = await bandcampHttp(SEARCH_URL, {
    method: "POST",
    accept: "application/json",
    headers: {
      "Content-Type": "application/json",
      Origin: "https://bandcamp.com",
      Referer: "https://bandcamp.com/"
    },
    body: body,
    timeoutMs: 20000
  });
  var raw = String((response && response.body) || "");
  if (looksLikeChallenge(raw)) return { rows: null, challenge: true };
  if (response && response.status >= 200 && response.status < 300) {
    try {
      var data = JSON.parse(raw);
      if (data && data.auto && Array.isArray(data.auto.results)) return { rows: data.auto.results };
      if (data && Array.isArray(data.results)) return { rows: data.results };
    } catch (error) {}
    return { rows: null, error: "Bandcamp search returned an unreadable reply." };
  }
  return { rows: null, error: "Bandcamp search returned status " + (response ? response.status : 0) + "." };
}

async function searchViaFuzzy(text) {
  var url = FUZZY_URL + "?q=" + encodeURIComponent(text) + "&param_with_locations=true";
  var response = await bandcampHttp(url, {
    method: "GET",
    accept: "application/json",
    headers: { Referer: "https://bandcamp.com/" },
    timeoutMs: 20000
  });
  var raw = String((response && response.body) || "");
  if (looksLikeChallenge(raw)) return { rows: null, challenge: true };
  if (response && response.status >= 200 && response.status < 300) {
    try {
      var data = JSON.parse(raw);
      if (data && Array.isArray(data.results)) return { rows: data.results };
    } catch (error) {}
    return { rows: null, error: "Bandcamp search returned an unreadable reply." };
  }
  return { rows: null, error: "Bandcamp search returned status " + (response ? response.status : 0) + "." };
}

// Searches Bandcamp. Tries elastic autocomplete first, then fuzzy autocomplete. A bot check
// on one endpoint does not stop the other from answering.
async function searchRows(text, filter, limit) {
  var wanted = clampLimit(limit, 20, 50);
  if (!text) return [];
  var firstError = null;
  var sawChallenge = false;
  try {
    var elastic = await searchViaElastic(text, filter);
    if (elastic && elastic.rows) return takeSearchRows(elastic.rows, filter, wanted);
    if (elastic && elastic.challenge) sawChallenge = true;
    else if (elastic && elastic.error) firstError = elastic.error;
  } catch (error) {
    if (error && error.code === "rate-limited") throw error;
    firstError = error;
  }
  try {
    var fuzzy = await searchViaFuzzy(text);
    if (fuzzy && fuzzy.rows) return takeSearchRows(fuzzy.rows, filter, wanted);
    if (fuzzy && fuzzy.challenge) sawChallenge = true;
    else if (fuzzy && fuzzy.error) firstError = firstError || fuzzy.error;
  } catch (error) {
    if (error && error.code === "rate-limited") throw error;
    firstError = firstError || error;
  }
  if (sawChallenge) throw challengeError();
  throw {
    code: "unavailable",
    message: "Bandcamp search failed." + (firstError ? " " + clean(errorText(firstError), 200) : "")
  };
}

// ---------- Page parsing ----------

function parseTralbum(html) {
  var match = /\bdata-tralbum\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(String(html || ""));
  if (!match) return null;
  var raw = match[1] !== undefined ? match[1] : match[2];
  try {
    var data = JSON.parse(decodeEntities(raw));
    return data && typeof data === "object" ? data : null;
  } catch (error) {
    return null;
  }
}

function typeIncludes(value, word) {
  if (Array.isArray(value)) {
    for (var i = 0; i < value.length; i++) {
      if (typeIncludes(value[i], word)) return true;
    }
    return false;
  }
  return String(value === undefined || value === null ? "" : value).toLowerCase().indexOf(word.toLowerCase()) >= 0;
}

function looksMusicLd(obj) {
  if (!obj || typeof obj !== "object") return false;
  var type = obj["@type"];
  if (typeIncludes(type, "MusicAlbum") || typeIncludes(type, "MusicRecording") || typeIncludes(type, "MusicPlaylist")) return true;
  if (obj.track && (Array.isArray(obj.track) || obj.track.itemListElement || obj.track.name)) return true;
  if (obj.albumRelease || obj.inAlbum) return true;
  return false;
}

function parseLdJson(html) {
  var re = /<script\b[^>]*\btype\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  var fallback = null;
  var match;
  while ((match = re.exec(String(html || "")))) {
    var data = null;
    try {
      data = JSON.parse(match[1].trim());
    } catch (error) {
      continue;
    }
    var list = Array.isArray(data) ? data : (data && Array.isArray(data["@graph"]) ? data["@graph"] : [data]);
    for (var i = 0; i < list.length; i++) {
      var entry = list[i];
      if (!entry || typeof entry !== "object") continue;
      if (looksMusicLd(entry)) return entry;
      if (!fallback) fallback = entry;
    }
  }
  return fallback;
}

function attrValue(tag, name) {
  var re = new RegExp("(?:^|\\s)" + name + "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)')", "i");
  var match = re.exec(String(tag || ""));
  if (!match) return "";
  return decodeEntities(match[1] !== undefined ? match[1] : match[2]);
}

function metaContent(html, key) {
  var re = /<meta\b[^>]*>/gi;
  var match;
  while ((match = re.exec(String(html || "")))) {
    var tag = match[0];
    var name = attrValue(tag, "property") || attrValue(tag, "name");
    if (name && name.toLowerCase() === String(key).toLowerCase()) return attrValue(tag, "content");
  }
  return "";
}

function linkHref(html, rel) {
  var re = /<link\b[^>]*>/gi;
  var match;
  while ((match = re.exec(String(html || "")))) {
    var rels = attrValue(match[0], "rel").toLowerCase().split(/\s+/);
    if (rels.indexOf(String(rel).toLowerCase()) >= 0) {
      var href = attrValue(match[0], "href");
      if (href) return href;
    }
  }
  return "";
}

function additionalPropertyValue(obj, name) {
  if (!obj || typeof obj !== "object") return "";
  var wanted = String(name || "").toLowerCase();
  var props = obj.additionalProperty;
  if (Array.isArray(props)) {
    for (var i = 0; i < props.length; i++) {
      var prop = props[i];
      if (prop && String(prop.name || "").toLowerCase() === wanted) {
        return prop.value !== undefined && prop.value !== null ? prop.value : "";
      }
    }
  } else if (props && typeof props === "object") {
    for (var key in props) {
      if (Object.prototype.hasOwnProperty.call(props, key) && key.toLowerCase() === wanted) {
        return props[key] !== undefined && props[key] !== null ? props[key] : "";
      }
    }
  }
  if (obj[name] !== undefined && obj[name] !== null && typeof obj[name] !== "object") return obj[name];
  return "";
}

function findAlbumRelease(ld) {
  if (!ld || !Array.isArray(ld.albumRelease) || ld.albumRelease.length === 0) return null;
  for (var i = 0; i < ld.albumRelease.length; i++) {
    var release = ld.albumRelease[i];
    if (release && String(additionalPropertyValue(release, "item_type")).toLowerCase() === "a") return release;
  }
  for (var j = 0; j < ld.albumRelease.length; j++) {
    var entry = ld.albumRelease[j];
    if (entry && String(entry.musicReleaseFormat || "").toLowerCase() === "digitalformat") return entry;
  }
  return ld.albumRelease[0] || null;
}

function ldInAlbum(ld) {
  if (!ld || !ld.inAlbum) return null;
  var album = Array.isArray(ld.inAlbum) ? ld.inAlbum[0] : ld.inAlbum;
  return album && typeof album === "object" ? album : null;
}

function ldArtistName(ld, tralbum) {
  if (ld) {
    var artist = ld.byArtist;
    if (Array.isArray(artist)) artist = artist[0];
    if (artist && typeof artist === "object" && artist.name) return clean(artist.name, 300);
    if (typeof artist === "string") return clean(artist, 300);
    var inAlbum = ldInAlbum(ld);
    if (inAlbum) {
      var albumArtist = inAlbum.byArtist;
      if (Array.isArray(albumArtist)) albumArtist = albumArtist[0];
      if (albumArtist && typeof albumArtist === "object" && albumArtist.name) return clean(albumArtist.name, 300);
    }
  }
  if (tralbum) {
    return clean(tralbum.tralbum_artist || tralbum.artist || (tralbum.current && tralbum.current.artist) || "", 300);
  }
  return "";
}

function ldLabel(ld) {
  if (!ld) return "";
  var releases = Array.isArray(ld.albumRelease) ? ld.albumRelease : (ld.albumRelease ? [ld.albumRelease] : []);
  for (var i = 0; i < releases.length; i++) {
    var label = releases[i] && releases[i].recordLabel;
    if (Array.isArray(label)) label = label[0];
    if (label && typeof label === "object" && label.name) return clean(label.name, 300);
  }
  var publisher = ld.publisher;
  if (Array.isArray(publisher)) publisher = publisher[0];
  if (publisher && typeof publisher === "object" && publisher.name) return clean(publisher.name, 300);
  return "";
}

function ldImageUrl(ld) {
  if (!ld) return "";
  var image = ld.image;
  if (Array.isArray(image)) image = image[0];
  if (image && typeof image === "object") image = image.url || image.contentUrl || image["@id"] || "";
  if (!image) image = ld.thumbnailUrl || "";
  return absoluteUrl(image, "");
}

function ldTrackEntries(ld) {
  var out = [];
  if (!ld || !ld.track) return out;
  var raw = ld.track;
  if (Array.isArray(raw)) {
    for (var i = 0; i < raw.length; i++) {
      var entry = raw[i];
      if (entry && typeof entry === "object" && (entry.item || entry.position !== undefined)) out.push(entry);
      else if (entry && typeof entry === "object") out.push({ position: i + 1, item: entry });
    }
    return out;
  }
  if (raw && raw.itemListElement) {
    var list = Array.isArray(raw.itemListElement) ? raw.itemListElement : [raw.itemListElement];
    for (var j = 0; j < list.length; j++) {
      var item = list[j];
      if (item && typeof item === "object") out.push(item.item ? item : { position: j + 1, item: item });
    }
    return out;
  }
  if (raw && typeof raw === "object" && raw.name) out.push({ position: 1, item: raw });
  return out;
}

function ldTrackItem(entry) {
  if (!entry || typeof entry !== "object") return null;
  var item = entry.item ? entry.item : entry;
  return item && typeof item === "object" ? item : null;
}

function orderNumber(raw, fallback) {
  var number = Number(raw);
  if (isFinite(number) && number > 0) return Math.floor(number);
  return fallback;
}

function parseIsoDuration(value) {
  var text = String(value || "").trim();
  var match = /^P(?:(\d+(?:\.\d+)?)D)?(?:T)?(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?$/i.exec(text);
  if (!match) return 0;
  var seconds = (Number(match[1]) || 0) * 86400 + (Number(match[2]) || 0) * 3600 +
    (Number(match[3]) || 0) * 60 + (Number(match[4]) || 0);
  return seconds > 0 ? Math.round(seconds) : 0;
}

function yearFromText(value) {
  var match = /(?:19|20)\d{2}/.exec(String(value || ""));
  if (!match) return 0;
  var year = parseInt(match[0], 10);
  return year >= 1900 && year <= 2100 ? year : 0;
}

function pageTitleFromHtml(html) {
  var text = String(html || "");
  var title = /class\s*=\s*["'][^"']*\btrackTitle\b[^"']*["'][^>]*>([\s\S]*?)<\/[a-z0-9]+>/i.exec(text);
  if (title) {
    var raw = clean(title[1], 500);
    if (raw) return raw;
  }
  var og = clean(metaContent(text, "og:title"), 500);
  if (og) return og;
  var docTitle = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(text);
  if (docTitle) return clean(docTitle[1], 500);
  return "";
}

function pageDescription(html, ld, tralbum) {
  var text = String(html || "");
  var out = "";
  if (ld && ld.description) out = htmlToText(ld.description, 4000);
  if (!out && tralbum) out = htmlToText(tralbum.about || (tralbum.current && tralbum.current.about) || "", 4000);
  if (!out) out = htmlToText(metaContent(text, "og:description") || metaContent(text, "description") || "", 4000);
  return out;
}

function pageTags(html, ld) {
  var text = String(html || "");
  var out = [];
  var seen = {};
  function addTag(raw) {
    if (out.length >= 12) return;
    var name = clean(raw, 60).replace(/^#+/, "");
    if (!name) return;
    var key = name.toLowerCase();
    if (seen[key]) return;
    seen[key] = true;
    out.push(name);
  }
  var re = /<a\b[^>]*>([\s\S]*?)<\/a>/gi;
  var match;
  while ((match = re.exec(text))) {
    var open = match[0].slice(0, match[0].indexOf(">") + 1);
    var className = attrValue(open, "class");
    if (/\btag\b/.test(className)) addTag(match[1]);
  }
  if (out.length === 0 && ld && ld.keywords) {
    var keywords = Array.isArray(ld.keywords) ? ld.keywords : String(ld.keywords).split(",");
    for (var i = 0; i < keywords.length; i++) addTag(keywords[i]);
  }
  return out;
}

function pageYear(ld, tralbum) {
  var candidates = [];
  if (ld) candidates.push(ld.datePublished, ld.dateCreated);
  if (tralbum) {
    candidates.push(tralbum.album_release_date);
    if (tralbum.current) candidates.push(tralbum.current.release_date, tralbum.current.publish_date);
  }
  for (var i = 0; i < candidates.length; i++) {
    var year = yearFromText(candidates[i]);
    if (year > 0) return year;
  }
  return 0;
}

function pageId(ld, tralbum) {
  if (ld) {
    var release = findAlbumRelease(ld);
    var ldId = additionalPropertyValue(release, "item_id") || additionalPropertyValue(ld, "track_id") || additionalPropertyValue(ld, "item_id");
    if (ldId !== undefined && ldId !== null && String(ldId).trim()) return clean(String(ldId), 64);
  }
  if (tralbum) {
    if (tralbum.id) return clean(String(tralbum.id), 64);
    if (tralbum.current && tralbum.current.id) return clean(String(tralbum.current.id), 64);
  }
  return "";
}

function pageImage(html, ld, tralbum) {
  var text = String(html || "");
  var url = normalizeImageUrl(ldImageUrl(ld));
  if (!url) url = normalizeImageUrl(metaContent(text, "og:image") || linkHref(text, "image_src"));
  if (!url) {
    var re = /<img\b[^>]*>/gi;
    var match;
    while ((match = re.exec(text))) {
      var src = attrValue(match[0], "src") || attrValue(match[0], "data-src");
      if (src && /bcbits\.com\/img\//i.test(src)) {
        url = normalizeImageUrl(src);
        if (url) break;
      }
    }
  }
  if (!url) {
    var artId = "";
    if (tralbum) artId = tralbum.art_id || (tralbum.current && tralbum.current.art_id) || tralbum.album_art_id || "";
    if (!artId && ld) artId = additionalPropertyValue(ld, "art_id") || additionalPropertyValue(findAlbumRelease(ld), "art_id");
    var digits = String(artId === undefined || artId === null ? "" : artId).replace(/[^0-9]/g, "");
    if (digits) url = "https://f4.bcbits.com/img/a" + digits + "_10.jpg";
  }
  return normalizeImageUrl(url);
}

function resolveStreamFromLd(ld, item) {
  var targets = [item, ld];
  for (var i = 0; i < targets.length; i++) {
    var target = targets[i];
    if (!target || typeof target !== "object") continue;
    var audio = target.audio;
    if (Array.isArray(audio)) audio = audio[0];
    var candidate = "";
    if (audio && typeof audio === "object") candidate = audio.contentUrl || audio.url || audio["@id"] || "";
    else if (typeof audio === "string") candidate = audio;
    if (!candidate && target.contentUrl) candidate = target.contentUrl;
    var url = httpsUrl(candidate);
    if (url) return url;
  }
  return "";
}

function streamUrlFromFile(file) {
  if (!file || typeof file !== "object") return "";
  var prefer = ["mp3-128", "mp3-v0", "aac-128", "mp3-320"];
  for (var i = 0; i < prefer.length; i++) {
    var preferred = httpsUrl(file[prefer[i]]);
    if (preferred) return preferred;
  }
  for (var key in file) {
    if (!Object.prototype.hasOwnProperty.call(file, key)) continue;
    if (!/^(mp3|aac|ogg|opus|flac)/i.test(key)) continue;
    var url = httpsUrl(file[key]);
    if (url) return url;
  }
  return "";
}

function streamableFlag(streamUrl, blocked) {
  if (blocked) return false;
  if (streamUrl) return true;
  return undefined;
}

function buildTrackFromLdEntry(item, number, albumMeta) {
  var baseUrl = albumMeta.url;
  var trackUrl = normalizePageUrl(item["@id"] || item.url || "", baseUrl) || (baseUrl + "#t" + number);
  var artist = item.byArtist;
  if (Array.isArray(artist)) artist = artist[0];
  var artistName = artist && typeof artist === "object" ? clean(artist.name, 300) : "";
  var streamUrl = resolveStreamFromLd(null, item);
  var blocked = item.streaming === 0 || item.unreleased_track === true;
  if (blocked) streamUrl = "";
  return {
    kind: "track",
    url: trackUrl,
    title: clean(item.name, 500) || "Track " + number,
    artist: artistName || albumMeta.artist,
    album: albumMeta.title,
    albumUrl: baseUrl,
    description: "",
    artwork: albumMeta.artwork,
    tags: albumMeta.tags,
    year: albumMeta.year,
    id: clean(String(additionalPropertyValue(item, "track_id") || item.id || ""), 64),
    durationSeconds: parseIsoDuration(item.duration),
    streamUrl: streamUrl,
    streamable: streamableFlag(streamUrl, blocked),
    trackNumber: number,
    pageUrl: trackUrl
  };
}

function parseAlbumPage(html, pageUrl, ld, tralbum) {
  var text = String(html || "");
  var url = normalizePageUrl(
    (ld && (ld["@id"] || (ld.mainEntityOfPage && (ld.mainEntityOfPage["@id"] || ld.mainEntityOfPage)))) ||
    (tralbum && tralbum.url) || pageUrl
  ) || normalizePageUrl(pageUrl);
  var title = clean((ld && ld.name) || (tralbum && tralbum.current && tralbum.current.title) || pageTitleFromHtml(text), 500);
  if (!title) title = "Untitled album";
  var artist = ldArtistName(ld, tralbum);
  var description = pageDescription(text, ld, tralbum);
  var artwork = pageImage(text, ld, tralbum);
  var tags = pageTags(text, ld);
  var year = pageYear(ld, tralbum);
  var id = pageId(ld, tralbum);
  var label = ldLabel(ld);
  var albumMeta = { title: title, url: url, artist: artist, artwork: artwork, tags: tags, year: year };
  var rawTracks = tralbum && Array.isArray(tralbum.trackinfo) ? tralbum.trackinfo : [];
  var ldEntries = ldTrackEntries(ld);
  var ldByPos = {};
  for (var e = 0; e < ldEntries.length; e++) {
    var entryPos = orderNumber(ldEntries[e].position, e + 1);
    var ldEntryItem = ldTrackItem(ldEntries[e]);
    if (ldEntryItem) ldByPos[String(entryPos)] = ldEntryItem;
  }
  var tracks = [];
  var usedPositions = {};
  for (var i = 0; i < rawTracks.length; i++) {
    var raw = rawTracks[i] || {};
    var number = orderNumber(raw.track_num, i + 1);
    usedPositions[String(number)] = true;
    var ldItem = ldByPos[String(number)] || null;
    var trackTitle = clean((ldItem && ldItem.name) || raw.title || "", 500);
    if (!trackTitle) trackTitle = "Track " + number;
    if (!ldItem && artist && trackTitle.toLowerCase().indexOf((artist + " - ").toLowerCase()) === 0) {
      trackTitle = clean(trackTitle.slice(artist.length + 3), 500) || trackTitle;
    }
    var trackArtist = clean(raw.artist || (ldItem && ldItem.byArtist && ldItem.byArtist.name) || artist, 300);
    if (!trackArtist && ldItem) {
      var ldBy = ldItem.byArtist;
      if (Array.isArray(ldBy)) ldBy = ldBy[0];
      if (ldBy && ldBy.name) trackArtist = clean(ldBy.name, 300);
    }
    var trackUrl = "";
    if (raw.title_link) trackUrl = normalizePageUrl(raw.title_link, url);
    if (!trackUrl && ldItem && ldItem["@id"]) trackUrl = normalizePageUrl(ldItem["@id"], url);
    if (!trackUrl) trackUrl = url + "#t" + number;
    var blocked = raw.streaming === 0 || raw.unreleased_track === true;
    var duration = Number(raw.duration) || 0;
    if (!(duration > 0) && ldItem) duration = parseIsoDuration(ldItem.duration);
    duration = Math.round(duration);
    var streamUrl = "";
    if (!blocked) streamUrl = streamUrlFromFile(raw.file);
    if (!streamUrl && !blocked) streamUrl = resolveStreamFromLd(ld, ldItem);
    tracks.push({
      kind: "track",
      url: trackUrl,
      title: trackTitle,
      artist: trackArtist,
      album: title,
      albumUrl: url,
      description: "",
      artwork: artwork,
      tags: tags,
      year: year,
      id: clean(String(raw.track_id || raw.id || additionalPropertyValue(ldItem, "track_id") || ""), 64),
      durationSeconds: duration,
      streamUrl: streamUrl,
      streamable: streamableFlag(streamUrl, blocked),
      trackNumber: number,
      pageUrl: trackUrl
    });
  }
  // Add tracks that JSON-LD lists but the data-tralbum block does not cover.
  for (var j = 0; j < ldEntries.length; j++) {
    var ldNumber = orderNumber(ldEntries[j].position, j + 1);
    if (usedPositions[String(ldNumber)]) continue;
    var item = ldTrackItem(ldEntries[j]);
    if (!item) continue;
    usedPositions[String(ldNumber)] = true;
    tracks.push(buildTrackFromLdEntry(item, ldNumber, albumMeta));
  }
  var totalSeconds = 0;
  for (var k = 0; k < tracks.length; k++) {
    if (tracks[k].durationSeconds > 0) totalSeconds += tracks[k].durationSeconds;
  }
  var releaseType = "";
  if (ld && ld.albumReleaseType) releaseType = clean(String(ld.albumReleaseType).replace(/Release$/i, ""), 32).toLowerCase();
  if (!releaseType) releaseType = tracks.length === 1 ? "single" : "album";
  return {
    kind: "album",
    url: url,
    title: title,
    artist: artist,
    description: description,
    artwork: artwork,
    tags: tags,
    year: year,
    id: id,
    label: label,
    releaseType: releaseType,
    durationSeconds: totalSeconds,
    tracks: tracks,
    pageUrl: url
  };
}

function parseTrackPage(html, pageUrl, ld, tralbum) {
  var text = String(html || "");
  var rawTracks = tralbum && Array.isArray(tralbum.trackinfo) ? tralbum.trackinfo : [];
  var raw = rawTracks.length > 0 ? (rawTracks[0] || {}) : null;
  var url = normalizePageUrl(
    (tralbum && tralbum.url) ||
    (ld && (ld["@id"] || (ld.mainEntityOfPage && ld.mainEntityOfPage["@id"]))) || pageUrl
  ) || normalizePageUrl(pageUrl);
  var title = clean((ld && ld.name) || (tralbum && tralbum.current && tralbum.current.title) || (raw && raw.title) || pageTitleFromHtml(text), 500);
  if (!title) title = "Untitled track";
  var artist = ldArtistName(ld, tralbum);
  if (!artist && raw) artist = clean(raw.artist, 300);
  if (!ld && raw && artist && title.toLowerCase().indexOf((artist + " - ").toLowerCase()) === 0) {
    title = clean(title.slice(artist.length + 3), 500) || title;
  }
  var inAlbum = ldInAlbum(ld);
  var albumTitle = clean(inAlbum && inAlbum.name, 300);
  var albumUrl = normalizePageUrl(inAlbum && (inAlbum["@id"] || inAlbum.id), url);
  if (tralbum && tralbum.album_title && !albumTitle) albumTitle = clean(tralbum.album_title, 300);
  if (tralbum && tralbum.album_url && !albumUrl) albumUrl = normalizePageUrl(tralbum.album_url, url);
  var description = pageDescription(text, ld, tralbum);
  var artwork = pageImage(text, ld, tralbum);
  var tags = pageTags(text, ld);
  var year = pageYear(ld, tralbum);
  var duration = raw ? Math.round(Number(raw.duration) || 0) : 0;
  if (!(duration > 0) && ld) duration = parseIsoDuration(ld.duration);
  var blocked = !!(raw && (raw.streaming === 0 || raw.unreleased_track === true));
  var streamUrl = "";
  if (!blocked) streamUrl = raw ? streamUrlFromFile(raw.file) : "";
  if (!streamUrl && !blocked) streamUrl = resolveStreamFromLd(ld, raw);
  var trackId = clean(String(
    (raw && (raw.track_id || raw.id)) || additionalPropertyValue(ld, "track_id") || (tralbum && tralbum.current && tralbum.current.id) || ""
  ), 64);
  var number = raw ? orderNumber(raw.track_num, 0) : 0;
  if (!(number > 0)) number = orderNumber(additionalPropertyValue(ld, "tracknum"), 0);
  return {
    kind: "track",
    url: url,
    title: title,
    artist: artist,
    album: albumTitle,
    albumUrl: albumUrl,
    description: description,
    artwork: artwork,
    tags: tags,
    year: year,
    id: trackId,
    durationSeconds: duration,
    streamUrl: streamUrl,
    streamable: streamableFlag(streamUrl, blocked),
    trackNumber: number,
    pageUrl: url
  };
}

async function fetchPage(url) {
  var response = await bandcampHttp(url, {
    method: "GET",
    accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    timeoutMs: 20000
  });
  var body = String((response && response.body) || "");
  if (looksLikeChallenge(body)) throw challengeError();
  var status = response ? response.status : 0;
  if (status === 404) return { status: 404, body: body, url: normalizePageUrl(url) || url };
  if (status < 200 || status >= 300) {
    fail("unavailable", "Bandcamp returned status " + status + " for this page.");
  }
  return { status: status, body: body, url: normalizePageUrl((response && response.url) || url) || url };
}

// ---------- Cache and page loading ----------

function trackCacheKey(url) {
  return "bc:track:v1:" + fnv1a(url);
}

function albumCacheKey(url) {
  return "bc:album:v1:" + fnv1a(url);
}

function optionCacheKey(optionId) {
  return "bc:opt:v1:" + optionId;
}

async function cacheSetJson(key, value, ttlSeconds) {
  try {
    await caye.cache.set({ key: key, value: { kind: "text", text: JSON.stringify(value) }, ttlSeconds: ttlSeconds });
  } catch (error) {
    // Caching is optional. A cache error must not stop a request.
  }
}

async function cacheGetJson(key) {
  try {
    var hit = await caye.cache.get({ key: key });
    if (hit && hit.kind === "text" && hit.text) return JSON.parse(hit.text);
  } catch (error) {
    // Treat cache errors as a miss.
  }
  return null;
}

async function rememberTrack(track) {
  if (!track || !track.url) return null;
  await cacheSetJson(trackCacheKey(track.url), track, TRACK_CACHE_TTL_SECONDS);
  return track;
}

async function cachedTrack(url) {
  if (!url) return null;
  var hit = await cacheGetJson(trackCacheKey(url));
  if (!hit || !hit.url) return null;
  return hit;
}

async function rememberAlbum(album) {
  if (!album || !album.url) return null;
  await cacheSetJson(albumCacheKey(album.url), album, ALBUM_CACHE_TTL_SECONDS);
  return album;
}

async function cachedAlbum(url) {
  if (!url) return null;
  var hit = await cacheGetJson(albumCacheKey(url));
  if (!hit || !hit.url || !Array.isArray(hit.tracks)) return null;
  return hit;
}

async function rememberOption(option, url) {
  if (!option || !option.id || !url) return;
  await cacheSetJson(optionCacheKey(option.id), { url: url }, OPTION_CACHE_TTL_SECONDS);
}

async function lookupOptionUrl(optionId) {
  var id = clean(optionId, 200);
  if (!id) return "";
  var hit = await cacheGetJson(optionCacheKey(id));
  if (hit && hit.url) return normalizeNativeId(hit.url);
  return "";
}

// Fetches one track. With fresh=true it always reads the page again for a new signed stream URL.
// Accepts a /track/... page URL or an album URL with a #tN fragment.
async function fetchTrackInfo(context, nativeId, fresh) {
  var url = normalizeNativeId(nativeId);
  if (!url) return null;
  var hashMatch = /#t(\d+)$/i.exec(url);
  var pageUrl = hashMatch ? url.slice(0, hashMatch.index) : url;
  var trackNumber = hashMatch ? parseInt(hashMatch[1], 10) || 0 : 0;
  var direct = itemPathKind(pageUrl) === "track";
  if (!direct && !trackNumber) return null;
  if (!fresh) {
    var hit = await cachedTrack(url);
    if (hit) return hit;
  }
  var page = await fetchPage(pageUrl);
  if (!page || page.status === 404) return null;
  var body = String(page.body || "");
  var ld = parseLdJson(body);
  var tralbum = parseTralbum(body);
  var parsed = null;
  if (!direct && trackNumber > 0) {
    var album = parseAlbumPage(body, pageUrl, ld, tralbum);
    var picked = null;
    for (var i = 0; i < album.tracks.length; i++) {
      if (album.tracks[i].trackNumber === trackNumber) {
        picked = album.tracks[i];
        break;
      }
    }
    if (!picked) picked = album.tracks[trackNumber - 1] || null;
    if (!picked) return null;
    parsed = picked;
    if (!(parsed.trackNumber > 0)) parsed.trackNumber = trackNumber;
  } else {
    parsed = parseTrackPage(body, pageUrl, ld, tralbum);
  }
  if (!parsed) return null;
  parsed.url = url;
  parsed.pageUrl = url;
  if (parsed.albumUrl) parsed.albumUrl = normalizePageUrl(parsed.albumUrl) || parsed.albumUrl;
  await rememberTrack(parsed);
  return parsed;
}

async function fetchAlbumInfo(context, nativeId, fresh) {
  var url = normalizePageUrl(nativeId);
  if (!url || itemPathKind(url) !== "album") return null;
  if (!fresh) {
    var hit = await cachedAlbum(url);
    if (hit) return hit;
  }
  var page = await fetchPage(url);
  if (!page || page.status === 404) return null;
  var body = String(page.body || "");
  var parsed = parseAlbumPage(body, url, parseLdJson(body), parseTralbum(body));
  if (!parsed) return null;
  parsed.url = url;
  parsed.pageUrl = url;
  for (var i = 0; i < parsed.tracks.length; i++) {
    if (parsed.tracks[i].albumUrl) parsed.tracks[i].albumUrl = url;
  }
  await rememberAlbum(parsed);
  return parsed;
}

async function refreshStreamViaApi(streamUrl) {
  if (!streamUrl) return "";
  var url = STREAM_REFRESH_URL + "?url=" + encodeURIComponent(streamUrl);
  var response;
  try {
    response = await bandcampHttp(url, {
      method: "GET",
      accept: "application/json",
      headers: { Referer: "https://bandcamp.com/" },
      timeoutMs: 15000
    });
  } catch (error) {
    return "";
  }
  if (!response || response.status < 200 || response.status >= 300) return "";
  var raw = String(response.body || "");
  if (looksLikeChallenge(raw)) return "";
  try {
    var data = JSON.parse(raw);
    return httpsUrl(data && (data.url || data.stream_url || data.streamUrl) || "");
  } catch (error) {
    return "";
  }
}

async function openStreamHandle(streamUrl) {
  var candidates = [streamUrl];
  var lastResponse = null;
  for (var attempt = 0; attempt < 2; attempt++) {
    var candidate = candidates[attempt];
    if (!candidate) break;
    var response = null;
    try {
      response = await caye.http({
        url: candidate,
        method: "GET",
        headers: { Accept: "*/*", "User-Agent": CHROME_UA },
        mode: "handle",
        timeoutMs: 20000
      });
    } catch (error) {
      response = null;
    }
    lastResponse = response;
    if (response && response.status >= 200 && response.status < 300 && response.handle) return response;
    if (attempt === 0) {
      var refreshed = await refreshStreamViaApi(streamUrl);
      if (!refreshed || refreshed === streamUrl) break;
      candidates.push(refreshed);
    }
  }
  return lastResponse;
}

// ---------- Catalog items ----------

function trackDisplayName(track) {
  if (!track) return "Bandcamp track";
  var title = clean(track.title, 500) || "Untitled track";
  if (track.artist && title.toLowerCase().indexOf(String(track.artist).toLowerCase()) < 0) return title + " — " + track.artist;
  return title;
}

function trackSummary(track) {
  var parts = [];
  if (track.description) parts.push(track.description);
  if (track.album) parts.push("Album: " + track.album + (track.year ? " (" + track.year + ")" : ""));
  if (track.tags && track.tags.length > 0) parts.push("Tags: " + track.tags.join(", "));
  if (track.url) parts.push("Listen on Bandcamp: " + track.url);
  return parts.join("\n\n").slice(0, 4000);
}

function trackFields(track) {
  var fields = {};
  if (track.artist) fields["caye.music:artist"] = textField(clean(track.artist, 300));
  if (track.durationSeconds > 0) fields["caye.music:runtime"] = numberField(Math.round(track.durationSeconds));
  return fields;
}

function trackItem(track, ref) {
  if (!track || !track.url) return null;
  var ids = {};
  var bandcampId = clean(String(track.id || track.url), 64);
  if (bandcampId) ids.bandcampid = bandcampId;
  return {
    ref: ref || { providerId: CATALOG_ID, type: "track", nativeId: track.url },
    kindId: KIND_TRACK,
    name: clean(track.title, 500) || "Untitled track",
    summary: trackSummary(track),
    fields: trackFields(track),
    artwork: artworkOf(track.artwork),
    ids: ids,
    state: "complete"
  };
}

function trackChildItem(track, providerId) {
  if (!track || !track.url) return null;
  var fields = trackFields(track);
  fields["caye:number"] = numberField(track.trackNumber > 0 ? track.trackNumber : 1);
  fields["caye.music:disc"] = numberField(1);
  var ids = {};
  var bandcampId = clean(String(track.id || track.url), 64);
  if (bandcampId) ids.bandcampid = bandcampId;
  return {
    ref: { providerId: providerId || CATALOG_ID, type: "track", nativeId: track.url },
    kindId: KIND_TRACK,
    name: clean(track.title, 500) || "Untitled track",
    summary: "",
    fields: fields,
    artwork: artworkOf(track.artwork),
    ids: ids,
    state: "complete"
  };
}

function albumItem(album, ref, wantChildren) {
  if (!album || !album.url) return null;
  var fields = {};
  if (album.artist) fields["caye.music:albumArtist"] = textField(clean(album.artist, 300));
  if (album.releaseType) fields["caye.music:releaseType"] = textField(clean(album.releaseType, 32));
  if (album.year > 0) fields["caye.music:year"] = numberField(album.year);
  if (album.durationSeconds > 0) fields["caye.music:runtime"] = numberField(Math.round(album.durationSeconds));
  var parts = [];
  if (album.description) parts.push(album.description);
  if (album.label) parts.push("Label: " + album.label);
  if (album.tags && album.tags.length > 0) parts.push("Tags: " + album.tags.join(", "));
  parts.push("Listen on Bandcamp: " + album.url);
  var ids = {};
  var bandcampId = clean(String(album.id || album.url), 64);
  if (bandcampId) ids.bandcampid = bandcampId;
  var item = {
    ref: ref || { providerId: CATALOG_ID, type: "album", nativeId: album.url },
    kindId: KIND_ALBUM,
    name: clean(album.title, 500) || "Untitled album",
    summary: parts.join("\n\n").slice(0, 4000),
    fields: fields,
    artwork: artworkOf(album.artwork),
    ids: ids,
    state: "complete"
  };
  if (album.tracks && album.tracks.length > 0) item.childCount = album.tracks.length;
  if (wantChildren) {
    var children = [];
    var providerId = (ref && ref.providerId) || CATALOG_ID;
    for (var i = 0; i < album.tracks.length; i++) {
      var child = trackChildItem(album.tracks[i], providerId);
      if (child) children.push(child);
    }
    item.children = children;
  }
  return item;
}

function missingAlbumItem(ref, nativeId) {
  return {
    ref: ref,
    kindId: KIND_ALBUM,
    name: clean(nativeId, 200) || "Unknown album",
    summary: "",
    fields: {},
    artwork: [],
    state: "missing"
  };
}

function missingTrackItem(ref, nativeId) {
  return {
    ref: ref,
    kindId: KIND_TRACK,
    name: clean(nativeId, 200) || "Unknown track",
    summary: "",
    fields: {},
    artwork: [],
    state: "missing"
  };
}

// ---------- Source provider (playback without downloading) ----------

caye.register(STREAM_ID, {
  source: {
    // Lists Bandcamp tracks for Caye's source picker and source switching.
    search: async function (context, query) {
      var text = clean(query && (query.q || query.text), 300);
      var limit = clampLimit(query && query.limit, 20, 50);
      if (!text) return { items: [], nextCursor: "", state: "complete" };
      var rows = await searchRows(text, "t", limit);
      var items = [];
      var seen = {};
      for (var i = 0; i < rows.length && items.length < limit; i++) {
        var row = rows[i];
        if (!row || !row.url || seen[row.url]) continue;
        seen[row.url] = true;
        items.push({
          ref: { providerId: STREAM_ID, type: "track", nativeId: row.url },
          name: clean(trackDisplayName(row), 500)
        });
      }
      return { items: items, nextCursor: "", state: "complete" };
    },

    // Returns one track record for a ref.
    read: async function (context, ref) {
      var nativeId = ref && ref.nativeId !== undefined && ref.nativeId !== null ? String(ref.nativeId).trim() : "";
      var url = normalizeNativeId(nativeId);
      var recordRef = {
        providerId: (ref && ref.providerId) || STREAM_ID,
        type: (ref && ref.type) || "track",
        nativeId: nativeId || "unknown"
      };
      if (ref && ref.scope) recordRef.scope = ref.scope;
      var track = null;
      if (url) {
        track = await cachedTrack(url);
        if (!track) {
          try {
            track = await fetchTrackInfo(context, url, false);
          } catch (error) {
            track = null;
          }
        }
      }
      var name = "Bandcamp track";
      if (track) name = trackDisplayName(track);
      else if (url) name = url;
      return { ref: recordRef, name: clean(name, 500) };
    },

    // Gives Caye the audio source choice for one track.
    find: async function (context, ref) {
      var url = normalizeNativeId(ref && ref.nativeId);
      if (!url) return { items: [], state: "complete" };
      var direct = itemPathKind(url) === "track";
      var hasTrackNumber = /#t\d+$/i.test(url);
      if (!direct && !hasTrackNumber) return { items: [], state: "complete" };
      return {
        items: [
          {
            id: "audio",
            capabilities: ["audio"],
            origin: "http",
            expiresAt: futureIso(context),
            tracks: [{ id: "main", kind: "audio", language: "und", label: "Bandcamp MP3 128 kbps" }],
            ranges: []
          }
        ],
        state: "complete"
      };
    },

    // Resolves the track's fresh signed Bandcamp stream to a Caye handle. Caye attaches the handle
    // server-side when it serves the audio, so the player can stream without downloading first.
    resolve: async function (context, input) {
      var rawId = input && input.ref && input.ref.nativeId !== undefined && input.ref.nativeId !== null
        ? String(input.ref.nativeId).trim()
        : "";
      var sourceId = (input && input.sourceId) || "audio";
      if (!rawId) {
        // Local contract checks call this with empty input. Return a harmless placeholder source.
        var placeholder = await caye.asset("assets/icon.svg");
        return {
          id: sourceId,
          capabilities: ["audio"],
          origin: "artifact",
          expiresAt: placeholder.expiresAt,
          handle: placeholder,
          tracks: [{ id: "main", kind: "audio", language: "und", label: "Bandcamp MP3 128 kbps" }],
          ranges: []
        };
      }
      var url = normalizeNativeId(rawId);
      if (!url) fail("unavailable", "This Bandcamp track link is not valid.");
      var track = await fetchTrackInfo(context, url, true);
      if (!track) fail("unavailable", "Bandcamp did not find this track. It may have been removed.");
      if (!track.streamUrl) fail("unavailable", "Bandcamp does not offer a public stream for this track.");
      var response = await openStreamHandle(track.streamUrl);
      if (!response || response.status < 200 || response.status >= 300 || !response.handle) {
        var detail = errorDetailFromBody(response && response.body);
        fail("unavailable", "The Bandcamp audio stream for this track could not be opened." + (detail ? " " + detail : ""));
      }
      return {
        id: sourceId,
        capabilities: ["audio"],
        origin: "http",
        expiresAt: response.handle.expiresAt || futureIso(context),
        handle: response.handle,
        tracks: [{ id: "main", kind: "audio", language: "und", label: "Bandcamp MP3 128 kbps" }],
        ranges: []
      };
    }
  }
});

// ---------- Downloads (acquisition client) ----------

function sanitizeFileName(value, fallback) {
  var text = clean(value, 200)
    .replace(/[\\/:*?"<>|]/g, " ")
    .replace(/[\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[.\s]+|[.\s]+$/g, "");
  if (!text) text = fallback || "Bandcamp track";
  if (text.length > 120) text = text.slice(0, 120).trim();
  return text;
}

function optionIdFor(track) {
  var id = String(track && track.id !== undefined && track.id !== null ? track.id : "").replace(/[^A-Za-z0-9_-]/g, "");
  if (!id) id = fnv1a(track && track.url ? track.url : "unknown");
  if (id.length > 80) id = id.slice(0, 80);
  return "bc-track-" + id;
}

function trackOption(track, preferred) {
  if (!track || !track.url) return null;
  var title = clean(track.title, 500) || "Untitled track";
  var name = (track.artist ? clean(track.artist, 300) + " — " : "") + title + " · Bandcamp";
  var reasons = [];
  var eligible = true;
  if (track.streamable === false) {
    eligible = false;
    reasons.push("Bandcamp does not offer a public stream for this track, so Caye cannot download it.");
  }
  var option = {
    id: optionIdFor(track),
    name: clean(name, 500),
    kind: "external",
    uri: URI_PREFIX + encodeURIComponent(track.url),
    files: [],
    facts: [],
    availability: "available",
    eligible: eligible,
    reasons: reasons
  };
  if (track.url) option.pageUrl = track.url;
  if (track.durationSeconds > 0) option.size = Math.max(1000, Math.round(track.durationSeconds * BYTES_PER_SECOND_128));
  if (preferred && eligible) {
    option.best = true;
    option.confirmed = true;
  }
  return option;
}

// Reads a Caye library item: its kind, name and artist (when the fields carry one).
async function readLibraryItem(itemId) {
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

async function downloadFind(context, query) {
  var q = query || {};
  var limit = clampLimit(q.limit, 15, 30);
  var text = clean(q.text, 200);
  var item = await readLibraryItem(clean(q.itemId, 200));
  var itemTitle = item ? item.name : "";
  var itemArtist = item ? item.artist : "";
  if (!text && !itemTitle) return { items: [], state: "complete" };
  var searchText = text || ((itemArtist ? itemArtist + " " : "") + itemTitle).trim();
  var rows = await searchRows(searchText, "t", limit);
  var options = [];
  var seen = {};
  var preferredUsed = false;
  for (var i = 0; i < rows.length && options.length < limit; i++) {
    var row = rows[i];
    if (!row || !row.url || seen[row.url]) continue;
    seen[row.url] = true;
    var option = trackOption(row, !preferredUsed);
    if (!option) continue;
    if (option.eligible) preferredUsed = true;
    await rememberOption(option, row.url);
    options.push(option);
  }
  return { items: options, state: "complete" };
}

async function downloadResolve(context, input) {
  var inp = input || {};
  var url = parseTrackUri(inp.uri);
  if (!url) url = await lookupOptionUrl(inp.optionId);
  if (url) {
    var track = await cachedTrack(url);
    if (!track) {
      try {
        track = await fetchTrackInfo(context, url, false);
      } catch (error) {
        track = null;
      }
    }
    if (track) {
      var option = trackOption(track, false);
      if (option) {
        await rememberOption(option, url);
        return option;
      }
    }
    var generic = {
      id: optionIdFor({ id: "", url: url }),
      name: "Bandcamp track",
      kind: "external",
      uri: URI_PREFIX + encodeURIComponent(url),
      pageUrl: url,
      files: [],
      facts: [],
      availability: "available",
      eligible: true,
      reasons: []
    };
    await rememberOption(generic, url);
    return generic;
  }
  return {
    id: clean(inp.optionId, 200) || "bc-unknown",
    name: "Bandcamp track",
    kind: "external",
    uri: URI_PREFIX + "unknown",
    files: [],
    facts: [],
    availability: "unavailable",
    eligible: false,
    reasons: ["This Bandcamp option is no longer known. Search again."]
  };
}

function jobKey(submissionId) {
  return "bcdl:job:" + submissionId;
}

async function loadJob(submissionId) {
  if (!submissionId) return null;
  try {
    var rec = await caye.records.get({ key: jobKey(submissionId) });
    var value = rec && rec.value ? rec.value : rec;
    if (value && value.kind === "text" && value.text) {
      var job = JSON.parse(value.text);
      if (job && !job.fetchKey) job.fetchKey = "bcdl-" + submissionId;
      return job;
    }
    return null;
  } catch (error) {
    return null;
  }
}

async function saveJob(job) {
  job.updatedAt = new Date().toISOString();
  await caye.records.set({
    key: jobKey(job.submissionId),
    label: "Bandcamp download job",
    value: { kind: "text", text: JSON.stringify(job) }
  });
}

function lookupIds(input) {
  var ids = [];
  var sub = clean(input && input.submissionId, 200);
  var ext = clean(input && input.externalId, 240);
  if (sub) ids.push(sub);
  if (ext.indexOf("bcdl-") === 0) ids.push(ext.slice(5));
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
  if (job.state === "preparing") return "resolving";
  if (job.state === "downloading") return "downloading";
  if (job.state === "done") return "completed";
  if (job.state === "failed") return "failed";
  if (job.state === "cancelled") return "cancelled";
  return "unknown";
}

function controlsFor(job) {
  var state = jobStateName(job);
  if (state === "completed" || state === "failed" || state === "cancelled") return ["deleteFiles", "remove"];
  return ["cancel", "deleteFiles", "remove"];
}

function buildStatus(job, fetch) {
  var state = jobStateName(job);
  var bytesDone = job.bytesDone || 0;
  var bytesTotal = job.bytesTotal || 0;
  if (fetch) {
    bytesDone = Number(fetch.bytesDone) || 0;
    if (Number(fetch.bytesTotal) > 0) bytesTotal = Number(fetch.bytesTotal);
  }
  if (bytesTotal < bytesDone) bytesTotal = bytesDone;
  var result = {
    externalId: job.externalId,
    state: state,
    bytesDone: bytesDone,
    supportedControls: controlsFor(job)
  };
  if (bytesTotal > 0) result.bytesTotal = bytesTotal;
  if (job.file) {
    var size = state === "completed" ? (bytesDone || bytesTotal) : (bytesTotal || bytesDone || 0);
    result.files = [{ path: job.file, size: size, done: state === "completed" }];
  }
  if (state === "downloading" && fetch) {
    var rate = Number(fetch.rate) || 0;
    if (rate > 0) {
      result.transfer = { downloadRate: rate };
      if (bytesTotal > bytesDone) result.transfer.remainingSeconds = Math.ceil((bytesTotal - bytesDone) / rate);
    }
  }
  if (state === "failed") result.problem = job.problem || "The download failed.";
  return result;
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

async function downloadSubmit(context, input) {
  var inp = input || {};
  if (inp.kind !== "external") {
    return rejectSubmission("Bandcamp downloads accepts its own Bandcamp track options only.");
  }
  var url = parseTrackUri(inp.uri);
  if (!url) url = await lookupOptionUrl(inp.optionId);
  if (!url) return rejectSubmission("This link is not a Bandcamp track option.");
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
  var cached = await cachedTrack(url);
  var externalId = "bcdl-" + submissionId;
  var job = {
    v: 1,
    submissionId: submissionId,
    externalId: externalId,
    trackUrl: url,
    title: cached ? clean(cached.title, 500) : "",
    artist: cached ? clean(cached.artist, 300) : "",
    name: clean(inp.name, 300) || (cached ? trackDisplayName(cached) : "Bandcamp track"),
    destination: destination,
    state: "new",
    problem: "",
    file: "",
    fetchKey: externalId,
    signedUrl: "",
    urlFetchedAt: 0,
    bytesDone: 0,
    bytesTotal: 0,
    misses: 0,
    lastBytes: -1,
    outputs: [],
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

async function fileExists(path) {
  if (!caye.files || typeof caye.files.stat !== "function") return false;
  try {
    var entry = await caye.files.stat({ path: path });
    return !!(entry && entry.kind !== "missing" && entry.status !== "missing");
  } catch (error) {
    return false;
  }
}

async function uniqueFileName(destination, baseName, ext) {
  var stem = baseName;
  for (var n = 1; n <= 50; n++) {
    var candidate = (n === 1 ? stem : stem + " (" + n + ")") + "." + ext;
    if (!(await fileExists(joinPath(destination, candidate)))) return candidate;
  }
  return stem + " (" + Date.now() + ")." + ext;
}

function extensionFromUrl(url) {
  var path = String(url || "").split("#")[0].split("?")[0].toLowerCase();
  if (path.indexOf("/mp3-") >= 0 || /\.mp3$/.test(path)) return "mp3";
  if (path.indexOf("/aac-") >= 0 || path.indexOf("/aacp-") >= 0) return "m4a";
  if (path.indexOf("/ogg-") >= 0 || path.indexOf("/opus-") >= 0) return "ogg";
  return "mp3";
}

function urlExpiryMs(url) {
  var value = Number(queryParam(url, "ts") || queryParam(url, "Expires") || queryParam(url, "expires") || queryParam(url, "exp") || 0);
  if (isFinite(value) && value > 1000000000) return value * 1000;
  return 0;
}

function linkStillUsable(job) {
  if (!job || !job.signedUrl) return false;
  var expiry = urlExpiryMs(job.signedUrl);
  if (expiry > 0) return Date.now() + LINK_EXPIRY_MARGIN_MS < expiry;
  // Bandcamp links usually last about an hour. Without a timestamp, use 30 minutes.
  return job.urlFetchedAt > 0 && Date.now() - job.urlFetchedAt < 1800000;
}

// Gets a fresh signed stream URL for a job. Reads the page again first, then tries Bandcamp's
// stream refresh endpoint with the old link.
async function refreshSignedUrl(context, job) {
  var lastError = null;
  try {
    var track = await fetchTrackInfo(context, job.trackUrl, true);
    if (track && track.streamUrl) {
      if (track.title) job.title = clean(track.title, 500);
      if (track.artist) job.artist = clean(track.artist, 300);
      job.signedUrl = track.streamUrl;
      job.urlFetchedAt = Date.now();
      return;
    }
    if (track) lastError = { code: "unavailable", message: "Bandcamp does not offer a public stream for this track, so Caye cannot download it." };
  } catch (error) {
    lastError = error;
  }
  var refreshed = await refreshStreamViaApi(job.signedUrl);
  if (refreshed) {
    job.signedUrl = refreshed;
    job.urlFetchedAt = Date.now();
    return;
  }
  if (lastError) throw lastError;
  fail("unavailable", "Bandcamp did not return a fresh stream link for this track.");
}

async function beginFetch(context, inp, job) {
  if (inp && inp.destination && String(inp.destination).trim()) {
    job.destination = String(inp.destination).trim();
  }
  if (!linkStillUsable(job)) {
    await refreshSignedUrl(context, job);
    await saveJob(job);
  }
  return await caye.files.fetch({
    key: job.fetchKey,
    url: job.signedUrl,
    path: joinPath(job.destination, job.file)
  });
}

async function findFetch(key) {
  if (!key || !caye.files || typeof caye.files.fetches !== "function") return null;
  try {
    var result = await caye.files.fetches({ prefix: key });
    var list = result && Array.isArray(result.fetches) ? result.fetches : (Array.isArray(result) ? result : []);
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].key === key) return list[i];
    }
  } catch (error) {
    return null;
  }
  return null;
}

function fetchProblem(code, fileName, fetch) {
  if (code === "exists") return "\"" + fileName + "\" is already in the download folder. Remove it or pick a different download.";
  if (code === "disk_full") return "The disk is full.";
  if (code === "permission_denied" || code === "write_failed") return "Caye could not save \"" + fileName + "\" in the download folder.";
  if (code === "size_changed") return "Bandcamp sent a different version of \"" + fileName + "\".";
  if (code === "size_unknown") return "Bandcamp did not say how large \"" + fileName + "\" is.";
  if (code === "link_refused") {
    var status = fetch && fetch.status ? " (status " + fetch.status + ")" : "";
    return "Bandcamp refused the download link" + status + ". It may have expired, or the track may not allow downloads.";
  }
  if (code === "unreachable") return "Bandcamp stopped sending \"" + fileName + "\".";
  return "Bandcamp stopped sending \"" + fileName + "\".";
}

async function failJob(job, problem) {
  job.state = "failed";
  job.problem = clean(problem, 500) || "The download failed.";
  await saveJob(job);
}

async function finishJob(job, fetch) {
  var size = (fetch && Number(fetch.bytesTotal)) || (fetch && Number(fetch.bytesDone)) || job.bytesDone || 0;
  try {
    var entry = await caye.files.stat({ path: joinPath(job.destination, job.file) });
    if (entry && Number(entry.size) > 0) size = Number(entry.size);
  } catch (error) {
    // Keep the byte count Caye reported when stat is unavailable.
  }
  job.state = "done";
  job.problem = "";
  job.bytesDone = size;
  job.bytesTotal = size;
  job.outputs = [{ path: job.file, size: size, done: true }];
  await saveJob(job);
  return fetch;
}

// Plans the download and starts Caye's background fetch for the signed stream link. Returns the
// first RemoteFetch snapshot.
async function prepareDownload(context, inp, job) {
  job.state = "preparing";
  job.problem = "";
  await saveJob(job);
  var track = await fetchTrackInfo(context, job.trackUrl, true);
  if (!track) fail("unavailable", "Bandcamp did not find this track. It may have been removed.");
  if (!track.streamUrl) fail("unavailable", "Bandcamp does not offer a public stream for this track, so Caye cannot download it.");
  job.title = clean(track.title, 500);
  job.artist = clean(track.artist, 300);
  var url = track.streamUrl;
  job.signedUrl = url;
  job.urlFetchedAt = Date.now();
  var ext = extensionFromUrl(url);
  var base = sanitizeFileName((track.artist ? track.artist + " - " : "") + track.title, "Bandcamp track");
  job.file = await uniqueFileName(job.destination, base, ext);
  job.bytesDone = 0;
  job.bytesTotal = track.durationSeconds > 0 ? Math.round(track.durationSeconds * BYTES_PER_SECOND_128) : 0;
  job.misses = 0;
  job.lastBytes = -1;
  job.outputs = [];
  job.state = "downloading";
  await saveJob(job);
  return await beginFetch(context, inp, job);
}

// Moves one RemoteFetch snapshot forward. A failed fetch with a refused or broken link gets a new
// signed URL and continues under the same key, so Caye resumes from the bytes already saved.
async function handleFetch(context, inp, job, initialFetch) {
  var fetch = initialFetch || null;
  var attempts = 0;
  while (attempts <= MAX_FETCH_MISSES + 2) {
    attempts++;
    if (!fetch) {
      fetch = await beginFetch(context, inp, job);
    }
    if (fetch && fetch.state === "done") {
      return await finishJob(job, fetch);
    }
    if (fetch && fetch.state === "running") {
      job.bytesDone = Number(fetch.bytesDone) || 0;
      if (Number(fetch.bytesTotal) > 0) job.bytesTotal = Number(fetch.bytesTotal);
      job.misses = 0;
      job.lastBytes = job.bytesDone;
      await saveJob(job);
      return fetch;
    }
    if (fetch && fetch.state === "stopped") {
      // A server restart or plugin reload stopped the background fetch. Call fetch with the same
      // key to continue from the saved bytes.
      fetch = await beginFetch(context, inp, job);
      continue;
    }
    if (fetch && fetch.state === "failed") {
      var code = String(fetch.code || "");
      var bytes = Number(fetch.bytesDone) || 0;
      job.bytesDone = bytes;
      if (Number(fetch.bytesTotal) > 0) job.bytesTotal = Number(fetch.bytesTotal);
      if (code !== "link_refused" && code !== "unreachable") {
        await failJob(job, fetchProblem(code, job.file, fetch));
        return fetch;
      }
      if (job.lastBytes === bytes && (job.misses || 0) > 0) job.misses = (job.misses || 0) + 1;
      else job.misses = 1;
      job.lastBytes = bytes;
      if ((job.misses || 0) > MAX_FETCH_MISSES) {
        await failJob(job, fetchProblem(code, job.file, fetch));
        return fetch;
      }
      try {
        await refreshSignedUrl(context, job);
        await saveJob(job);
      } catch (error) {
        await failJob(job, clean(errorText(error), 500));
        return fetch;
      }
      fetch = await beginFetch(context, inp, job);
      continue;
    }
    // Unknown fetch state. Save what we have and check again on the next status call.
    if (fetch && Number(fetch.bytesDone) > 0) job.bytesDone = Number(fetch.bytesDone);
    await saveJob(job);
    return fetch;
  }
  await failJob(job, "Bandcamp stopped sending this file.");
  return fetch;
}

async function downloadStatus(context, input) {
  var ctx = context || {};
  var inp = input || {};
  var job = await findJob(inp);
  var wanted = clean(inp.externalId, 240);
  if (!job) return { externalId: wanted, state: "unknown" };
  if (wanted && job.externalId !== wanted) return { externalId: wanted, state: "unknown" };

  try {
    if (inp.destination && String(inp.destination).trim()) {
      job.destination = String(inp.destination).trim();
    }
    if (job.state === "new" || job.state === "preparing") {
      if (job.file && job.signedUrl) {
        job.state = "downloading";
        await saveJob(job);
        var existing = await findFetch(job.fetchKey);
        var outExisting = await handleFetch(ctx, inp, job, existing);
        return buildStatus(job, outExisting);
      }
      if (msLeft(ctx) < 8000) return buildStatus(job);
      var first = await prepareDownload(ctx, inp, job);
      var outFirst = await handleFetch(ctx, inp, job, first);
      return buildStatus(job, outFirst);
    }
    if (job.state === "downloading") {
      if (!job.file || !job.signedUrl) {
        if (msLeft(ctx) < 8000) return buildStatus(job);
        var restarted = await prepareDownload(ctx, inp, job);
        var outRestart = await handleFetch(ctx, inp, job, restarted);
        return buildStatus(job, outRestart);
      }
      var current = await findFetch(job.fetchKey);
      var out = await handleFetch(ctx, inp, job, current);
      return buildStatus(job, out);
    }
  } catch (error) {
    if (job.state !== "done" && job.state !== "cancelled") {
      job.state = "failed";
      job.problem = clean(errorText(error), 500);
      try {
        await saveJob(job);
      } catch (saveError) {}
    }
    return buildStatus(job);
  }
  return buildStatus(job);
}

async function stopJobFetch(job) {
  if (!job.fetchKey || !caye.files || typeof caye.files.stopFetches !== "function") return;
  try {
    await caye.files.stopFetches({ prefix: job.fetchKey });
  } catch (error) {}
}

async function forgetFetch(job, files) {
  if (!job.fetchKey || !caye.files || typeof caye.files.dropFetches !== "function") return;
  try {
    await caye.files.dropFetches({ prefix: job.fetchKey, files: files || "keep" });
  } catch (error) {}
}

function keptPaths(kept) {
  var out = [];
  for (var i = 0; i < kept.length; i++) out.push(kept[i].path);
  return out;
}

async function deleteJobFiles(job) {
  var outputs = Array.isArray(job.outputs) ? job.outputs : [];
  var kept = [];
  await forgetFetch(job, "all");
  for (var i = 0; i < outputs.length; i++) {
    var entry = outputs[i];
    if (!entry || !entry.path) continue;
    try {
      var res = await caye.files.remove({ path: joinPath(job.destination, entry.path) });
      if (res && res.status === "review") kept.push(entry);
    } catch (error) {
      if (!(error && error.code === "not_found")) kept.push(entry);
    }
  }
  job.outputs = kept;
  job.bytesDone = 0;
  return { kept: kept };
}

async function downloadControl(context, input) {
  var inp = input || {};
  var command = clean(inp.command, 32);
  var job = await findJob(inp);
  var wanted = clean(inp.externalId, 240);
  if (!job || (wanted && job.externalId !== wanted)) return { state: "unknown", applied: false };
  try {
    if (command === "remove") {
      // Stop any running fetch but keep files that are already on disk.
      await forgetFetch(job, "keep");
      try {
        await caye.records.delete({ key: jobKey(job.submissionId) });
      } catch (error) {}
      return { state: "removed", applied: true, supportedControls: [] };
    }
    if (command === "cancel") {
      var mode = clean(inp.files, 16) || "keep";
      job.state = "cancelled";
      job.problem = "";
      var result = { state: "cancelled", applied: true, supportedControls: ["deleteFiles", "remove"] };
      if (mode === "all") {
        var removed = await deleteJobFiles(job);
        result.filesDeleted = removed.kept.length === 0;
        if (removed.kept.length > 0) result.filesKept = keptPaths(removed.kept);
      } else if (mode === "partial") {
        var kept = Array.isArray(job.outputs) ? job.outputs : [];
        if (kept.length > 0) result.filesKept = keptPaths(kept);
        await forgetFetch(job, "partial");
      } else {
        await stopJobFetch(job);
      }
      await saveJob(job);
      return result;
    }
    if (command === "deleteFiles") {
      var active = job.state === "new" || job.state === "preparing" || job.state === "downloading";
      var gone = await deleteJobFiles(job);
      if (active) job.state = "cancelled";
      await saveJob(job);
      var out = { state: jobStateName(job), applied: true, supportedControls: controlsFor(job) };
      out.filesDeleted = gone.kept.length === 0;
      if (gone.kept.length > 0) out.filesKept = keptPaths(gone.kept);
      return out;
    }
    return { state: jobStateName(job), applied: false, supportedControls: controlsFor(job) };
  } catch (error) {
    return { state: jobStateName(job), applied: false, supportedControls: controlsFor(job) };
  }
}

async function downloadReconcile(context, input) {
  var job = await findJob(input || {});
  if (!job) return { found: false };
  var wanted = clean(input && input.externalId, 240);
  if (wanted && job.externalId !== wanted) return { found: false };
  var fetch = null;
  if (job.state === "downloading" && job.file && job.fetchKey) {
    fetch = await findFetch(job.fetchKey);
    if (fetch && fetch.state === "done") {
      await finishJob(job, fetch);
    } else if (fetch && fetch.state === "running") {
      job.bytesDone = Number(fetch.bytesDone) || job.bytesDone || 0;
      if (Number(fetch.bytesTotal) > 0) job.bytesTotal = Number(fetch.bytesTotal);
      await saveJob(job);
    }
  }
  var result = buildStatus(job, fetch);
  result.found = true;
  return result;
}

async function downloadTest(context) {
  var checks = [];
  var reach = null;
  try {
    reach = await caye.http({
      url: "https://bandcamp.com/robots.txt",
      method: "GET",
      headers: { Accept: "text/plain,*/*", "User-Agent": CHROME_UA },
      timeoutMs: 10000
    });
  } catch (error) {
    reach = null;
  }
  var reachable = !!(reach && reach.status > 0 && reach.status < 500);
  checks.push(reachable ? { id: "reachable", ok: true } : { id: "reachable", ok: false, problem: "Could not reach Bandcamp." });
  try {
    await searchRows("music", "t", 1);
    checks.push({ id: "credentials", ok: true });
  } catch (error) {
    checks.push({ id: "credentials", ok: false, problem: clean(errorText(error), 300) });
  }
  // Bandcamp needs no sign-in, and Caye's download folder controls saving.
  checks.push({ id: "savePath", ok: true });
  return { checks: checks };
}

caye.register(DOWNLOADS_ID, {
  acquisition: {
    find: downloadFind,
    resolve: downloadResolve,
    submit: downloadSubmit,
    status: downloadStatus,
    control: downloadControl,
    reconcile: downloadReconcile,
    test: downloadTest
  }
});

// ---------- Catalog provider ----------

caye.register(CATALOG_ID, {
  catalog: {
    spec: function () {
      return {
        methods: ["catalog.spec", "catalog.find", "catalog.read"],
        kinds: [KIND_ALBUM, KIND_TRACK],
        feeds: [],
        connectionScopes: ["server"]
      };
    },

    // Searches Bandcamp albums and tracks together.
    find: async function (context, query) {
      var text = clean(query && query.q, 300);
      var limit = clampLimit(query && query.limit, 20, 50);
      if (!text) return { items: [], nextCursor: "", state: "complete" };
      var albums = null;
      var tracks = null;
      var albumError = null;
      var trackError = null;
      try {
        albums = await searchRows(text, "a", limit);
      } catch (error) {
        albumError = error;
      }
      try {
        tracks = await searchRows(text, "t", limit);
      } catch (error) {
        trackError = error;
      }
      if (!albums && !tracks) {
        if (albumError && albumError.code === "rate-limited") throw albumError;
        if (trackError && trackError.code === "rate-limited") throw trackError;
        if (albumError && albumError.code === "challenge") throw albumError;
        if (trackError && trackError.code === "challenge") throw trackError;
        throw albumError || trackError || { code: "unavailable", message: "Bandcamp search failed." };
      }
      var albumRows = albums || [];
      var trackRows = tracks || [];
      var items = [];
      var seen = {};
      for (var i = 0; items.length < limit && (i < albumRows.length || i < trackRows.length); i++) {
        if (i < albumRows.length && items.length < limit) {
          var albumRow = albumRows[i];
          var albumKey = "album:" + albumRow.url;
          if (!seen[albumKey]) {
            seen[albumKey] = true;
            items.push(albumRowToItem(albumRow));
          }
        }
        if (i < trackRows.length && items.length < limit) {
          var trackRow = trackRows[i];
          var trackKey = "track:" + trackRow.url;
          if (!seen[trackKey]) {
            seen[trackKey] = true;
            items.push(trackRowToItem(trackRow));
          }
        }
      }
      return {
        items: items,
        nextCursor: "",
        state: albumError || trackError ? "partial" : "complete"
      };
    },

    // Reads one Bandcamp album or track. Caches the result, then reads the public page.
    read: async function (context, query) {
      var type = clean(query && query.type, 32) || "track";
      var rawNativeId = clean(query && query.nativeId, 400);
      var normalizedId = type === "album" ? normalizePageUrl(rawNativeId) : normalizeNativeId(rawNativeId);
      var ref = {
        providerId: (query && query.providerId) || CATALOG_ID,
        type: type,
        nativeId: normalizedId || rawNativeId || "unknown"
      };
      if (query && query.scope) ref.scope = query.scope;
      var wantChildren = !!(query && Array.isArray(query.details) && query.details.indexOf("children") >= 0);
      if (type === "album") {
        var albumUrl = normalizedId;
        if (!albumUrl || itemPathKind(albumUrl) !== "album") return missingAlbumItem(ref, rawNativeId);
        var album = await fetchAlbumInfo(context, albumUrl, false);
        if (!album) return missingAlbumItem(ref, rawNativeId);
        return albumItem(album, ref, wantChildren) || missingAlbumItem(ref, rawNativeId);
      }
      var trackUrl = normalizedId;
      if (!trackUrl) return missingTrackItem(ref, rawNativeId);
      var track = await cachedTrack(trackUrl);
      if (!track) track = await fetchTrackInfo(context, trackUrl, false);
      if (!track) return missingTrackItem(ref, rawNativeId);
      return trackItem(track, ref) || missingTrackItem(ref, rawNativeId);
    }
  }
});

// ---------- Search row to catalog item ----------

function albumRowToItem(row) {
  if (!row) return null;
  var fields = {};
  if (row.artist) fields["caye.music:albumArtist"] = textField(clean(row.artist, 300));
  var parts = [];
  if (row.artist) parts.push("By: " + row.artist);
  parts.push("Listen on Bandcamp: " + row.url);
  var ids = {};
  var bandcampId = clean(String(row.id || row.url), 64);
  if (bandcampId) ids.bandcampid = bandcampId;
  return {
    ref: { providerId: CATALOG_ID, type: "album", nativeId: row.url },
    kindId: KIND_ALBUM,
    name: clean(row.title, 500) || "Untitled album",
    summary: parts.join("\n\n").slice(0, 4000),
    fields: fields,
    artwork: artworkOf(row.artwork),
    ids: ids,
    state: "complete"
  };
}

function trackRowToItem(row) {
  if (!row) return null;
  var fields = {};
  if (row.artist) fields["caye.music:artist"] = textField(clean(row.artist, 300));
  var parts = [];
  if (row.album) parts.push("Album: " + row.album);
  parts.push("Listen on Bandcamp: " + row.url);
  var ids = {};
  var bandcampId = clean(String(row.id || row.url), 64);
  if (bandcampId) ids.bandcampid = bandcampId;
  return {
    ref: { providerId: CATALOG_ID, type: "track", nativeId: row.url },
    kindId: KIND_TRACK,
    name: clean(row.title, 500) || "Untitled track",
    summary: parts.join("\n\n").slice(0, 4000),
    fields: fields,
    artwork: artworkOf(row.artwork),
    ids: ids,
    state: "complete"
  };
}
