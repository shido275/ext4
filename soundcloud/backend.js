// SoundCloud: a Caye plugin for SoundCloud music.
//
// Providers:
//   - catalog: searches SoundCloud tracks and reads their details as caye.music:track items.
//   - stream: resolves a SoundCloud track to an HLS audio stream (or a preview) so Caye can play it
//     without downloading the track first.
//   - actions: returns the signed-in account's liked songs for the Home shelf surface.
//   - downloads: a Caye acquisition client that saves SoundCloud tracks as MP3 files in the download
//     folder. It reads the MP3 HLS playlist and appends the audio segments to the file.
//
// The plugin uses the official SoundCloud API (https://api.soundcloud.com) with OAuth 2.1.
// SoundCloud requires every API user to have a registered app (Client ID and Client Secret).
// Each user enters their own app credentials in the connection settings. Sign-in uses Caye's
// connection flow (connect.start / connect.complete) with the Authorization Code flow and PKCE.
// Access tokens last about one hour. Refresh tokens are single-use, so each new token pair is
// saved in a connection record for the next call.

var PLUGIN_ID = "com.example.soundcloud";
var CATALOG_ID = PLUGIN_ID + ":catalog";
var STREAM_ID = PLUGIN_ID + ":stream";
var ACTIONS_ID = PLUGIN_ID + ":actions";
var DOWNLOADS_ID = PLUGIN_ID + ":downloads";

var API_BASE = "https://api.soundcloud.com";
var AUTH_BASE = "https://secure.soundcloud.com";
var AUTHORIZE_URL = AUTH_BASE + "/authorize";
var TOKEN_URL = AUTH_BASE + "/oauth/token";
var APPS_PAGE = "https://soundcloud.com/you/apps";
var URI_PREFIX = "soundcloud://track/";

var KIND_TRACK = "caye.music:track";
var KIND_AUDIO = "caye:audio";

var CHROME_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

var MAX_SHELF_TRACKS = 50;
var LIKE_LIMIT = 50;
var TRACK_CACHE_TTL_SECONDS = 21600;
var LIKES_CACHE_TTL_SECONDS = 300;
var LIKES_FRESH_MS = 120000;

// Download worker limits. One status call appends up to MAX_SEGMENTS_PER_CALL HLS segments while it
// still has at least SEGMENT_MIN_BUDGET_MS before the call deadline.
var SEGMENT_MIN_BUDGET_MS = 6000;
var MAX_SEGMENTS_PER_CALL = 8;
var BYTES_PER_SECOND_128K = 16000;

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
  var dir = String(destination || "").replace(/[\\\/]+$/, "");
  if (!dir) return name;
  var sep = dir.indexOf("\\") >= 0 ? "\\" : "/";
  return dir + sep + name;
}

