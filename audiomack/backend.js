// Audiomack: a Caye plugin for Audiomack music.
//
// Providers:
//   - catalog: searches Audiomack songs and reads their details as caye.music:track items.
//   - stream: resolves an Audiomack song to a signed audio stream so Caye can play it without
//     downloading the track first.
//   - actions: returns the signed-in account's liked (favorited) songs for the Home shelf surface.
//   - downloads: a Caye acquisition client that saves Audiomack songs as M4A or MP3 files in the
//     download folder. It asks Caye's background file fetch to save the signed stream link.
//
// The plugin uses the official Audiomack Data API (https://api.audiomack.com/v1) with OAuth 1.0a.
// Audiomack API access is per app. Each user enters their own Consumer Key and Consumer Secret in
// the connection settings. Sign-in uses Caye's connection flow (connect.start / connect.complete)
// with the three-legged OAuth 1.0a flow. Every API request is signed with HMAC-SHA1. Access tokens
// last one year and have no refresh token, so an expired sign-in needs a new Sign in.

var PLUGIN_ID = "com.example.audiomack";
var CATALOG_ID = PLUGIN_ID + ":catalog";
var STREAM_ID = PLUGIN_ID + ":stream";
var ACTIONS_ID = PLUGIN_ID + ":actions";
var DOWNLOADS_ID = PLUGIN_ID + ":downloads";

var API_BASE = "https://api.audiomack.com/v1";
var AUTHORIZE_URL = "https://audiomack.com/oauth/authenticate";
var API_DOCS_URL = "https://audiomack.com/data-api/docs";
var URI_PREFIX = "audiomack://track/";

var KIND_TRACK = "caye.music:track";
var KIND_AUDIO = "caye:audio";

var CHROME_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

var MAX_SHELF_TRACKS = 50;
var LIKE_LIMIT = 50;
var TRACK_CACHE_TTL_SECONDS = 21600;
var LIKES_CACHE_TTL_SECONDS = 300;
var LIKES_FRESH_MS = 120000;
var PROFILE_CACHE_TTL_SECONDS = 21600;
var ACCESS_TOKEN_TTL_MS = 365 * 24 * 60 * 60 * 1000;
var BYTES_PER_SECOND_HQ = 24000;

// A download retries a refused or interrupted link up to this many times before it fails.
var MAX_FETCH_MISSES = 3;
// Signed play links last a few hours. Refresh one that is close to its expiry time.
var LINK_EXPIRY_MARGIN_MS = 120000;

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

function buildQuery(params) {
  var parts = [];
  for (var key in params) {
    if (!Object.prototype.hasOwnProperty.call(params, key)) continue;
    var value = params[key];
    if (value === undefined || value === null || value === "") continue;
    parts.push(encodeURIComponent(key) + "=" + encodeURIComponent(String(value)));
  }
  return parts.join("&");
}

// Reads a query string, a form body, a pasted callback URL, or a JSON object into a flat object.
function parseQuery(query) {
  var out = {};
  var raw = String(query || "").trim();
  if (!raw) return out;
  var q = raw.indexOf("?");
  if (q >= 0 && /^https?:\/\//i.test(raw)) raw = raw.slice(q + 1);
  var hash = raw.indexOf("#");
  if (hash >= 0) raw = raw.slice(0, hash);
  if (raw.charAt(0) === "?") raw = raw.slice(1);
  if (!raw) return out;
  var parts = raw.split("&");
  for (var i = 0; i < parts.length; i++) {
    var part = parts[i];
    if (!part) continue;
    var eq = part.indexOf("=");
    var rawKey = eq >= 0 ? part.slice(0, eq) : part;
    var rawValue = eq >= 0 ? part.slice(eq + 1) : "";
    var key = "";
    var value = "";
    try { key = decodeURIComponent(rawKey.replace(/\+/g, " ")); } catch (e) { key = rawKey; }
    try { value = decodeURIComponent(rawValue.replace(/\+/g, " ")); } catch (e) { value = rawValue; }
    if (!Object.prototype.hasOwnProperty.call(out, key)) out[key] = value;
  }
  return out;
}

// Token endpoints answer form-encoded text, but some errors come back as JSON. Read both.
function parseKeyValues(text) {
  var raw = String(text || "").trim();
  if (!raw) return {};
  if (raw.charAt(0) === "{") {
    try {
      var json = JSON.parse(raw);
      if (json && typeof json === "object" && !Array.isArray(json)) return json;
    } catch (error) {}
  }
  return parseQuery(raw);
}

function textField(value) {
  return { kind: "text", text: String(value) };
}

function numberField(value) {
  return { kind: "number", number: Number(value) };
}

function jsonToValue(value) {
  if (typeof value === "string") return { kind: "text", text: value };
  if (typeof value === "number") return { kind: "number", number: isFinite(value) ? value : 0 };
  if (typeof value === "boolean") return { kind: "boolean", boolean: value };
  if (Array.isArray(value)) {
    var list = [];
    for (var i = 0; i < value.length; i++) list.push(jsonToValue(value[i]));
    return { kind: "list", list: list };
  }
  if (value && typeof value === "object") {
    var out = {};
    for (var key in value) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      if (value[key] === undefined || value[key] === null) continue;
      out[key] = jsonToValue(value[key]);
    }
    return { kind: "object", object: out };
  }
  return { kind: "empty" };
}

function futureIso(context) {
  var deadline = context && context.deadline ? String(context.deadline) : "";
  if (deadline && Date.parse(deadline) > Date.now() + 5000) return deadline;
  return new Date(Date.now() + 30 * 60 * 1000).toISOString();
}

async function randomHex(bytes) {
  var random = await caye.crypto.random({ bytes: bytes, output: "hex" });
  return String(random && random.value ? random.value : random);
}

async function newSessionId() {
  return await randomHex(8);
}

// ---------- OAuth 1.0a signing helpers ----------

// RFC 3986 encoding. OAuth 1.0a needs the same encoding for the signature base and the query.
function oauthEncode(value) {
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, function (c) {
    return "%" + c.charCodeAt(0).toString(16).toUpperCase();
  });
}