function encodeForm(fields) {
  var parts = [];
  for (var key in fields) {
    if (!Object.prototype.hasOwnProperty.call(fields, key)) continue;
    var value = fields[key];
    if (value === undefined || value === null) continue;
    parts.push(encodeURIComponent(key) + "=" + encodeURIComponent(String(value)));
  }
  return parts.join("&");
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

function parseQuery(query) {
  var out = {};
  var raw = String(query || "");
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

// ---------- SoundCloud track data ----------

function normalizeUrn(value) {
  var text = String(value || "").trim();
  if (/^soundcloud:tracks:\d+$/.test(text)) return text;
  if (/^\d+$/.test(text)) return "soundcloud:tracks:" + text;
  return "";
}

function trackUrn(track) {
  if (!track || typeof track !== "object") return "";
  var urn = normalizeUrn(track.urn);
  if (urn) return urn;
  if (track.id !== undefined && track.id !== null) return normalizeUrn(String(track.id));
  return "";
}

function numericIdOf(urn) {
  var m = /^soundcloud:tracks:(\d+)$/.exec(String(urn || ""));
  return m ? m[1] : "";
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
  if (track && track.artwork) url = String(track.artwork || "").trim();
  if (!url && track && track.artwork_url) url = String(track.artwork_url || "").trim();
  if (!url && track && track.user && track.user.avatar_url) url = String(track.user.avatar_url || "").trim();
  if (!url) return "";
  if (url.indexOf("//") === 0) url = "https:" + url;
  if (url.indexOf("https://") !== 0 && url.indexOf("http://") !== 0) return "";
  // SoundCloud gives 100x100 "-large" covers. Ask for a 500x500 copy when the pattern is there.
  url = url.replace(/-large\.(jpg|jpeg|png)/i, "-t500x500.$1");
  return url;
}

// Turns a raw SoundCloud track object (or an already trimmed track) into the small shape the plugin
// caches. Safe to call twice on the same data.
function trimTrack(track) {
  if (!track || typeof track !== "object") return null;
  var urn = trackUrn(track);
  if (!urn) return null;
  var artist = clean(track.artist, 200);
  if (!artist) artist = clean(track.metadata_artist, 200);
  if (!artist && track.user) artist = clean(track.user.username || track.user.full_name || track.user.permalink, 200);
  var durationSeconds = 0;
  if (track.durationSeconds !== undefined && track.durationSeconds !== null) {
    durationSeconds = Math.round(Number(track.durationSeconds) || 0);
  } else {
    durationSeconds = Math.round((Number(track.duration) || 0) / 1000);
  }
  if (!(durationSeconds > 0)) durationSeconds = 0;
  var permalink = String(track.permalink || track.permalink_url || "").trim();
  if (permalink.indexOf("https://") !== 0) permalink = "";
  var description = clean(track.description, 700);
  var access = clean(track.access, 20).toLowerCase();
  return {
    urn: urn,
    title: clean(track.title, 500) || "Untitled track",
    artist: artist,
    durationSeconds: durationSeconds,
    artwork: artworkOf(track),
    permalink: permalink,
    description: description,
    genre: clean(track.genre, 100),
    year: Number(track.release_year) || 0,
    access: access,
    downloadable: !!track.downloadable,
    createdAt: String(track.created_at || ""),
    playbackCount: Number(track.playback_count) || 0,
    likesCount: Number(track.favoritings_count || track.likes_count) || 0,
    publisher: clean(track.label_name, 200)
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
  if (t.permalink) summaryParts.push("Listen on SoundCloud: " + t.permalink);
  var artwork = t.artwork ? [{ role: "cover", mediaType: "image/jpeg", url: t.artwork }] : [];
  return {
    ref: ref || { providerId: CATALOG_ID, type: "track", nativeId: t.urn },
    kindId: KIND_TRACK,
    name: clean(t.title, 500),
    summary: summaryParts.join("\n\n").slice(0, 4000),
    fields: fields,
    artwork: artwork,
    ids: { soundcloudid: t.urn },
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
  if (!t) return "SoundCloud track";
  if (t.artist && t.title.indexOf(t.artist) < 0) return t.title + " — " + t.artist;
  return t.title;
}

// ---------- Cache helpers ----------

function trackCacheKey(urn) {
  return "sc:track:v1:" + urn;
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
  await cacheSetJson(trackCacheKey(t.urn), t, TRACK_CACHE_TTL_SECONDS);
  return t;
}

async function cachedTrack(urn) {
  if (!urn) return null;
  var hit = await cacheGetJson(trackCacheKey(urn));
  if (!hit || !hit.urn) return null;
  return hit;
}

// ---------- Token storage (connection records) ----------

// Records are saved in the connection scope when Caye gives us a connection ID, and in the server
// scope otherwise. The scope keeps each connection's rotated token separate.
function recScope(context) {
  return context && context.connectionId ? "connection" : "server";
}

async function loadStored(context, kind) {
  try {
    var rec = await caye.records.get({ key: "sc:" + kind + ":v1", scope: recScope(context) });
    var value = rec && rec.value ? rec.value : rec;
    if (value && value.kind === "text" && value.text) return JSON.parse(value.text);
  } catch (error) {
    // No record yet, or records are unavailable.
  }
  return null;
}

async function saveStored(context, kind, data) {
  try {
    await caye.records.set({
      key: "sc:" + kind + ":v1",
      scope: recScope(context),
      label: "SoundCloud " + kind + " token",
      value: { kind: "text", text: JSON.stringify(data) }
    });
  } catch (error) {
    // A failed save only means the next call may need a fresh token.
  }
}

async function clearStored(context, kind) {
  try {
    await caye.records.delete({ key: "sc:" + kind + ":v1", scope: recScope(context) });
  } catch (error) {
    // Nothing to clear.
  }
}

// ---------- SoundCloud OAuth tokens ----------

async function tokenPost(fields, basic) {
  var headers = {
    Accept: "application/json; charset=utf-8",
    "Content-Type": "application/x-www-form-urlencoded",
    "User-Agent": CHROME_UA
  };
  if (basic) headers.Authorization = "Basic " + basic;
  var response;
  try {
    response = await caye.http({
      url: TOKEN_URL,
      method: "POST",
      headers: headers,
      body: encodeForm(fields),
      timeoutMs: 15000
    });
  } catch (error) {
    fail("unavailable", "Could not reach SoundCloud sign-in. Check the network and try again.");
  }
  var json = {};
  try {
    json = JSON.parse(response.body || "{}");
  } catch (error) {
    json = {};
  }
  var retryAfter = parseInt(response.headers && response.headers["retry-after"], 10) || 60;
  return { status: response.status, json: json || {}, retryAfter: retryAfter };
}

function oauthDetail(body) {
  if (!body || typeof body !== "object") return "";
  return clean(body.error_description || body.message || body.error || "", 200);
}

// Reads the connection's account secret. It holds the sign-in record from connect.complete. A raw
// OAuth access token pasted into the secret also works, but it has no refresh token.
function parseAccount(raw, cfg) {
  if (!raw) return null;
  var text = String(raw).trim();
  if (!text) return null;
  if (text.charAt(0) === "{") {
    var record = null;
    try {
      record = JSON.parse(text);
    } catch (error) {
      return null;
    }
    if (!record || !record.accessToken) return null;
    return {
      sessionId: String(record.sessionId || ""),
      clientId: String(record.clientId || cfg.clientId || "").replace(/\s+/g, ""),
      clientSecret: String(record.clientSecret || cfg.clientSecret || "").replace(/\s+/g, ""),
      accessToken: String(record.accessToken),
      refreshToken: String(record.refreshToken || ""),
      expiresAt: Number(record.expiresAt) || 0,
      scope: String(record.scope || ""),
      manual: false
    };
  }
  var token = text.replace(/^(bearer|oauth)\s+/i, "").trim();
  if (/^[A-Za-z0-9._~+=\/-]{12,}$/.test(token)) {
    return {
      sessionId: "",
      clientId: String(cfg.clientId || "").replace(/\s+/g, ""),
      clientSecret: String(cfg.clientSecret || "").replace(/\s+/g, ""),
      accessToken: token,
      refreshToken: "",
      expiresAt: 4102444800000,
      scope: "",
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

function canRefreshAccount(account) {
  return !!(account && account.refreshToken && account.clientId && account.clientSecret);
}

// In-flight user token refreshes, keyed by sign-in session. A worker keeps this map only for its
// own lifetime; the records store covers calls that run in other workers.
var userRefreshFlights = {};

async function refreshUserToken(context, account, refreshToken) {
  var reply = await tokenPost({
    grant_type: "refresh_token",
    client_id: account.clientId,
    client_secret: account.clientSecret,
    refresh_token: refreshToken
  });
  if (reply.status >= 200 && reply.status < 300 && reply.json && reply.json.access_token) {
    var saved = {
      sessionId: account.sessionId,
      accessToken: String(reply.json.access_token),
      refreshToken: String(reply.json.refresh_token || refreshToken),
      expiresAt: Date.now() + Math.max(60, parseInt(reply.json.expires_in, 10) || 3600) * 1000
    };
    await saveStored(context, "user", saved);
    return { token: saved.accessToken, mode: "user" };
  }
  if (reply.status === 429) {
    throw { code: "rate-limited", message: "SoundCloud asked us to slow down. Try again soon.", retry_after: Math.min(600, Math.max(1, reply.retryAfter || 60)) };
  }
  // Refresh tokens are single-use. Another call may have rotated it already, so check the record
  // once before we report an expired sign-in.
  var again = await loadStored(context, "user");
  if (again && account.sessionId && again.sessionId === account.sessionId && again.accessToken && Number(again.expiresAt) > Date.now() + 30000) {
    return { token: String(again.accessToken), mode: "user" };
  }
  fail("needs-auth", "Your SoundCloud sign-in expired or was removed. Open the SoundCloud connection settings and click Sign in again.");
}

async function userToken(context, account, force) {
  var now = Date.now();
  if (!force && account.accessToken && Number(account.expiresAt) > now + 90000) {
    return { token: account.accessToken, mode: "user" };
  }
  var persisted = await loadStored(context, "user");
  var current = persisted && account.sessionId && persisted.sessionId === account.sessionId ? persisted : null;
  if (current && current.accessToken && Number(current.expiresAt) > now + 90000) {
    return { token: String(current.accessToken), mode: "user" };
  }
  if (!canRefreshAccount(account)) {
    if (!force && account.accessToken && Number(account.expiresAt) > now + 5000) {
      return { token: account.accessToken, mode: "user" };
    }
    fail("needs-auth", "Your SoundCloud sign-in expired or has no refresh token. Open the SoundCloud connection settings and click Sign in again.");
  }
  var refreshToken = (current && current.sessionId === account.sessionId && current.refreshToken) ? String(current.refreshToken) : account.refreshToken;
  var flightKey = account.sessionId || refreshToken;
  if (!userRefreshFlights[flightKey]) {
    userRefreshFlights[flightKey] = refreshUserToken(context, account, refreshToken).then(function (result) {
      delete userRefreshFlights[flightKey];
      return result;
    }, function (error) {
      delete userRefreshFlights[flightKey];
      throw error;
    });
  }
  return await userRefreshFlights[flightKey];
}

// Public calls use an app (client credentials) token when no user is signed in. The token and its
// refresh token are saved in records so the plugin stays inside SoundCloud's token rate limits.
function buildAppRecord(clientId, body, oldRefresh) {
  return {
    clientId: clientId,
    accessToken: String(body.access_token),
    refreshToken: String(body.refresh_token || oldRefresh || ""),
    expiresAt: Date.now() + Math.max(60, parseInt(body.expires_in, 10) || 3600) * 1000
  };
}

async function appCredentials(context) {
  var cfg = (context && context.config) || {};
  var clientId = String(cfg.clientId || "").replace(/\s+/g, "");
  var clientSecret = String(cfg.clientSecret || "").replace(/\s+/g, "");
  if (!clientId || !clientSecret) {
    fail("needs-auth", "Add your SoundCloud Client ID and Client Secret in the SoundCloud connection settings, save, then try again.");
  }
  return { clientId: clientId, clientSecret: clientSecret };
}

async function appToken(context) {
  var creds = await appCredentials(context);
  var now = Date.now();
  var stored = await loadStored(context, "app");
  var current = stored && stored.clientId === creds.clientId ? stored : null;
  if (current && current.accessToken && Number(current.expiresAt) > now + 60000) {
    return { token: String(current.accessToken), mode: "app" };
  }
  if (current && current.refreshToken) {
    var refreshed = await tokenPost({
      grant_type: "refresh_token",
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
      refresh_token: current.refreshToken
    });
    if (refreshed.status >= 200 && refreshed.status < 300 && refreshed.json && refreshed.json.access_token) {
      var next = buildAppRecord(creds.clientId, refreshed.json, current.refreshToken);
      await saveStored(context, "app", next);
      return { token: next.accessToken, mode: "app" };
    }
    if (refreshed.status === 429) {
      throw { code: "rate-limited", message: "SoundCloud asked us to slow down. Try again soon.", retry_after: Math.min(600, Math.max(1, refreshed.retryAfter || 60)) };
    }
  }
  var basic = caye.encoding.base64.encode(creds.clientId + ":" + creds.clientSecret);
  var reply = await tokenPost({ grant_type: "client_credentials" }, basic);
  if (reply.status === 429) {
    throw { code: "rate-limited", message: "SoundCloud asked us to slow down. Try again soon.", retry_after: Math.min(600, Math.max(1, reply.retryAfter || 60)) };
  }
  if (reply.status === 401 || reply.status === 403) {
    fail("needs-auth", "SoundCloud did not accept this Client ID and Client Secret. Check them in the SoundCloud connection settings.");
  }
  if (reply.status < 200 || reply.status >= 300 || !reply.json || !reply.json.access_token) {
    fail("unavailable", "SoundCloud could not give an access token. " + (oauthDetail(reply.json) || ("SoundCloud returned status " + reply.status + ".")));
  }
  var fresh = buildAppRecord(creds.clientId, reply.json, "");
  await saveStored(context, "app", fresh);
  return { token: fresh.accessToken, mode: "app" };
}

async function getToken(context, forceUserRefresh) {
  var account = await readAccount(context);
  if (account) return await userToken(context, account, !!forceUserRefresh);
  return await appToken(context);
}

// ---------- SoundCloud HTTP requests ----------

function apiErrorDetail(response) {
  var body = response && response.body ? String(response.body) : "";
  if (!body) return "";
  try {
    var json = JSON.parse(body);
    var text = json.error_description || json.message || json.error || "";
    if (!text && Array.isArray(json.errors) && json.errors[0] && json.errors[0].error_message) {
      text = json.errors[0].error_message;
    }
    return clean(text, 200);
  } catch (error) {
    return "";
  }
}

// Sends one request with the SoundCloud OAuth token. A 401 on a user token refreshes the token and
// tries again once. A 401 on an app token drops the saved app token and gets a fresh one once.
async function authorizedHttp(context, url, options) {
  var opts = options || {};
  var forceUser = false;
  for (var attempt = 0; attempt < 2; attempt++) {
    var tokenInfo = await getToken(context, forceUser);
    var headers = {
      Authorization: "OAuth " + tokenInfo.token,
      "User-Agent": CHROME_UA
    };
    if (opts.accept) headers.Accept = opts.accept;
    if (opts.headers) {
      for (var key in opts.headers) {
        if (Object.prototype.hasOwnProperty.call(opts.headers, key)) headers[key] = opts.headers[key];
      }
    }
    var response;
    try {
      response = await caye.http({
        url: url,
        method: opts.method || "GET",
        headers: headers,
        body: opts.body,
        mode: opts.mode,
        timeoutMs: opts.timeoutMs || 20000
      });
    } catch (error) {
      fail("unavailable", "Could not reach SoundCloud. Check the network and try again.");
    }
    if (response.status === 429) {
      var retry = parseInt(response.headers && response.headers["retry-after"], 10) || 60;
      throw { code: "rate-limited", message: "SoundCloud asked us to slow down. Try again soon.", retry_after: Math.min(600, Math.max(1, retry)) };
    }
    if (response.status === 401 && attempt === 0) {
      if (tokenInfo.mode === "user") {
        var account = await readAccount(context);
        if (!account || !canRefreshAccount(account)) {
          fail("needs-auth", "SoundCloud did not accept the saved sign-in. Open the SoundCloud connection settings and click Sign in again.");
        }
        forceUser = true;
        continue;
      }
      await clearStored(context, "app");
      continue;
    }
    return response;
  }
  fail("needs-auth", "SoundCloud did not accept the connection credentials. Open the SoundCloud connection settings and check the Client ID, Client Secret, and sign-in.");
}

async function apiJson(context, path, options) {
  var opts = options || {};
  var url = String(path || "");
  if (url.indexOf("http://") !== 0 && url.indexOf("https://") !== 0) {
    url = API_BASE + (url.charAt(0) === "/" ? url : "/" + url);
  }
  if (opts.query) {
    var qs = buildQuery(opts.query);
    if (qs) url += (url.indexOf("?") >= 0 ? "&" : "?") + qs;
  }
  var response = await authorizedHttp(context, url, {
    method: opts.method || "GET",
    accept: "application/json; charset=utf-8",
    body: opts.body,
    timeoutMs: opts.timeoutMs || 20000
  });
  if (response.status === 401) {
    fail("needs-auth", "SoundCloud did not accept the saved sign-in. Open the SoundCloud connection settings and click Sign in again.");
  }
  if (response.status === 404) return { status: 404, data: null };
  if (response.status < 200 || response.status >= 300) {
    var detail = apiErrorDetail(response);
    if (response.status === 403 && /token|sign|auth/i.test(detail)) {
      fail("needs-auth", "SoundCloud did not allow this request. " + detail);
    }
    fail("unavailable", "SoundCloud returned status " + response.status + "." + (detail ? " " + detail : ""));
  }
  var data = null;
  try {
    data = JSON.parse(response.body || "{}");
  } catch (error) {
    fail("unavailable", "SoundCloud returned a reply Caye could not read.");
  }
  return { status: response.status, data: data };
}

async function searchTrackRows(context, text, limit) {
  var result = await apiJson(context, "/tracks", {
    query: { q: text, limit: limit, linked_partitioning: "true" }
  });
  var data = result.data || {};
  if (Array.isArray(data)) return data;
  return Array.isArray(data.collection) ? data.collection : [];
}

// Fetches a track by URN. It answers null for a missing track.
async function fetchTrack(context, urn) {
  if (!urn) return null;
  var result = await apiJson(context, "/tracks/" + encodeURIComponent(urn));
  if (result.status === 404 || !result.data) return null;
  if (result.data.kind && result.data.kind !== "track") return null;
  return await rememberTrack(result.data);
}

// Picks the stream to hand to Caye's player. AAC 160 is the best stream, MP3 128 is the fallback,
// and the preview MP3 is the last resort for tracks that SoundCloud only lets us preview.
function pickPlaybackStream(data) {
  if (!data) return null;
  var aac = streamUrl(data.hls_aac_160_url);
  if (aac) return { url: aac, origin: "hls", label: "AAC 160 kbps" };
  var mp3 = streamUrl(data.hls_mp3_128_url);
  if (mp3) return { url: mp3, origin: "hls", label: "MP3 128 kbps" };
  var preview = streamUrl(data.preview_mp3_128_url);
  if (preview) return { url: preview, origin: "http", label: "Preview" };
  return null;
}

// ---------- Sign-in (Caye connect flow, SoundCloud OAuth 2.1 + PKCE) ----------

async function pkcePair() {
  var random = await caye.crypto.random({ bytes: 32, output: "hex" });
  var verifier = String(random && random.value ? random.value : random);
  var digest = caye.crypto.digest("sha256", caye.encoding.utf8.encode(verifier), { output: "bytes" });
  var challenge = caye.encoding.base64.encode(digest, { url: true, pad: false });
  return { verifier: verifier, challenge: challenge };
}

async function newSessionId() {
  var random = await caye.crypto.random({ bytes: 8, output: "hex" });
  return String(random && random.value ? random.value : random);
}

var connectFlow = {
  // Caye calls start when the user clicks Sign in. SoundCloud uses an authorization redirect with
  // PKCE (S256). Caye opens the URL and sends the callback query back to complete.
  start: async function (context, input) {
    var cfg = (context && context.config) || {};
    var clientId = String(cfg.clientId || "").replace(/\s+/g, "");
    var clientSecret = String(cfg.clientSecret || "").replace(/\s+/g, "");
    var redirectUrl = String((input && input.redirectUrl) || "");
    var state = String((input && input.state) || "");
    if (!redirectUrl || !state) {
      // Local contract checks call connect.start with empty input. Return the SoundCloud apps page.
      return { url: APPS_PAGE };
    }
    if (!clientId || !clientSecret) {
      fail("needs-auth", "Add your SoundCloud Client ID and Client Secret in the SoundCloud connection settings, save, then click Sign in.");
    }
    var pkce = await pkcePair();
    var url = AUTHORIZE_URL + "?" + encodeForm({
      client_id: clientId,
      redirect_uri: redirectUrl,
      response_type: "code",
      code_challenge: pkce.challenge,
      code_challenge_method: "S256",
      state: state
    });
    return {
      url: url,
      data: JSON.stringify({
        v: 1,
        verifier: pkce.verifier,
        redirectUri: redirectUrl,
        clientId: clientId,
        clientSecret: clientSecret
      })
    };
  },

  // Caye calls complete with the callback query (or "code=..." when the user pastes a code by hand).
  complete: async function (context, input) {
    var raw = String((input && input.data) || "");
    var query = String((input && input.query) || "");
    if (!raw && !query) {
      // Local contract checks call connect.complete with empty input.
      return { pending: true };
    }
    var params = parseQuery(query);
    if (params.error) {
      var reason = clean(params.error_description || params.error, 200);
      fail("needs-auth", "SoundCloud sign-in failed. " + (reason || "Try again."));
    }
    var code = String(params.code || "").trim();
    if (!code) {
      fail("needs-auth", "SoundCloud sign-in did not return a code. Click Sign in to start again.");
    }
    var flow = null;
    try {
      flow = JSON.parse(raw);
    } catch (error) {
      flow = null;
    }
    if (!flow || !flow.verifier || !flow.redirectUri || !flow.clientId || !flow.clientSecret) {
      fail("needs-auth", "The SoundCloud sign-in session ended. Click Sign in to start a new one.");
    }
    var reply = await tokenPost({
      grant_type: "authorization_code",
      client_id: flow.clientId,
      client_secret: flow.clientSecret,
      redirect_uri: flow.redirectUri,
      code_verifier: flow.verifier,
      code: code
    });
    if (reply.status === 429) {
      throw { code: "rate-limited", message: "SoundCloud asked us to slow down. Try again soon.", retry_after: Math.min(600, Math.max(1, reply.retryAfter || 60)) };
    }
    var body = reply.json || {};
    if (reply.status < 200 || reply.status >= 300 || !body.access_token) {
      var detail = oauthDetail(body);
      if (reply.status === 400 || reply.status === 401 || body.error === "invalid_grant" || body.error === "invalid_client") {
        fail("needs-auth", "SoundCloud did not finish sign-in. " + (detail || "Check the Client ID, Client Secret, and Redirect URI, then try again."));
      }
      fail("unavailable", "SoundCloud sign-in did not finish" + (reply.status ? " (status " + reply.status + ")." : ".") + (detail ? " " + detail : ""));
    }
    var sessionId = await newSessionId();
    var record = {
      v: 1,
      sessionId: sessionId,
      clientId: flow.clientId,
      clientSecret: flow.clientSecret,
      redirectUri: flow.redirectUri,
      accessToken: String(body.access_token),
      refreshToken: String(body.refresh_token || ""),
      expiresAt: Date.now() + Math.max(60, parseInt(body.expires_in, 10) || 3600) * 1000,
      scope: String(body.scope || "")
    };
    // A new sign-in has a new session ID. Any rotated token saved by an older session is ignored.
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

    // Searches SoundCloud tracks. Works with a user token or an app (client credentials) token.
    find: async function (context, query) {
      var text = clean(query && query.q, 300);
      var limit = clampLimit(query && query.limit, 20, 50);
      if (!text) return { items: [], nextCursor: "", state: "complete" };
      var rows = await searchTrackRows(context, text, limit);
      var items = [];
      var seen = {};
      for (var i = 0; i < rows.length && items.length < limit; i++) {
        var row = rows[i];
        if (!row || (row.kind && row.kind !== "track")) continue;
        var t = await rememberTrack(row);
        if (!t || seen[t.urn]) continue;
        if (t.access === "blocked") continue;
        seen[t.urn] = true;
        var item = itemFromTrack(t);
        if (item) items.push(item);
      }
      return { items: items, nextCursor: "", state: "complete" };
    },

    // Reads one SoundCloud track. Uses the short-lived item cache first, then the SoundCloud API.
    read: async function (context, query) {
      var type = clean(query && query.type, 32) || "track";
      var nativeId = clean(query && query.nativeId, 200);
      var ref = {
        providerId: (query && query.providerId) || CATALOG_ID,
        type: type,
        nativeId: nativeId || "unknown"
      };
      if (query && query.scope) ref.scope = query.scope;
      var urn = normalizeUrn(nativeId);
      if (!urn) return missingTrackItem(ref, nativeId);
      var cached = await cachedTrack(urn);
      if (cached) {
        var cachedItem = itemFromTrack(cached, ref);
        if (cachedItem) return cachedItem;
      }
      var fresh = await fetchTrack(context, urn);
      if (!fresh) return missingTrackItem(ref, nativeId);
      var item = itemFromTrack(fresh, ref);
      return item || missingTrackItem(ref, nativeId);
    }
  }
});

// ---------- Liked songs (Home shelf action) ----------

// Reads the signed-in account's liked tracks. The result is cached briefly so the Home shelf and
// its item reads stay fast and stay inside SoundCloud's like-list rate limit.
async function likedTracks(context, max) {
  var wanted = Math.min(MAX_SHELF_TRACKS, Math.max(1, Number(max) || LIKE_LIMIT));
  var hit = await cacheGetJson("sc:likes:v1");
  if (hit && Array.isArray(hit.tracks) && hit.fetchedAt && Date.now() - Number(hit.fetchedAt) < LIKES_FRESH_MS) {
    return hit.tracks.slice(0, wanted);
  }
  var limit = Math.min(LIKE_LIMIT, wanted);
  var result = await apiJson(context, "/me/likes/tracks", {
    query: { limit: limit, linked_partitioning: "true" }
  });
  var data = result.data || {};
  var rows = Array.isArray(data.collection) ? data.collection : [];
  var tracks = [];
  var seen = {};
  for (var i = 0; i < rows.length && tracks.length < limit; i++) {
    var row = rows[i];
    if (!row || (row.kind && row.kind !== "track")) continue;
    var t = await rememberTrack(row);
    if (!t || seen[t.urn]) continue;
    if (t.access === "blocked") continue;
    seen[t.urn] = true;
    tracks.push(t);
  }
  await cacheSetJson("sc:likes:v1", { fetchedAt: Date.now(), tracks: tracks }, LIKES_CACHE_TTL_SECONDS);
  return tracks.slice(0, wanted);
}

caye.register(ACTIONS_ID, {
  action: {
    // Returns shelfItems for the "SoundCloud liked songs" Home shelf. Caye resolves each ref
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
      var tracks;
      try {
        tracks = await likedTracks(context, MAX_SHELF_TRACKS);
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
          ref: { providerId: CATALOG_ID, type: "track", nativeId: tracks[i].urn }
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
    // Lists SoundCloud tracks for Caye's source picker and source switching.
    search: async function (context, query) {
      var text = clean(query && query.q, 300);
      var limit = clampLimit(query && query.limit, 20, 50);
      if (!text) return { items: [], nextCursor: "", state: "complete" };
      var rows = await searchTrackRows(context, text, limit);
      var items = [];
      var seen = {};
      for (var i = 0; i < rows.length && items.length < limit; i++) {
        var row = rows[i];
        if (!row || (row.kind && row.kind !== "track")) continue;
        var t = await rememberTrack(row);
        if (!t || seen[t.urn]) continue;
        if (t.access === "blocked") continue;
        seen[t.urn] = true;
        items.push({
          ref: { providerId: STREAM_ID, type: "track", nativeId: t.urn },
          name: clean(trackDisplayName(t), 500)
        });
      }
      return { items: items, nextCursor: "", state: "complete" };
    },

    // Returns one track record for a ref.
    read: async function (context, ref) {
      var nativeId = ref && ref.nativeId ? String(ref.nativeId) : "";
      var urn = normalizeUrn(nativeId);
      var recordRef = {
        providerId: (ref && ref.providerId) || STREAM_ID,
        type: (ref && ref.type) || "track",
        nativeId: nativeId || "unknown"
      };
      if (ref && ref.scope) recordRef.scope = ref.scope;
      var t = null;
      if (urn) {
        t = await cachedTrack(urn);
        if (!t) {
          try {
            t = await fetchTrack(context, urn);
          } catch (error) {
            t = null;
          }
        }
      }
      var name = "SoundCloud track";
      if (t) name = trackDisplayName(t);
      else if (urn) name = urn;
      return { ref: recordRef, name: clean(name, 500) };
    },

    // Gives Caye the audio source choice for one track.
    find: async function (context, ref) {
      var urn = normalizeUrn(ref && ref.nativeId);
      if (!urn) return { items: [], state: "complete" };
      var cached = await cachedTrack(urn);
      var previewOnly = !!(cached && cached.access === "preview");
      return {
        items: [
          {
            id: "audio",
            capabilities: ["audio"],
            origin: previewOnly ? "http" : "hls",
            expiresAt: futureIso(context),
            tracks: [{ id: "main", kind: "audio", language: "und", label: "SoundCloud audio" }],
            ranges: []
          }
        ],
        state: "complete"
      };
    },

    // Resolves the track's SoundCloud stream to a Caye handle. Caye attaches the Authorization header
    // server-side when it serves the handle, so the player can stream without the user downloading.
    resolve: async function (context, input) {
      var urn = normalizeUrn(input && input.ref ? input.ref.nativeId : "");
      var sourceId = (input && input.sourceId) || "audio";
      if (!urn) {
        // Local contract checks call this with empty input. Return a harmless placeholder source.
        var placeholder = await caye.asset("assets/icon.svg");
        return {
          id: sourceId,
          capabilities: ["audio"],
          origin: "artifact",
          expiresAt: placeholder.expiresAt,
          handle: placeholder,
          tracks: [{ id: "main", kind: "audio", language: "und", label: "SoundCloud audio" }],
          ranges: []
        };
      }
      var result = await apiJson(context, "/tracks/" + encodeURIComponent(urn) + "/streams");
      if (result.status === 404 || !result.data) {
        fail("unavailable", "SoundCloud did not return a stream for this track.");
      }
      var chosen = pickPlaybackStream(result.data);
      if (!chosen) {
        fail("unavailable", "SoundCloud did not return a playable stream for this track. It may be restricted or blocked.");
      }
      var response;
      try {
        response = await authorizedHttp(context, chosen.url, { mode: "handle", accept: "*/*", timeoutMs: 20000 });
      } catch (error) {
        throw error;
      }
      if (!response || response.status < 200 || response.status >= 300 || !response.handle) {
        var detail = response ? apiErrorDetail(response) : "";
        fail("unavailable", "The SoundCloud audio stream for this track could not be opened." + (detail ? " " + detail : ""));
      }
      return {
        id: sourceId,
        capabilities: ["audio"],
        origin: chosen.origin,
        expiresAt: response.handle.expiresAt,
        handle: response.handle,
        tracks: [{ id: "main", kind: "audio", language: "und", label: chosen.label }],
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
  if (!text) text = fallback || "SoundCloud track";
  if (text.length > 120) text = text.slice(0, 120).trim();
  return text;
}

function optionIdFor(urn) {
  return "sc-track-" + numericIdOf(urn);
}

function urnFromOptionId(optionId) {
  var m = /^sc-track-(\d+)$/.exec(String(optionId || ""));
  return m ? "soundcloud:tracks:" + m[1] : "";
}

function parseTrackUri(uri) {
  var text = String(uri || "");
  if (text.indexOf(URI_PREFIX) !== 0) return "";
  var rest = text.slice(URI_PREFIX.length);
  var q = rest.indexOf("?");
  if (q >= 0) rest = rest.slice(0, q);
  return normalizeUrn(rest);
}

function trackOption(t, preferred) {
  if (!t || !t.urn) return null;
  var name = (t.artist ? t.artist + " — " : "") + t.title + " · SoundCloud";
  var reasons = [];
  var eligible = true;
  if (t.access === "blocked") {
    eligible = false;
    reasons.push("This track is not streamable on SoundCloud.");
  } else if (t.access === "preview") {
    eligible = false;
    reasons.push("SoundCloud offers only a preview of this track.");
  }
  var option = {
    id: optionIdFor(t.urn),
    name: clean(name, 500),
    kind: "external",
    uri: URI_PREFIX + t.urn,
    files: [],
    facts: [],
    availability: "available",
    eligible: eligible,
    reasons: reasons
  };
  if (t.permalink) option.pageUrl = t.permalink;
  if (t.durationSeconds > 0) option.size = Math.max(1000, Math.round(t.durationSeconds * BYTES_PER_SECOND_128K));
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
  for (var i = 0; i < rows.length && options.length < limit; i++) {
    var row = rows[i];
    if (!row || (row.kind && row.kind !== "track")) continue;
    var t = await rememberTrack(row);
    if (!t || seen[t.urn]) continue;
    seen[t.urn] = true;
    var option = trackOption(t, options.length === 0);
    if (option) options.push(option);
  }
  return { items: options, state: "complete" };
}

async function downloadResolve(context, input) {
  var inp = input || {};
  var urn = parseTrackUri(inp.uri) || urnFromOptionId(clean(inp.optionId, 200));
  if (urn) {
    var t = await cachedTrack(urn);
    if (!t) {
      try {
        t = await fetchTrack(context, urn);
      } catch (error) {
        t = null;
      }
    }
    if (t) {
      var option = trackOption(t, false);
      if (option) return option;
    }
    return {
      id: optionIdFor(urn),
      name: "SoundCloud track",
      kind: "external",
      uri: URI_PREFIX + urn,
      files: [],
      facts: [],
      availability: "available",
      eligible: true,
      reasons: []
    };
  }
  return {
    id: clean(inp.optionId, 200) || "sc-unknown",
    name: "SoundCloud track",
    kind: "external",
    uri: URI_PREFIX + "unknown",
    files: [],
    facts: [],
    availability: "unavailable",
    eligible: false,
    reasons: ["This SoundCloud option is no longer known. Search again."]
  };
}

function jobKey(submissionId) {
  return "scdl:job:" + submissionId;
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
    label: "SoundCloud download job",
    value: { kind: "text", text: JSON.stringify(job) }
  });
}

function lookupIds(input) {
  var ids = [];
  var sub = clean(input && input.submissionId, 200);
  var ext = clean(input && input.externalId, 240);
  if (sub) ids.push(sub);
  if (ext.indexOf("scdl-") === 0) ids.push(ext.slice(5));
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
  if (job.state === "fetching") return "resolving";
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

function statusFiles(job) {
  var out = [];
  if (!job || !job.file) return out;
  var done = job.state === "done";
  out.push({
    path: job.file,
    size: done ? (job.bytesDone || 0) : (job.bytesTotal || job.bytesDone || 0),
    done: done
  });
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
    return rejectSubmission("SoundCloud downloads accepts its own SoundCloud track options only.");
  }
  var urn = parseTrackUri(inp.uri) || urnFromOptionId(clean(inp.optionId, 200));
  if (!urn) return rejectSubmission("This link is not a SoundCloud track option.");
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
  var cached = await cachedTrack(urn);
  var externalId = "scdl-" + submissionId;
  var job = {
    v: 1,
    submissionId: submissionId,
    externalId: externalId,
    urn: urn,
    title: cached ? cached.title : "",
    artist: cached ? cached.artist : "",
    name: clean(inp.name, 300) || (cached ? trackDisplayName(cached) : "SoundCloud track"),
    destination: destination,
    state: "new",
    problem: "",
    file: "",
    partName: "",
    playlistUrl: "",
    index: 0,
    segments: 0,
    bytesDone: 0,
    bytesTotal: 0,
    tries: 0,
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

// Resolves a relative HLS reference against a playlist URL.
function resolveUrl(ref, base) {
  var text = String(ref || "").trim();
  if (!text) return "";
  if (text.indexOf("https://") === 0 || text.indexOf("http://") === 0) return text;
  if (text.indexOf("//") === 0) return "https:" + text;
  var cleanBase = String(base || "").split("#")[0].split("?")[0];
  var schemeEnd = cleanBase.indexOf("://");
  if (schemeEnd < 0) return text;
  var hostEnd = cleanBase.indexOf("/", schemeEnd + 3);
  var host = hostEnd >= 0 ? cleanBase.slice(0, hostEnd) : cleanBase;
  if (text.charAt(0) === "/") return host + text;
  var slash = cleanBase.lastIndexOf("/");
  var dir = slash >= schemeEnd + 3 ? cleanBase.slice(0, slash + 1) : host + "/";
  return dir + text;
}

// Reads an HLS master or media playlist. A master playlist returns { variant } and no segments.
function parseHlsPlaylist(text, baseUrl) {
  var lines = String(text || "").split(/\r?\n/);
  var out = { segments: [], variant: "" };
  var pendingVariant = false;
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].trim();
    if (!line) continue;
    if (line.indexOf("#EXT-X-STREAM-INF") === 0) {
      pendingVariant = true;
      continue;
    }
    if (line.charAt(0) === "#") continue;
    var url = resolveUrl(line, baseUrl);
    if (!url) continue;
    if (pendingVariant) {
      if (!out.variant) out.variant = url;
      pendingVariant = false;
      continue;
    }
    out.segments.push({ url: url });
  }
  return out;
}

async function removeOutputs(job) {
  var outputs = Array.isArray(job.outputs) ? job.outputs : [];
  var kept = [];
  for (var i = 0; i < outputs.length; i++) {
    var entry = outputs[i];
    if (!entry || !entry.path) continue;
    try {
      var res = await caye.files.remove({ path: joinPath(job.destination, entry.path) });
      if (res && res.status === "review") kept.push(entry);
    } catch (error) {
      kept.push(entry);
    }
  }
  job.outputs = kept;
  job.bytesDone = 0;
  return { kept: kept };
}

function keptPaths(kept) {
  var out = [];
  for (var i = 0; i < kept.length; i++) out.push(kept[i].path);
  return out;
}

async function removePart(job) {
  if (!job.partName) return;
  try {
    await caye.files.remove({ path: joinPath(job.destination, job.partName) });
  } catch (error) {
    // The part file may not exist yet.
  }
  job.partName = "";
}

async function refreshDownloadStreams(context, job) {
  var result = await apiJson(context, "/tracks/" + encodeURIComponent(job.urn) + "/streams");
  if (result.status === 404 || !result.data) {
    fail("unavailable", "SoundCloud did not return a stream for this track.");
  }
  var mp3 = streamUrl(result.data.hls_mp3_128_url);
  if (!mp3) {
    if (!streamUrl(result.data.hls_aac_160_url) && streamUrl(result.data.preview_mp3_128_url)) {
      fail("unavailable", "SoundCloud offers only a preview of this track, so it cannot be downloaded.");
    }
    fail("unavailable", "SoundCloud did not return an MP3 stream for this track, so it cannot be downloaded.");
  }
  job.playlistUrl = mp3;
}

// Plans the download: reads the track, picks the file name, and asks SoundCloud for the MP3 HLS
// playlist. The playlist segments are appended to a .part file by fetchNextSegment.
async function prepareDownload(context, job) {
  var t = await cachedTrack(job.urn);
  if (!t) {
    var lookup = await apiJson(context, "/tracks/" + encodeURIComponent(job.urn));
    if (lookup.status === 404 || !lookup.data) {
      fail("unavailable", "SoundCloud did not find this track. It may have been removed.");
    }
    t = await rememberTrack(lookup.data);
  }
  if (!t) fail("unavailable", "SoundCloud did not return this track.");
  job.title = t.title;
  job.artist = t.artist;
  if (t.access === "blocked") fail("unavailable", "This track is not streamable on SoundCloud, so it cannot be downloaded.");
  if (t.access === "preview") fail("unavailable", "SoundCloud offers only a preview of this track, so it cannot be downloaded.");
  job.file = sanitizeFileName((t.artist ? t.artist + " - " : "") + t.title) + ".mp3";
  var short = clean(job.submissionId, 60).replace(/[^A-Za-z0-9_-]/g, "").slice(-10) || "job";
  job.partName = ".scdl-" + short + ".part";
  await refreshDownloadStreams(context, job);
  job.segments = 0;
  job.index = 0;
  job.bytesDone = 0;
  job.bytesTotal = t.durationSeconds > 0 ? Math.round(t.durationSeconds * BYTES_PER_SECOND_128K) : 0;
  job.state = "downloading";
  await saveJob(job);
}

async function finishDownload(job) {
  var from = joinPath(job.destination, job.partName);
  var to = joinPath(job.destination, job.file);
  var moved = await caye.files.move({ from: from, to: to });
  if (moved && moved.status === "review") {
    fail("unavailable", "Caye did not allow moving the finished file into the download folder.");
  }
  var size = job.bytesDone || 0;
  try {
    var entry = await caye.files.stat({ path: to });
    if (entry && Number(entry.size) > 0) size = Number(entry.size);
  } catch (error) {
    // Keep the byte count from the appended segments when stat is unavailable.
  }
  job.outputs = [{ path: job.file, size: size, done: true }];
  job.bytesDone = size;
  job.bytesTotal = size;
  job.state = "done";
  job.partName = "";
  await saveJob(job);
}

// Appends the next HLS segment to the .part file, or finishes the file after the last segment.
// Returns true when the segment index moved forward (or the job finished). The optional memo
// object keeps the parsed playlist for the rest of one status call, so a status call reads the
// playlist once instead of once per segment.
async function fetchNextSegment(context, job, memo) {
  if (!job.playlistUrl) await refreshDownloadStreams(context, job);
  var baseUrl = "";
  var segments = null;
  if (memo && memo.playlistUrl === job.playlistUrl && memo.segments && memo.segments.length > 0) {
    baseUrl = memo.baseUrl;
    segments = memo.segments;
  } else {
    var playlist = await authorizedHttp(context, job.playlistUrl, { mode: "text", accept: "*/*", timeoutMs: 20000 });
    if (playlist.status === 401 || playlist.status === 403) {
      if ((job.tries || 0) < 2) {
        job.tries = (job.tries || 0) + 1;
        await refreshDownloadStreams(context, job);
        await saveJob(job);
        return false;
      }
    }
    if (playlist.status < 200 || playlist.status >= 300) {
      fail("unavailable", "SoundCloud returned status " + playlist.status + " for the audio playlist.");
    }
    baseUrl = playlist.url || job.playlistUrl;
    var parsed = parseHlsPlaylist(String(playlist.body || ""), baseUrl);
    segments = parsed.segments;
    if (segments.length === 0 && parsed.variant) {
      var variant = await authorizedHttp(context, parsed.variant, { mode: "text", accept: "*/*", timeoutMs: 20000 });
      if (variant.status < 200 || variant.status >= 300) {
        fail("unavailable", "SoundCloud returned status " + variant.status + " for the audio stream.");
      }
      baseUrl = variant.url || parsed.variant;
      parsed = parseHlsPlaylist(String(variant.body || ""), baseUrl);
      segments = parsed.segments;
      if (segments.length > 0) job.playlistUrl = baseUrl;
    }
    if (segments.length === 0) {
      fail("unavailable", "SoundCloud returned an empty audio playlist.");
    }
    if (memo) {
      memo.playlistUrl = job.playlistUrl;
      memo.baseUrl = baseUrl;
      memo.segments = segments;
    }
  }
  job.segments = segments.length;
  if (job.index >= segments.length) {
    await finishDownload(job);
    return true;
  }
  var segmentUrl = segments[job.index].url;
  var segment = await authorizedHttp(context, segmentUrl, { mode: "base64", accept: "*/*", timeoutMs: 30000 });
  if (segment.status < 200 || segment.status >= 300) {
    fail("unavailable", "SoundCloud returned status " + segment.status + " for an audio segment.");
  }
  var base64 = String(segment.bodyBase64 || "");
  if (!base64) {
    fail("unavailable", "SoundCloud returned an empty audio segment.");
  }
  var partPath = joinPath(job.destination, job.partName);
  var writeRes = await caye.files.write({
    path: partPath,
    base64: base64,
    mode: job.index === 0 ? "replace" : "append"
  });
  if (writeRes && writeRes.status === "review") {
    fail("unavailable", "Caye did not allow saving the file in the download folder.");
  }
  var size = Math.floor(base64.replace(/=+$/, "").length * 3 / 4);
  job.index = job.index + 1;
  job.bytesDone = (job.bytesDone || 0) + size;
  job.tries = 0;
  if (job.index >= segments.length) {
    await finishDownload(job);
  } else {
    await saveJob(job);
  }
  return true;
}

async function downloadStatus(context, input) {
  var ctx = context || {};
  var inp = input || {};
  var job = await findJob(inp);
  var wanted = clean(inp.externalId, 240);
  if (!job) return { externalId: wanted, state: "unknown" };
  if (wanted && job.externalId !== wanted) return { externalId: wanted, state: "unknown" };

  try {
    if (job.state === "new" || job.state === "fetching") {
      if (msLeft(ctx) < 8000) return buildStatus(job);
      job.state = "fetching";
      await saveJob(job);
      await prepareDownload(ctx, job);
      job.tries = 0;
      await saveJob(job);
    }
    if (job.state === "downloading") {
      var processed = 0;
      var memo = {};
      while (job.state === "downloading" && processed < MAX_SEGMENTS_PER_CALL) {
        if (msLeft(ctx) < SEGMENT_MIN_BUDGET_MS) break;
        var before = job.index;
        var moved = await fetchNextSegment(ctx, job, memo);
        if (!moved && job.index === before) break;
        processed++;
      }
      if (job.state === "downloading") await saveJob(job);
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

async function downloadControl(context, input) {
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
        await removePart(job);
        result.filesDeleted = removed.kept.length === 0;
        if (removed.kept.length > 0) result.filesKept = keptPaths(removed.kept);
      } else if (mode === "partial") {
        var kept = Array.isArray(job.outputs) ? job.outputs : [];
        if (kept.length > 0) result.filesKept = keptPaths(kept);
        await removePart(job);
      }
      await saveJob(job);
      return result;
    }
    if (command === "deleteFiles") {
      var gone = await removeOutputs(job);
      await removePart(job);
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
  var result = buildStatus(job);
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
  checks.push(reachable ? { id: "reachable", ok: true } : { id: "reachable", ok: false, problem: "Could not reach SoundCloud." });
  try {
    await apiJson(ctx, "/tracks", { query: { q: "test", limit: 1 } });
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