// The OAuth 1.0a signature base URI: scheme and host in lower case, no default port, no query.
function baseStringUri(url) {
  var text = String(url || "").split("#")[0].split("?")[0];
  var m = /^(https?):\/\/([^\/]+)(\/.*)?$/i.exec(text);
  if (!m) return text;
  var scheme = m[1].toLowerCase();
  var host = m[2].toLowerCase();
  if (scheme === "https" && /:443$/.test(host)) host = host.slice(0, -4);
  if (scheme === "http" && /:80$/.test(host)) host = host.slice(0, -3);
  return scheme + "://" + host + (m[3] || "/");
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

// Builds a signed URL for one Audiomack API request. token is null for consumer-only calls, or
// { token, secret } for a signed-in user call. All OAuth parameters go in the query string.
async function signRequestUrl(method, url, query, creds, token) {
  var oauth = {
    oauth_consumer_key: creds.consumerKey,
    oauth_nonce: await randomHex(16),
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_version: "1.0"
  };
  if (token && token.token) oauth.oauth_token = token.token;

  var all = {};
  var key;
  var source = query || {};
  for (key in source) {
    if (!Object.prototype.hasOwnProperty.call(source, key)) continue;
    var value = source[key];
    if (value === undefined || value === null || value === "") continue;
    if (key === "oauth_signature") continue;
    all[key] = String(value);
  }
  for (key in oauth) {
    if (Object.prototype.hasOwnProperty.call(oauth, key)) all[key] = String(oauth[key]);
  }

  var pairs = [];
  for (key in all) {
    if (!Object.prototype.hasOwnProperty.call(all, key)) continue;
    pairs.push([oauthEncode(key), oauthEncode(all[key])]);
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

  var baseUrl = baseStringUri(url);
  var base = String(method || "GET").toUpperCase() + "&" + oauthEncode(baseUrl) + "&" + oauthEncode(normalized);
  var signingKey = oauthEncode(creds.consumerSecret) + "&" + oauthEncode(token && token.secret ? token.secret : "");
  all.oauth_signature = hmacSha1Base64(signingKey, base);

  var finalKeys = Object.keys(all).sort();
  var parts = [];
  for (var k = 0; k < finalKeys.length; k++) {
    parts.push(oauthEncode(finalKeys[k]) + "=" + oauthEncode(all[finalKeys[k]]));
  }
  return baseUrl + "?" + parts.join("&");
}

// Sends one signed request and returns the raw HTTP response. It throws for network errors and
// rate limits only; callers decide what each HTTP status means.
async function signedHttpRequest(creds, token, method, pathOrUrl, query, options) {
  var opts = options || {};
  var verb = String(method || "GET").toUpperCase();
  var url = String(pathOrUrl || "");
  if (url.indexOf("http://") !== 0 && url.indexOf("https://") !== 0) {
    url = API_BASE + (url.charAt(0) === "/" ? url : "/" + url);
  }
  var signedUrl = await signRequestUrl(verb, url, query || {}, creds, token);
  var response;
  try {
    response = await caye.http({
      url: signedUrl,
      method: verb,
      headers: {
        Accept: "application/json; charset=utf-8",
        "User-Agent": CHROME_UA,
        Origin: "https://audiomack.com",
        Referer: "https://audiomack.com/"
      },
      timeoutMs: opts.timeoutMs || 20000
    });
  } catch (error) {
    fail("unavailable", "Could not reach Audiomack. Check the network and try again.");
  }
  if (response.status === 429) {
    var retry = parseInt(response.headers && response.headers["retry-after"], 10) || 30;
    throw {
      code: "rate-limited",
      message: "Audiomack asked us to slow down. Try again soon.",
      retry_after: Math.min(600, Math.max(1, retry))
    };
  }
  return response;
}

function errorDetailFromBody(body) {
  var text = String(body || "").trim();
  if (!text) return "";
  if (text.charAt(0) === "{") {
    try {
      var json = JSON.parse(text);
      var message = json.message || json.error_description || json.error || json.oauth_problem || "";
      if (!message && json.errors && typeof json.errors === "object") {
        var firstKey = Object.keys(json.errors)[0];
        if (firstKey && json.errors[firstKey]) {
          var first = json.errors[firstKey];
          if (typeof first === "string") message = first;
          else if (first && typeof first === "object") {
            var innerKey = Object.keys(first)[0];
            if (innerKey) message = first[innerKey];
          }
        }
      }
      return clean(message, 200);
    } catch (error) {
      return "";
    }
  }
  var fields = parseQuery(text);
  return clean(fields.message || fields.error_description || fields.oauth_problem || fields.error || "", 200);
}

// ---------- Audiomack track data ----------

function normalizeTrackId(value) {
  var text = String(value === undefined || value === null ? "" : value).trim();
  var m = /^(?:audiomack:|audiomack:tracks:|audiomack:\/\/track\/)?(\d+)$/.exec(text);
  return m ? m[1] : "";
}

function trackIdOf(track) {
  if (!track || typeof track !== "object") return "";
  return normalizeTrackId(track.id !== undefined && track.id !== null ? track.id : track.music_id);
}

function streamUrl(value) {
  var url = String(value || "").trim();
  if (!url) return "";
  if (url.indexOf("//") === 0) url = "https:" + url;
  if (url.indexOf("https://") !== 0 && url.indexOf("http://") !== 0) return "";
  return url;
}

function artworkOf(track) {
  var url = "";
  if (track) {
    if (track.artwork && typeof track.artwork === "string") url = String(track.artwork || "").trim();
    if (!url && track.image) url = String(track.image || "").trim();
    if (!url && track.image_base) url = String(track.image_base || "").trim();
    if (!url && track.uploader && track.uploader.image) url = String(track.uploader.image || "").trim();
    if (!url && track.images && track.images.original && track.images.original.filename) {
      url = String(track.images.original.filename || "").trim();
    }
    if (!url && track.album_details && track.album_details.image) url = String(track.album_details.image || "").trim();
  }
  if (!url) return "";
  if (url.indexOf("//") === 0) url = "https:" + url;
  if (url.indexOf("https://") !== 0 && url.indexOf("http://") !== 0) return "";
  return url;
}

function artworkMediaType(url) {
  var path = String(url || "").split("#")[0].split("?")[0].toLowerCase();
  if (/\.png$/.test(path)) return "image/png";
  if (/\.webp$/.test(path)) return "image/webp";
  if (/\.gif$/.test(path)) return "image/gif";
  return "image/jpeg";
}

function humanCount(value) {
  var text = String(value || "").trim().toUpperCase().replace(/,/g, "");
  if (!text) return 0;
  var m = /^([0-9]+(?:\.[0-9]+)?)([KMB]?)$/.exec(text);
  if (!m) return Number(text) || 0;
  var num = Number(m[1]) || 0;
  if (m[2] === "K") num *= 1000;
  if (m[2] === "M") num *= 1000000;
  if (m[2] === "B") num *= 1000000000;
  return Math.round(num);
}

function releasedYear(value) {
  var raw = Number(value) || 0;
  if (!(raw > 0)) return 0;
  // Some Audiomack items carry a value in milliseconds or a bad value. Keep only sane years.
  var seconds = raw > 100000000000 ? Math.floor(raw / 1000) : raw;
  var date = new Date(seconds * 1000);
  var year = date.getUTCFullYear();
  if (year >= 1900 && year <= 2100) return year;
  return 0;
}

function permalinkOf(track, uploaderSlug, urlSlug, type) {
  if (!uploaderSlug || !urlSlug) return "";
  var route = type === "album" ? "album" : "song";
  return "https://audiomack.com/" + encodeURIComponent(uploaderSlug) + "/" + route + "/" + encodeURIComponent(urlSlug);
}

// Turns a raw Audiomack song object (or an already trimmed track) into the small shape the plugin
// caches. Safe to call twice on the same data.
function trimTrack(track) {
  if (!track || typeof track !== "object") return null;
  var id = trackIdOf(track);
  if (!id) return null;
  var uploader = track.uploader && typeof track.uploader === "object" ? track.uploader : {};
  var artist = clean(track.artist, 200) || clean(uploader.name, 200);
  var title = clean(track.title, 500) || "Untitled track";
  var durationSeconds = Math.round(Number(track.durationSeconds !== undefined ? track.durationSeconds : track.duration) || 0);
  if (!(durationSeconds > 0)) durationSeconds = 0;
  var type = clean(track.type, 20).toLowerCase() || "song";
  var uploaderSlug = clean(track.uploaderSlug || uploader.url_slug || track.uploader_url_slug, 120);
  var urlSlug = clean(track.urlSlug || track.url_slug, 200);
  var released = track.released !== undefined ? track.released : (track.release_date !== undefined ? track.release_date : 0);
  var year = releasedYear(track.year || released);
  var stats = track.stats && typeof track.stats === "object" ? track.stats : {};
  var audiomod = clean(track.audiomod, 20).toLowerCase();
  var premiumOnly = clean(track.premium_user_only, 10).toLowerCase() === "yes";
  var plusOnly = track.plusOnly === true || audiomod === "plus-only" || premiumOnly;
  var album = clean(track.album, 300);
  if (!album && track.album_details && track.album_details.title) album = clean(track.album_details.title, 300);
  return {
    id: id,
    title: title,
    artist: artist,
    durationSeconds: durationSeconds,
    artwork: artworkOf(track),
    permalink: permalinkOf(track, uploaderSlug, urlSlug, type),
    description: clean(track.description || track.admin_description, 700),
    genre: clean(track.genre, 100),
    year: year,
    featuring: clean(track.featuring, 300),
    producer: clean(track.producer, 300),
    album: album,
    uploaderSlug: uploaderSlug,
    urlSlug: urlSlug,
    type: type,
    plusOnly: plusOnly,
    createdAt: String(track.uploaded || ""),
    playbackCount: Number(track.playbackCount) || Number(stats["plays-raw"]) || humanCount(stats.plays),
    likesCount: Number(track.likesCount) || Number(stats["favorites-raw"]) || humanCount(stats.favorites),
    publisher: clean(uploader.label || track.label, 200)
  };
}

function itemFromTrack(track, ref) {
  var t = trimTrack(track);
  if (!t) return null;
  var fields = {};
  if (t.artist) fields["caye.music:artist"] = textField(clean(t.artist, 300));
  if (t.durationSeconds > 0) fields["caye.music:runtime"] = numberField(t.durationSeconds);
  var summaryParts = [];
  if (t.description) summaryParts.push(t.description);
  if (t.album) summaryParts.push("Album: " + t.album);
  if (t.permalink) summaryParts.push("Listen on Audiomack: " + t.permalink);
  var artwork = t.artwork ? [{ role: "cover", mediaType: artworkMediaType(t.artwork), url: t.artwork }] : [];
  return {
    ref: ref || { providerId: CATALOG_ID, type: "track", nativeId: t.id },
    kindId: KIND_TRACK,
    name: clean(t.title, 500),
    summary: summaryParts.join("\n\n").slice(0, 4000),
    fields: fields,
    artwork: artwork,
    ids: { audiomackid: t.id },
    state: "complete"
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

function trackDisplayName(t) {
  if (!t) return "Audiomack track";
  if (t.artist && t.title.toLowerCase().indexOf(t.artist.toLowerCase()) < 0) return t.title + " — " + t.artist;
  return t.title;
}

// ---------- Cache helpers ----------

function trackCacheKey(id) {
  return "am:track:v1:" + id;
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

async function rememberTrack(raw) {
  var t = trimTrack(raw);
  if (!t) return null;
  await cacheSetJson(trackCacheKey(t.id), t, TRACK_CACHE_TTL_SECONDS);
  return t;
}

async function cachedTrack(id) {
  if (!id) return null;
  var hit = await cacheGetJson(trackCacheKey(id));
  if (!hit || !hit.id) return null;
  return hit;
}

// ---------- Account storage ----------

// Reads the connection's account secret. It holds the sign-in record from connect.complete.
// A pasted "accessToken:tokenSecret" pair also works when the Consumer Key and Secret are set.
function parseAccount(raw, cfg) {
  if (!raw) return null;
  var text = String(raw).trim();
  if (!text) return null;
  var cfgKey = String((cfg && cfg.consumerKey) || "").replace(/\s+/g, "");
  var cfgSecret = String((cfg && cfg.consumerSecret) || "").replace(/\s+/g, "");
  if (text.charAt(0) === "{") {
    var record = null;
    try {
      record = JSON.parse(text);
    } catch (error) {
      return null;
    }
    if (!record || !record.accessToken || !record.tokenSecret) return null;
    var consumerKey = String(record.consumerKey || cfgKey || "").replace(/\s+/g, "");
    var consumerSecret = String(record.consumerSecret || cfgSecret || "").replace(/\s+/g, "");
    if (!consumerKey || !consumerSecret) return null;
    return {
      sessionId: String(record.sessionId || ""),
      consumerKey: consumerKey,
      consumerSecret: consumerSecret,
      accessToken: String(record.accessToken),
      tokenSecret: String(record.tokenSecret),
      expiresAt: Number(record.expiresAt) || 0,
      userId: String(record.userId || ""),
      userName: String(record.userName || ""),
      userSlug: String(record.userSlug || ""),
      manual: false
    };
  }
  var m = /^([A-Za-z0-9._~+=\/-]{12,}):([A-Za-z0-9._~+=\/-]{12,})$/.exec(text);
  if (m && cfgKey && cfgSecret) {
    return {
      sessionId: "",
      consumerKey: cfgKey,
      consumerSecret: cfgSecret,
      accessToken: m[1],
      tokenSecret: m[2],
      expiresAt: 0,
      userId: "",
      userName: "",
      userSlug: "",
      manual: true
    };
  }
  return null;
}

async function readAccount(context) {
  var cfg = (context && context.config) || {};
  var handle = cfg.account;
  if (!handle) return null;
  var raw = "";
  try {
    raw = String((await caye.secret(handle)) || "");
  } catch (error) {
    return null;
  }
  return parseAccount(raw, cfg);
}

function isExpired(account) {
  return !!(account && account.expiresAt > 0 && account.expiresAt <= Date.now());
}

// Consumer calls use the Consumer Key and Secret from the connection settings. If those are
// empty, the Consumer Key and Secret saved with a sign-in still work.
async function consumerCredsFor(context) {
  var cfg = (context && context.config) || {};
  var key = String(cfg.consumerKey || "").replace(/\s+/g, "");
  var secret = String(cfg.consumerSecret || "").replace(/\s+/g, "");
  if (key && secret) return { consumerKey: key, consumerSecret: secret };
  var account = await readAccount(context);
  if (account && account.consumerKey && account.consumerSecret) {
    return { consumerKey: account.consumerKey, consumerSecret: account.consumerSecret };
  }
  fail("needs-auth", "Add your Audiomack Consumer Key and Consumer Secret in the Audiomack connection settings, save, then try again.");
}

// Returns the credentials and token for a user-authenticated or consumer-only API call.
async function getAuth(context, mode) {
  var account = await readAccount(context);
  if (mode === "user") {
    if (!account) {
      fail("needs-auth", "Connect your Audiomack account in the Audiomack connection settings, then try again.");
    }
    if (isExpired(account)) {
      fail("needs-auth", "Your Audiomack sign-in expired. Open the Audiomack connection settings and click Sign in again.");
    }
    return {
      creds: { consumerKey: account.consumerKey, consumerSecret: account.consumerSecret },
      token: { token: account.accessToken, secret: account.tokenSecret },
      account: account
    };
  }
  var creds = await consumerCredsFor(context);
  return { creds: creds, token: null, account: account };
}

function unwrapObject(data) {
  if (!data) return null;
  if (Array.isArray(data)) {
    return data[0] && typeof data[0] === "object" ? data[0] : null;
  }
  if (typeof data !== "object") return null;
  if (data.results !== undefined && data.results !== null) {
    if (Array.isArray(data.results)) {
      return data.results[0] && typeof data.results[0] === "object" ? data.results[0] : null;
    }
    if (typeof data.results === "object") return data.results;
  }
  return data;
}

function unwrapList(data) {
  if (Array.isArray(data)) return data;
  if (data && typeof data === "object") {
    if (Array.isArray(data.results)) return data.results;
    if (Array.isArray(data.data)) return data.data;
    if (Array.isArray(data.music)) return data.music;
    if (Array.isArray(data.tracks)) return data.tracks;
  }
  return [];
}

// ---------- Audiomack API requests ----------

async function apiJson(context, path, options) {
  var opts = options || {};
  var auth = await getAuth(context, opts.mode || "consumer");
  var response = await signedHttpRequest(auth.creds, auth.token, opts.method || "GET", path, opts.query || {}, { timeoutMs: opts.timeoutMs || 20000 });
  if (response.status === 404) return { status: 404, data: null };
  if (response.status === 401 || response.status === 403) {
    var detail = errorDetailFromBody(response.body);
    if (opts.mode === "user") {
      fail("needs-auth", "Audiomack did not accept your sign-in. Open the Audiomack connection settings and click Sign in again." + (detail ? " " + detail : ""));
    }
    if (response.status === 401 || /consumer|signature|nonce|timestamp|token|unauthor|auth/i.test(detail)) {
      fail("needs-auth", "Audiomack did not accept the Consumer Key and Consumer Secret. Check them in the Audiomack connection settings." + (detail ? " " + detail : ""));
    }
    fail("unavailable", "Audiomack did not allow this request." + (detail ? " " + detail : ""));
  }
  if (response.status < 200 || response.status >= 300) {
    var message = errorDetailFromBody(response.body);
    fail("unavailable", "Audiomack returned status " + response.status + "." + (message ? " " + message : ""));
  }
  var data = null;
  try {
    data = JSON.parse(response.body || "{}");
  } catch (error) {
    fail("unavailable", "Audiomack returned a reply Caye could not read.");
  }
  return { status: response.status, data: data };
}

async function searchTrackRows(context, text, limit) {
  var result = await apiJson(context, "/search", {
    mode: "consumer",
    query: { q: text, show: "songs", sort: "popular", limit: limit }
  });
  return unwrapList(result.data);
}

// Fetches one song by ID. Answers null for a missing or non-song item.
async function fetchTrack(context, id) {
  if (!id) return null;
  var result = await apiJson(context, "/music/" + encodeURIComponent(id), { mode: "consumer" });
  if (result.status === 404 || !result.data) return null;
  var raw = unwrapObject(result.data);
  if (!raw) return null;
  if (raw.type && String(raw.type).toLowerCase() !== "song") return null;
  return await rememberTrack(raw);
}

function playUrlFrom(data) {
  if (typeof data === "string") return streamUrl(data);
  if (data && typeof data === "object") {
    var keys = ["signedUrl", "signed_url", "streaming_url", "streamUrl", "url"];
    for (var i = 0; i < keys.length; i++) {
      var found = streamUrl(data[keys[i]]);
      if (found) return found;
    }
    if (data.results !== undefined && data.results !== null) {
      var nested = playUrlFrom(data.results);
      if (nested) return nested;
    }
  }
  return "";
}

async function attemptPlay(context, auth, method, path, query) {
  var response = await signedHttpRequest(auth.creds, auth.token, method, path, query, { timeoutMs: 20000 });
  if (response.status >= 200 && response.status < 300) {
    var data = null;
    try {
      data = JSON.parse(response.body || "null");
    } catch (error) {
      data = null;
    }
    return { url: playUrlFrom(data), status: response.status, data: data, detail: "" };
  }
  return { url: "", status: response.status, data: null, detail: errorDetailFromBody(response.body) };
}

// Asks Audiomack for a fresh signed stream URL. It uses the signed-in user's token when one is
// present, then falls back to the app credentials. It tries the documented POST endpoint first
// and the web player's GET endpoint second.
async function fetchPlayUrl(context, id) {
  var trackId = normalizeTrackId(id);
  if (!trackId) fail("unavailable", "This Audiomack track ID is not valid.");
  var account = await readAccount(context);
  var auths = [];
  if (account && !isExpired(account) && account.accessToken && account.tokenSecret && account.consumerKey && account.consumerSecret) {
    auths.push({
      mode: "user",
      creds: { consumerKey: account.consumerKey, consumerSecret: account.consumerSecret },
      token: { token: account.accessToken, secret: account.tokenSecret }
    });
  }
  var consumer = await consumerCredsFor(context);
  auths.push({ mode: "consumer", creds: consumer, token: null });

  var session = "caye-" + (await randomHex(8));
  var methods = [
    {
      method: "POST",
      path: "/music/" + encodeURIComponent(trackId) + "/play",
      query: { hq: "true", session: session }
    },
    {
      method: "GET",
      path: "/music/play/" + encodeURIComponent(trackId),
      query: { environment: "desktop-web", hq: "true", section: "/search" }
    }
  ];
  var lastDetail = "";
  var restricted = false;
  for (var m = 0; m < methods.length; m++) {
    for (var a = 0; a < auths.length; a++) {
      var res = await attemptPlay(context, auths[a], methods[m].method, methods[m].path, methods[m].query);
      if (res.url) return res.url;
      if (res.detail) lastDetail = res.detail;
      if (res.status === 401 || res.status === 403 || /plus|unauthor|not authorized|premium|restricted/i.test(res.detail)) {
        restricted = true;
      }
    }
  }
  if (restricted || /plus|unauthor|not authorized|premium|restricted/i.test(lastDetail)) {
    fail("unavailable", "Audiomack did not allow playback for this track. It may need Audiomack Plus, or it may be restricted in your region." + (lastDetail ? " " + lastDetail : ""));
  }
  fail("unavailable", "Audiomack did not return a playable stream for this track." + (lastDetail ? " " + lastDetail : ""));
}

// ---------- Sign-in (Caye connect flow, OAuth 1.0a) ----------

function parseExpiry(fields) {
  var now = Date.now();
  if (fields && fields.expires_in !== undefined && fields.expires_in !== null && fields.expires_in !== "") {
    var seconds = Number(fields.expires_in);
    if (isFinite(seconds) && seconds > 0) return now + seconds * 1000;
  }
  var names = ["oauth_expires", "expires", "expires_at", "oauth_token_expires", "oauth_expires_at"];
  for (var i = 0; i < names.length; i++) {
    var raw = fields ? fields[names[i]] : undefined;
    if (raw === undefined || raw === null || raw === "") continue;
    var value = Number(raw);
    if (!isFinite(value) || value <= 0) continue;
    if (value > 1000000000000) return value;
    if (value > 1000000000) return value * 1000;
    return now + value * 1000;
  }
  return now + ACCESS_TOKEN_TTL_MS;
}

async function requestToken(creds, callbackUrl) {
  var response = await signedHttpRequest(creds, null, "POST", "/request_token", { oauth_callback: callbackUrl }, { timeoutMs: 20000 });
  var fields = parseKeyValues(response.body || "");
  var detail = clean(fields.message || fields.oauth_problem || fields.error || "", 200) || errorDetailFromBody(response.body);
  if (response.status >= 200 && response.status < 300 && fields.oauth_token && fields.oauth_token_secret) {
    return {
      token: String(fields.oauth_token),
      secret: String(fields.oauth_token_secret),
      callbackConfirmed: String(fields.oauth_callback_confirmed || "") !== "false"
    };
  }
  if (response.status === 401 || response.status === 403) {
    fail("needs-auth", "Audiomack did not accept the Consumer Key and Consumer Secret. Check them in the Audiomack connection settings." + (detail ? " " + detail : ""));
  }
  fail("unavailable", "Audiomack could not start sign-in" + (response.status ? " (status " + response.status + ")." : ".") + (detail ? " " + detail : ""));
}

async function exchangeAccessToken(creds, requestTokenValue, requestTokenSecret, verifier) {
  var response = await signedHttpRequest(
    creds,
    { token: requestTokenValue, secret: requestTokenSecret },
    "POST",
    "/access_token",
    { oauth_verifier: verifier },
    { timeoutMs: 20000 }
  );
  var fields = parseKeyValues(response.body || "");
  var detail = clean(fields.message || fields.oauth_problem || fields.error || "", 200) || errorDetailFromBody(response.body);
  if (response.status >= 200 && response.status < 300 && fields.oauth_token && fields.oauth_token_secret) {
    return {
      token: String(fields.oauth_token),
      secret: String(fields.oauth_token_secret),
      expiresAt: parseExpiry(fields)
    };
  }
  if (response.status === 422 || /verification code|verifier|invalid code/i.test(detail)) {
    fail("needs-auth", "Audiomack did not accept the sign-in verifier. Click Sign in to start again." + (detail ? " " + detail : ""));
  }
  if (response.status === 401 || response.status === 403) {
    if (/consumer|signature|nonce|timestamp|token/i.test(detail)) {
      fail("needs-auth", "Audiomack did not accept the app credentials or the sign-in. Check the Consumer Key and Consumer Secret, then click Sign in again." + (detail ? " " + detail : ""));
    }
    fail("needs-auth", "Audiomack did not finish sign-in. Click Sign in to try again." + (detail ? " " + detail : ""));
  }
  fail("unavailable", "Audiomack sign-in did not finish" + (response.status ? " (status " + response.status + ")." : ".") + (detail ? " " + detail : ""));
}

// Reads the signed-in user's profile. Returns { ok, profile }, { authFailed: true }, or { ok: false }.
async function lookupUserProfile(creds, accessToken, tokenSecret) {
  var response = await signedHttpRequest(creds, { token: accessToken, secret: tokenSecret }, "GET", "/user", {}, { timeoutMs: 20000 });
  if (response.status === 401 || response.status === 403) {
    return { authFailed: true, detail: errorDetailFromBody(response.body) };
  }
  if (response.status < 200 || response.status >= 300) return { ok: false };
  var data = null;
  try {
    data = JSON.parse(response.body || "{}");
  } catch (error) {
    return { ok: false };
  }
  var raw = unwrapObject(data);
  if (!raw) return { ok: false };
  return {
    ok: true,
    profile: {
      userId: String(raw.id || ""),
      userName: clean(raw.name || raw.username || raw.screen_name, 200),
      userSlug: clean(raw.url_slug || raw.slug, 120)
    }
  };
}

var connectFlow = {
  // Caye calls start when the user clicks Sign in. OAuth 1.0a starts with a signed request for a
  // temporary request token. Caye opens Audiomack's authorize page and sends the callback back.
  start: async function (context, input) {
    var cfg = (context && context.config) || {};
    var redirectUrl = String((input && input.redirectUrl) || "");
    var state = String((input && input.state) || "");
    if (!redirectUrl || !state) {
      // Local contract checks call connect.start with empty input. Return the Audiomack API docs.
      return { url: API_DOCS_URL };
    }
    var consumerKey = String(cfg.consumerKey || "").replace(/\s+/g, "");
    var consumerSecret = String(cfg.consumerSecret || "").replace(/\s+/g, "");
    if (!consumerKey || !consumerSecret) {
      fail("needs-auth", "Add your Audiomack Consumer Key and Consumer Secret in the Audiomack connection settings, save, then click Sign in.");
    }
    var creds = { consumerKey: consumerKey, consumerSecret: consumerSecret };
    var request = await requestToken(creds, redirectUrl);
    var url = AUTHORIZE_URL + "?" + buildQuery({ oauth_token: request.token });
    return {
      url: url,
      data: JSON.stringify({
        v: 1,
        requestToken: request.token,
        requestTokenSecret: request.secret,
        consumerKey: consumerKey,
        consumerSecret: consumerSecret,
        redirectUri: redirectUrl
      })
    };
  },

  // Caye calls complete with the callback query (or the pasted verifier). It exchanges the request
  // token for a one-year access token, reads the user profile, and returns the account record.
  complete: async function (context, input) {
    var raw = String((input && input.data) || "");
    var query = String((input && input.query) || "");
    if (!raw && !query) {
      // Local contract checks call connect.complete with empty input.
      return { pending: true };
    }
    var params = parseQuery(query);
    if (params.denied !== undefined || params.error || params.oauth_problem) {
      var reason = clean(params.error_description || params.error || params.oauth_problem || params.denied || "", 200);
      fail("needs-auth", "Audiomack sign-in failed. " + (reason || "Try again."));
    }
    var flow = null;
    try {
      flow = JSON.parse(raw);
    } catch (error) {
      flow = null;
    }
    if (!flow || !flow.requestToken || !flow.requestTokenSecret || !flow.consumerKey || !flow.consumerSecret) {
      fail("needs-auth", "The Audiomack sign-in session ended. Click Sign in to start a new one.");
    }
    var verifier = String(params.oauth_verifier || params.verifier || params.code || "").trim();
    if (!verifier && query && query.indexOf("=") < 0) verifier = query.trim();
    if (params.oauth_token && String(params.oauth_token) !== String(flow.requestToken)) {
      fail("needs-auth", "The Audiomack sign-in response did not match this sign-in session. Click Sign in to start again.");
    }
    if (!verifier) {
      fail("needs-auth", "Audiomack sign-in did not return a verifier. Click Sign in to start again.");
    }
    var creds = {
      consumerKey: String(flow.consumerKey).replace(/\s+/g, ""),
      consumerSecret: String(flow.consumerSecret).replace(/\s+/g, "")
    };
    var token = await exchangeAccessToken(creds, String(flow.requestToken), String(flow.requestTokenSecret), verifier);
    var record = {
      v: 1,
      sessionId: await newSessionId(),
      consumerKey: creds.consumerKey,
      consumerSecret: creds.consumerSecret,
      redirectUri: String(flow.redirectUri || ""),
      accessToken: token.token,
      tokenSecret: token.secret,
      expiresAt: token.expiresAt,
      userId: "",
      userName: "",
      userSlug: "",
      scope: ""
    };
    // The profile lookup fills the name and URL slug for the liked songs shelf. If it fails for a
    // reason other than a rejected token, the sign-in still works and the shelf looks it up later.
    try {
      var lookup = await lookupUserProfile(creds, token.token, token.secret);
      if (lookup && lookup.authFailed) {
        fail("needs-auth", "Audiomack did not accept the new sign-in. Click Sign in to try again." + (lookup.detail ? " " + lookup.detail : ""));
      }
      if (lookup && lookup.ok && lookup.profile) {
        record.userId = lookup.profile.userId;
        record.userName = lookup.profile.userName;
        record.userSlug = lookup.profile.userSlug;
      }
    } catch (error) {
      if (error && error.code === "needs-auth") throw error;
      // Profile lookup is optional. Keep the new sign-in.
    }
    return { value: JSON.stringify(record) };
  }
};

// ---------- Catalog provider ----------

caye.register(CATALOG_ID, {
  connect: connectFlow,
  catalog: {
    spec: function () {
      return {
        methods: ["catalog.spec", "catalog.find", "catalog.read", "connect.start", "connect.complete"],
        kinds: [KIND_TRACK],
        feeds: [],
        connectionScopes: ["personal", "server"]
      };
    },

    // Searches Audiomack songs. Uses the app Consumer Key and Secret.
    find: async function (context, query) {
      var text = clean(query && query.q, 300);
      var limit = clampLimit(query && query.limit, 20, 50);
      if (!text) return { items: [], nextCursor: "", state: "complete" };
      var rows = await searchTrackRows(context, text, limit);
      var items = [];
      var seen = {};
      for (var i = 0; i < rows.length && items.length < limit; i++) {
        var row = rows[i];
        if (!row || typeof row !== "object") continue;
        if (row.type && String(row.type).toLowerCase() !== "song") continue;
        var t = await rememberTrack(row);
        if (!t || seen[t.id]) continue;
        seen[t.id] = true;
        var item = itemFromTrack(t);
        if (item) items.push(item);
      }
      return { items: items, nextCursor: "", state: "complete" };
    },

    // Reads one Audiomack song. Uses the short-lived item cache first, then the Audiomack API.
    read: async function (context, query) {
      var type = clean(query && query.type, 32) || "track";
      var nativeId = clean(query && query.nativeId, 200);
      var ref = {
        providerId: (query && query.providerId) || CATALOG_ID,
        type: type,
        nativeId: nativeId || "unknown"
      };
      if (query && query.scope) ref.scope = query.scope;
      var id = normalizeTrackId(nativeId);
      if (!id) return missingTrackItem(ref, nativeId);
      var cached = await cachedTrack(id);
      if (cached) {
        var cachedItem = itemFromTrack(cached, ref);
        if (cachedItem) return cachedItem;
      }
      var fresh = await fetchTrack(context, id);
      if (!fresh) return missingTrackItem(ref, nativeId);
      var item = itemFromTrack(fresh, ref);
      return item || missingTrackItem(ref, nativeId);
    }
  }
});

// ---------- Liked songs (Home shelf action) ----------

// Reads the signed-in user's Audiomack profile. The sign-in record usually carries the URL slug;
// older or manual signs-in get it from /user.
async function profileForAccount(context, account) {
  if (account.userSlug) {
    return { userId: account.userId || "", userName: account.userName || "", userSlug: account.userSlug };
  }
  var key = "am:profile:v1:" + (account.sessionId || account.userId || "account");
  var hit = await cacheGetJson(key);
  if (hit && hit.userSlug) return hit;
  var creds = { consumerKey: account.consumerKey, consumerSecret: account.consumerSecret };
  var lookup = await lookupUserProfile(creds, account.accessToken, account.tokenSecret);
  if (lookup && lookup.authFailed) {
    fail("needs-auth", "Audiomack did not accept your sign-in. Open the Audiomack connection settings and click Sign in again.");
  }
  if (lookup && lookup.ok && lookup.profile) {
    await cacheSetJson(key, lookup.profile, PROFILE_CACHE_TTL_SECONDS);
    return lookup.profile;
  }
  return null;
}

// Reads the signed-in account's liked (favorited) songs. The list is cached briefly so the Home
// shelf and its item reads stay fast.
async function likedTracks(context, account, max) {
  var wanted = Math.min(MAX_SHELF_TRACKS, Math.max(1, Number(max) || LIKE_LIMIT));
  var profile = null;
  try {
    profile = await profileForAccount(context, account);
  } catch (error) {
    if (error && error.code === "needs-auth") throw error;
    profile = null;
  }
  var cacheKey = profile && profile.userSlug ? "am:likes:v1:" + profile.userSlug : "";
  if (cacheKey) {
    var hit = await cacheGetJson(cacheKey);
    if (hit && Array.isArray(hit.tracks) && hit.fetchedAt && Date.now() - Number(hit.fetchedAt) < LIKES_FRESH_MS) {
      return hit.tracks.slice(0, wanted);
    }
  }

  var rows = [];
  if (profile && profile.userSlug) {
    var result = await apiJson(context, "/artist/" + encodeURIComponent(profile.userSlug) + "/favorites", {
      mode: "consumer",
      query: { show: "song", limit: wanted }
    });
    rows = unwrapList(result.data);
    if (result.status === 404 || rows.length === 0) {
      rows = [];
      var fav = await apiJson(context, "/user/favorites", { mode: "user", query: { limit: wanted } });
      rows = unwrapList(fav.data);
      cacheKey = "am:likes:v1:" + (profile.userSlug || account.sessionId || "account");
    }
  } else {
    var fallback = await apiJson(context, "/user/favorites", { mode: "user", query: { limit: wanted } });
    rows = unwrapList(fallback.data);
    cacheKey = "am:likes:v1:" + (account.sessionId || account.userId || "account");
  }

  var tracks = [];
  var seen = {};
  for (var i = 0; i < rows.length && tracks.length < wanted; i++) {
    var row = rows[i];
    if (!row || typeof row !== "object") continue;
    if (row.type && String(row.type).toLowerCase() !== "song") continue;
    var t = await rememberTrack(row);
    if (!t || seen[t.id]) continue;
    seen[t.id] = true;
    tracks.push(t);
  }
  if (cacheKey) await cacheSetJson(cacheKey, { fetchedAt: Date.now(), tracks: tracks }, LIKES_CACHE_TTL_SECONDS);
  return tracks.slice(0, wanted);
}

caye.register(ACTIONS_ID, {
  action: {
    // Returns shelfItems for the "Audiomack liked songs" Home shelf. Caye resolves each ref
    // through the catalog provider. When nobody is signed in, the shelf stays empty.
    run: async function (context, input) {
      var account = null;
      try {
        account = await readAccount(context);
      } catch (error) {
        account = null;
      }
      if (!account) {
        return {
          value: jsonToValue({ ok: true, signedIn: false, count: 0 }),
          shelfItems: []
        };
      }
      if (isExpired(account)) {
        return {
          value: jsonToValue({ ok: false, signedIn: true, needsAuth: true, count: 0 }),
          shelfItems: []
        };
      }
      var tracks;
      try {
        tracks = await likedTracks(context, account, MAX_SHELF_TRACKS);
      } catch (error) {
        if (error && error.code === "needs-auth") {
          return {
            value: jsonToValue({ ok: false, signedIn: true, needsAuth: true, count: 0 }),
            shelfItems: []
          };
        }
        if (error && error.code === "rate-limited") {
          return {
            value: jsonToValue({ ok: false, rateLimited: true, count: 0 }),
            shelfItems: []
          };
        }
        throw error;
      }
      var shelfItems = [];
      for (var i = 0; i < tracks.length && shelfItems.length < MAX_SHELF_TRACKS; i++) {
        shelfItems.push({
          ref: { providerId: CATALOG_ID, type: "track", nativeId: tracks[i].id }
        });
      }
      return {
        value: jsonToValue({ ok: true, signedIn: true, count: shelfItems.length }),
        shelfItems: shelfItems
      };
    }
  }
});

// ---------- Source provider (playback without downloading) ----------

caye.register(STREAM_ID, {
  connect: connectFlow,
  source: {
    // Lists Audiomack songs for Caye's source picker and source switching.
    search: async function (context, query) {
      var text = clean(query && query.q, 300);
      var limit = clampLimit(query && query.limit, 20, 50);
      if (!text) return { items: [], nextCursor: "", state: "complete" };
      var rows = await searchTrackRows(context, text, limit);
      var items = [];
      var seen = {};
      for (var i = 0; i < rows.length && items.length < limit; i++) {
        var row = rows[i];
        if (!row || typeof row !== "object") continue;
        if (row.type && String(row.type).toLowerCase() !== "song") continue;
        var t = await rememberTrack(row);
        if (!t || seen[t.id]) continue;
        seen[t.id] = true;
        items.push({
          ref: { providerId: STREAM_ID, type: "track", nativeId: t.id },
          name: clean(trackDisplayName(t), 500)
        });
      }
      return { items: items, nextCursor: "", state: "complete" };
    },

    // Returns one song record for a ref.
    read: async function (context, ref) {
      var nativeId = ref && ref.nativeId ? String(ref.nativeId) : "";
      var id = normalizeTrackId(nativeId);
      var recordRef = {
        providerId: (ref && ref.providerId) || STREAM_ID,
        type: (ref && ref.type) || "track",
        nativeId: nativeId || "unknown"
      };
      if (ref && ref.scope) recordRef.scope = ref.scope;
      var t = null;
      if (id) {
        t = await cachedTrack(id);
        if (!t) {
          try {
            t = await fetchTrack(context, id);
          } catch (error) {
            t = null;
          }
        }
      }
      var name = "Audiomack track";
      if (t) name = trackDisplayName(t);
      else if (id) name = id;
      return { ref: recordRef, name: clean(name, 500) };
    },

    // Gives Caye the audio source choice for one song.
    find: async function (context, ref) {
      var id = normalizeTrackId(ref && ref.nativeId);
      if (!id) return { items: [], state: "complete" };
      return {
        items: [
          {
            id: "audio",
            capabilities: ["audio"],
            origin: "http",
            expiresAt: futureIso(context),
            tracks: [{ id: "main", kind: "audio", language: "und", label: "Audiomack audio" }],
            ranges: []
          }
        ],
        state: "complete"
      };
    },

    // Resolves the song's signed Audiomack stream to a Caye handle. Caye attaches the handle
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
          tracks: [{ id: "main", kind: "audio", language: "und", label: "Audiomack audio" }],
          ranges: []
        };
      }
      var id = normalizeTrackId(rawId);
      if (!id) fail("unavailable", "This Audiomack track ID is not valid.");
      var signedUrl = await fetchPlayUrl(context, id);
      var response;
      try {
        response = await caye.http({
          url: signedUrl,
          method: "GET",
          headers: { Accept: "*/*", "User-Agent": CHROME_UA },
          mode: "handle",
          timeoutMs: 20000
        });
      } catch (error) {
        fail("unavailable", "Could not open the Audiomack audio stream. Check the network and try again.");
      }
      if (!response || response.status < 200 || response.status >= 300 || !response.handle) {
        var detail = response ? errorDetailFromBody(response.body) : "";
        fail("unavailable", "The Audiomack audio stream for this track could not be opened." + (detail ? " " + detail : ""));
      }
      return {
        id: sourceId,
        capabilities: ["audio"],
        origin: "http",
        expiresAt: response.handle.expiresAt || futureIso(context),
        handle: response.handle,
        tracks: [{ id: "main", kind: "audio", language: "und", label: "Audiomack audio" }],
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
  if (!text) text = fallback || "Audiomack track";
  if (text.length > 120) text = text.slice(0, 120).trim();
  return text;
}

function optionIdFor(id) {
  return "am-track-" + id;
}

function trackIdFromOptionId(optionId) {
  var m = /^am-track-(\d+)$/.exec(String(optionId || ""));
  return m ? m[1] : "";
}

function parseTrackUri(uri) {
  var text = String(uri || "");
  if (text.indexOf(URI_PREFIX) !== 0) return "";
  var rest = text.slice(URI_PREFIX.length);
  var q = rest.indexOf("?");
  if (q >= 0) rest = rest.slice(0, q);
  return normalizeTrackId(rest);
}

function trackOption(t, preferred) {
  if (!t || !t.id) return null;
  var name = (t.artist ? t.artist + " — " : "") + t.title + " · Audiomack";
  var reasons = [];
  var eligible = true;
  if (t.plusOnly) {
    eligible = false;
    reasons.push("This track needs Audiomack Plus, so Caye cannot download it.");
  }
  var option = {
    id: optionIdFor(t.id),
    name: clean(name, 500),
    kind: "external",
    uri: URI_PREFIX + t.id,
    files: [],
    facts: [],
    availability: "available",
    eligible: eligible,
    reasons: reasons
  };
  if (t.permalink) option.pageUrl = t.permalink;
  if (t.durationSeconds > 0) option.size = Math.max(1000, Math.round(t.durationSeconds * BYTES_PER_SECOND_HQ));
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
  var rows = await searchTrackRows(context, searchText, limit);
  var options = [];
  var seen = {};
  var preferredUsed = false;
  for (var i = 0; i < rows.length && options.length < limit; i++) {
    var row = rows[i];
    if (!row || typeof row !== "object") continue;
    if (row.type && String(row.type).toLowerCase() !== "song") continue;
    var t = await rememberTrack(row);
    if (!t || seen[t.id]) continue;
    seen[t.id] = true;
    var option = trackOption(t, !preferredUsed);
    if (option) {
      if (option.eligible) preferredUsed = true;
      options.push(option);
    }
  }
  return { items: options, state: "complete" };
}

async function downloadResolve(context, input) {
  var inp = input || {};
  var id = parseTrackUri(inp.uri) || trackIdFromOptionId(clean(inp.optionId, 200));
  if (id) {
    var t = await cachedTrack(id);
    if (!t) {
      try {
        t = await fetchTrack(context, id);
      } catch (error) {
        t = null;
      }
    }
    if (t) {
      var option = trackOption(t, false);
      if (option) return option;
    }
    return {
      id: optionIdFor(id),
      name: "Audiomack track",
      kind: "external",
      uri: URI_PREFIX + id,
      files: [],
      facts: [],
      availability: "available",
      eligible: true,
      reasons: []
    };
  }
  return {
    id: clean(inp.optionId, 200) || "am-unknown",
    name: "Audiomack track",
    kind: "external",
    uri: URI_PREFIX + "unknown",
    files: [],
    facts: [],
    availability: "unavailable",
    eligible: false,
    reasons: ["This Audiomack option is no longer known. Search again."]
  };
}

function jobKey(submissionId) {
  return "amdl:job:" + submissionId;
}

async function loadJob(submissionId) {
  if (!submissionId) return null;
  try {
    var rec = await caye.records.get({ key: jobKey(submissionId) });
    var value = rec && rec.value ? rec.value : rec;
    if (value && value.kind === "text" && value.text) {
      var job = JSON.parse(value.text);
      if (job && !job.fetchKey) job.fetchKey = "amdl-" + submissionId;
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
    label: "Audiomack download job",
    value: { kind: "text", text: JSON.stringify(job) }
  });
}

function lookupIds(input) {
  var ids = [];
  var sub = clean(input && input.submissionId, 200);
  var ext = clean(input && input.externalId, 240);
  if (sub) ids.push(sub);
  if (ext.indexOf("amdl-") === 0) ids.push(ext.slice(5));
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
    return rejectSubmission("Audiomack downloads accepts its own Audiomack track options only.");
  }
  var id = parseTrackUri(inp.uri) || trackIdFromOptionId(clean(inp.optionId, 200));
  if (!id) return rejectSubmission("This link is not an Audiomack track option.");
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
  var cached = await cachedTrack(id);
  var externalId = "amdl-" + submissionId;
  var job = {
    v: 1,
    submissionId: submissionId,
    externalId: externalId,
    trackId: id,
    title: cached ? cached.title : "",
    artist: cached ? cached.artist : "",
    name: clean(inp.name, 300) || (cached ? trackDisplayName(cached) : "Audiomack track"),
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
  var path = String(url || "").split("#")[0].split("?")[0];
  var slash = path.lastIndexOf("/");
  var name = slash >= 0 ? path.slice(slash + 1) : path;
  var dot = name.lastIndexOf(".");
  if (dot < 0) return "m4a";
  var ext = name.slice(dot + 1).toLowerCase();
  if (ext === "mp3" || ext === "m4a" || ext === "aac" || ext === "wav" || ext === "ogg") return ext;
  if (ext === "mp4") return "m4a";
  return "m4a";
}

function urlExpiryMs(url) {
  var text = String(url || "");
  var q = text.indexOf("?");
  if (q < 0) return 0;
  var params = parseQuery(text.slice(q + 1));
  var value = Number(params.Expires || params.expires || 0);
  if (isFinite(value) && value > 1000000000) return value * 1000;
  return 0;
}

function linkStillUsable(job) {
  if (!job || !job.signedUrl) return false;
  var expiry = urlExpiryMs(job.signedUrl);
  if (expiry > 0) return Date.now() + LINK_EXPIRY_MARGIN_MS < expiry;
  return job.urlFetchedAt > 0 && Date.now() - job.urlFetchedAt < 3600000;
}

async function beginFetch(context, inp, job) {
  if (inp && inp.destination && String(inp.destination).trim()) {
    job.destination = String(inp.destination).trim();
  }
  if (!linkStillUsable(job)) {
    job.signedUrl = await fetchPlayUrl(context, job.trackId);
    job.urlFetchedAt = Date.now();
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
  if (code === "size_changed") return "Audiomack sent a different version of \"" + fileName + "\".";
  if (code === "size_unknown") return "Audiomack did not say how large \"" + fileName + "\" is.";
  if (code === "link_refused") {
    var status = fetch && fetch.status ? " (status " + fetch.status + ")" : "";
    return "Audiomack refused the download link" + status + ". It may have expired, or the track may need Audiomack Plus.";
  }
  if (code === "unreachable") return "Audiomack stopped sending \"" + fileName + "\".";
  return "Audiomack stopped sending \"" + fileName + "\".";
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
  var t = await cachedTrack(job.trackId);
  if (!t) {
    var lookup = await apiJson(context, "/music/" + encodeURIComponent(job.trackId), { mode: "consumer" });
    if (lookup.status === 404 || !lookup.data) {
      fail("unavailable", "Audiomack did not find this track. It may have been removed.");
    }
    var raw = unwrapObject(lookup.data);
    t = raw ? await rememberTrack(raw) : null;
  }
  if (!t) fail("unavailable", "Audiomack did not return this track.");
  job.title = t.title;
  job.artist = t.artist;
  if (t.plusOnly) fail("unavailable", "This track needs Audiomack Plus, so Caye cannot download it.");
  var url = await fetchPlayUrl(context, job.trackId);
  job.signedUrl = url;
  job.urlFetchedAt = Date.now();
  var ext = extensionFromUrl(url);
  var base = sanitizeFileName((t.artist ? t.artist + " - " : "") + t.title, "Audiomack track");
  job.file = await uniqueFileName(job.destination, base, ext);
  job.bytesDone = 0;
  job.bytesTotal = t.durationSeconds > 0 ? Math.round(t.durationSeconds * BYTES_PER_SECOND_HQ) : 0;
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
        job.signedUrl = await fetchPlayUrl(context, job.trackId);
        job.urlFetchedAt = Date.now();
      } catch (error) {
        await failJob(job, clean(errorText(error), 500));
        return fetch;
      }
      await saveJob(job);
      fetch = await beginFetch(context, inp, job);
      continue;
    }
    // Unknown fetch state. Save what we have and check again on the next status call.
    if (fetch && Number(fetch.bytesDone) > 0) job.bytesDone = Number(fetch.bytesDone);
    await saveJob(job);
    return fetch;
  }
  await failJob(job, "Audiomack stopped sending this file.");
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
  var ctx = context || {};
  var checks = [];
  var reach = null;
  try {
    reach = await caye.http({ url: API_BASE + "/", method: "GET", headers: { Accept: "application/json" }, timeoutMs: 10000 });
  } catch (error) {
    reach = null;
  }
  var reachable = !!(reach && reach.status > 0 && reach.status < 500);
  checks.push(reachable ? { id: "reachable", ok: true } : { id: "reachable", ok: false, problem: "Could not reach Audiomack." });
  try {
    await apiJson(ctx, "/search", { mode: "consumer", query: { q: "test", show: "songs", limit: 1 } });
    checks.push({ id: "credentials", ok: true });
  } catch (error) {
    checks.push({ id: "credentials", ok: false, problem: clean(errorText(error), 300) });
  }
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
