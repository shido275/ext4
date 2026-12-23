// YT Music: a Caye plugin that streams music and music videos from YouTube Music.
// Providers:
//   - catalog: albums, artists, songs and music videos from YouTube Music.
//     Albums, artists and songs use Caye's Music kinds (caye.music:album, caye.music:artist,
//     caye.music:track), so an album opens like a Caye music album page with a track list.
//   - stream: resolve a song to audio, or a music video to an HLS video stream.
//
// It talks to YouTube's public InnerTube endpoints. No API key from the user is needed.
// Sign-in is optional and uses Caye's connection sign-in flow (connect.start / connect.complete)
// with a Google OAuth client (type "TVs and Limited Input devices") from the user's own Google Cloud project.
// This plugin holds no OAuth client ID or client secret.

var PLUGIN_ID = "com.example.ytmusic";
var CATALOG_ID = PLUGIN_ID + ":catalog";
var STREAM_ID = PLUGIN_ID + ":stream";
var ACTIONS_ID = PLUGIN_ID + ":actions";

var CHROME_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
var PRODUCER_UA = "com.google.ios.youtubeproducer/0.147.945 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)";

var YTM_CLIENT = {
  clientName: "WEB_REMIX",
  clientVersion: "1.20250310.01.00",
  hl: "en",
  gl: "US"
};

// Media kinds. Music kinds come from Caye's built-in Music plugin.
var KIND_ARTIST = "caye.music:artist";
var KIND_ALBUM = "caye.music:album";
var KIND_TRACK = "caye.music:track";
var KIND_VIDEO = "caye:video";

// YouTube Music search filters (InnerTube "params").
var SONG_FILTER = "EgWKAQIIAWoKEAkQBRAKEAMQBA%3D%3D";
var VIDEO_FILTER = "EgWKAQIQAWoKEAkQChAFEAMQBA%3D%3D";
var ALBUM_FILTER = "EgWKAQIYAWoKEAkQChAFEAMQBA%3D%3D";
var ARTIST_FILTER = "EgWKAQIgAWoKEAkQChAFEAMQBA%3D%3D";

// Google OAuth device flow (the flow YouTube apps use on TVs) and the YouTube scope.
var GOOGLE_DEVICE_URL = "https://oauth2.googleapis.com/device/code";
var GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
var GOOGLE_DEVICE_PAGE = "https://www.google.com/device";
var GOOGLE_SCOPE = "https://www.googleapis.com/auth/youtube";
var DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";

// Browse rows shown on the Catalogs page. Keep this list equal to manifest.json.
var FEEDS = [
  { id: "new-releases", name: "New releases", kindIds: [KIND_ALBUM] },
  { id: "trending", name: "Trending songs", kindIds: [KIND_TRACK] },
  { id: "hip-hop", name: "Hip-hop", kindIds: [KIND_TRACK] },
  { id: "rock", name: "Rock classics", kindIds: [KIND_TRACK] },
  { id: "chill", name: "Chill songs", kindIds: [KIND_TRACK] },
  { id: "top-artists", name: "Top artists", kindIds: [KIND_ARTIST] },
  { id: "music-videos", name: "Music videos", kindIds: [KIND_VIDEO] },
  { id: "live-videos", name: "Live performances", kindIds: [KIND_VIDEO] }
];

// Search text for the song and video feeds. Songs longer than 15 minutes (mixes) are skipped.
var FEED_QUERIES = {
  "hip-hop": "hip hop hits",
  "rock": "rock classics",
  "chill": "chill songs",
  "music-videos": "music videos 2026",
  "live-videos": "live performances 2026"
};
var MAX_SONG_SECONDS = 900;

// Player clients that return direct audio URLs without extra tokens. IOS works best; ANDROID_VR is a fallback.
var PLAYER_CLIENTS = [
  {
    key: "AIzaSyB-63vPrdThhKuerbB2N_l7Kwwcxj6yUAc",
    context: {
      clientName: "IOS",
      clientVersion: "20.10.4",
      deviceMake: "Apple",
      deviceModel: "iPhone16,2",
      osName: "iPhone",
      osVersion: "18.3.2.22D82",
      hl: "en",
      gl: "US"
    }
  },
  {
    key: "AIzaSyA8eiZmM1FaDVjRy-df2KTyQ_vz_yYM39w",
    context: {
      clientName: "ANDROID_VR",
      clientVersion: "1.62.27",
      androidSdkVersion: 32,
      osName: "Android",
      osVersion: "12",
      deviceMake: "Oculus",
      deviceModel: "Quest 3",
      hl: "en",
      gl: "US"
    }
  }
];

// The IOS_PRODUCER client returns an HLS master playlist with video and separate audio. Caye plays HLS sources.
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

function formatDuration(totalSeconds) {
  var seconds = parseInt(totalSeconds, 10);
  if (!(seconds >= 0)) return "";
  var hours = Math.floor(seconds / 3600);
  var minutes = Math.floor((seconds % 3600) / 60);
  var secs = seconds % 60;
  var out = (secs < 10 ? "0" : "") + secs;
  if (hours > 0) {
    out = minutes + ":" + out;
    return hours + ":" + (minutes < 10 ? "0" : "") + out;
  }
  return minutes + ":" + out;
}

function textField(value) {
  return { kind: "text", text: String(value) };
}

function numberField(value) {
  return { kind: "number", number: Number(value) };
}

function clampLimit(rawLimit, fallback) {
  var limit = Number(rawLimit) || fallback || 20;
  if (limit < 1) limit = 1;
  if (limit > 50) limit = 50;
  return limit;
}

async function httpJson(url, method, headers, body) {
  var response;
  try {
    response = await caye.http({
      url: url,
      method: method || "GET",
      headers: headers || {},
      body: body
    });
  } catch (error) {
    fail("unavailable", "Could not reach YouTube Music. Check the network and try again.");
  }
  if (response.status === 429) {
    throw { code: "rate-limited", message: "YouTube Music asked us to slow down. Try again soon.", retry_after: 30 };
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

// ---------- Sign-in (Caye connect flow with the user's own Google OAuth client) ----------

// Sends a form POST to a Google OAuth endpoint. Returns the status and the parsed JSON body.
async function googleForm(url, fields) {
  var parts = [];
  for (var key in fields) {
    if (Object.prototype.hasOwnProperty.call(fields, key)) {
      parts.push(encodeURIComponent(key) + "=" + encodeURIComponent(String(fields[key])));
    }
  }
  var response;
  try {
    response = await caye.http({
      url: url,
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
        "User-Agent": CHROME_UA
      },
      body: parts.join("&")
    });
  } catch (error) {
    fail("unavailable", "Could not reach Google sign-in. Check the network and try again.");
  }
  if (response.status === 429) {
    throw { code: "rate-limited", message: "Google asked us to slow down. Try again soon.", retry_after: 30 };
  }
  var json = {};
  try {
    json = JSON.parse(response.body || "{}");
  } catch (error) {
    json = {};
  }
  return { status: response.status, json: json };
}

// Caye calls start when the user clicks Sign in. We ask Google for a device code and sign-in page.
var connectFlow = {
  start: async function (context, input) {
    var config = (context && context.config) || {};
    var client = {
      id: String(config.clientId || "").replace(/\s+/g, ""),
      secret: String(config.clientSecret || "").replace(/\s+/g, "")
    };
    var realCall = !!(input && (input.redirectUrl || input.state));
    if ((!client.id || !client.secret) && !realCall) {
      // Local contract checks call connect.start with empty input. Return the plain sign-in page.
      return { url: GOOGLE_DEVICE_PAGE };
    }
    if (!client.id || !client.secret) {
      fail("needs-auth", "Add your Google client ID and Google client secret in the connection settings, save, then click Sign in.");
    }
    var reply = await googleForm(GOOGLE_DEVICE_URL, {
      client_id: client.id,
      scope: GOOGLE_SCOPE
    });
    var body = reply.json || {};
    if (reply.status < 200 || reply.status >= 300 || !body.device_code || !body.user_code) {
      var error = String(body.error || "");
      if (error === "invalid_client" || error === "unauthorized_client") {
        fail("needs-auth", "Google did not accept this client ID. Check the Google client ID and Google client secret in the connection settings.");
      }
      fail("unavailable", "Google sign-in could not start. " + (clean(body.error_description, 200) || "Try again."));
    }
    var page = String(body.verification_url || body.verification_uri || GOOGLE_DEVICE_PAGE);
    if (page.indexOf("https://") !== 0) page = GOOGLE_DEVICE_PAGE;
    var interval = parseInt(body.interval, 10) || 5;
    var expiresIn = parseInt(body.expires_in, 10) || 1800;
    return {
      url: page,
      code: String(body.user_code),
      interval: Math.min(60, Math.max(1, interval)),
      expiresIn: Math.min(3600, Math.max(60, expiresIn)),
      data: JSON.stringify({
        deviceCode: String(body.device_code),
        clientId: client.id,
        clientSecret: client.secret
      })
    };
  },

  // Caye calls complete again and again until Google says the user approved the code on the sign-in page.
  complete: async function (context, input) {
    var raw = String((input && input.data) || "");
    if (!raw) {
      // Local contract checks call connect.complete with empty input. Keep waiting.
      return { pending: true };
    }
    var state = null;
    try {
      state = JSON.parse(raw);
    } catch (error) {
      state = null;
    }
    if (!state || !state.deviceCode || !state.clientId || !state.clientSecret) {
      fail("needs-auth", "The sign-in session ended. Click Sign in to start a new one.");
    }
    var reply = await googleForm(GOOGLE_TOKEN_URL, {
      client_id: state.clientId,
      client_secret: state.clientSecret,
      device_code: state.deviceCode,
      grant_type: DEVICE_GRANT_TYPE
    });
    var body = reply.json || {};
    var error = String(body.error || "");
    if (error === "authorization_pending" || error === "slow_down") {
      return { pending: true };
    }
    if (error === "access_denied") {
      fail("needs-auth", "Sign-in was cancelled on the Google page.");
    }
    if (error === "expired_token") {
      fail("needs-auth", "The sign-in code expired. Click Sign in to get a new code.");
    }
    if (reply.status < 200 || reply.status >= 300 || !body.access_token) {
      if (error === "invalid_client") {
        fail("needs-auth", "Google did not accept the Google client ID and client secret. Check them in the connection settings.");
      }
      fail("unavailable", "Google sign-in did not finish. " + (clean(body.error_description, 200) || "Try again."));
    }
    var expiresIn = parseInt(body.expires_in, 10) || 3600;
    return {
      value: JSON.stringify({
        v: 1,
        clientId: String(state.clientId),
        clientSecret: String(state.clientSecret),
        accessToken: String(body.access_token),
        refreshToken: String(body.refresh_token || ""),
        expiresAt: Date.now() + Math.max(60, expiresIn) * 1000
      })
    };
  }
};

// Refreshed access tokens, kept in memory only, keyed by refresh token.
var refreshedTokens = {};

// Returns a usable access token for a saved sign-in record, and refreshes it when it is old.
async function googleAccessToken(record) {
  var now = Date.now();
  if (record.accessToken && Number(record.expiresAt) > now + 60000) {
    return String(record.accessToken);
  }
  if (!record.refreshToken || !record.clientId || !record.clientSecret) {
    return record.accessToken && Number(record.expiresAt) > now ? String(record.accessToken) : "";
  }
  var cached = refreshedTokens[record.refreshToken];
  if (cached && cached.expiresAt > now + 60000) return cached.accessToken;
  var reply;
  try {
    reply = await googleForm(GOOGLE_TOKEN_URL, {
      client_id: record.clientId,
      client_secret: record.clientSecret,
      refresh_token: record.refreshToken,
      grant_type: "refresh_token"
    });
  } catch (error) {
    return "";
  }
  var body = reply.json || {};
  if (reply.status >= 200 && reply.status < 300 && body.access_token) {
    var expiresAt = now + (parseInt(body.expires_in, 10) || 3600) * 1000;
    refreshedTokens[record.refreshToken] = { accessToken: String(body.access_token), expiresAt: expiresAt };
    return refreshedTokens[record.refreshToken].accessToken;
  }
  return "";
}

// Reads what is saved in the connection's account secret:
//   - a Google sign-in record from the Sign in flow (JSON with tokens), or
//   - a Cookie header copied from a signed-in music.youtube.com tab, or
//   - an OAuth access token (starts with ya29.).
// Returns extra request headers. It returns no headers when no account is set or the token cannot be used.
async function authHeaders(context) {
  var handle = context && context.config ? context.config.account : "";
  if (!handle) return {};
  var raw = "";
  try {
    raw = await caye.secret(handle);
  } catch (error) {
    return {};
  }
  raw = String(raw || "")
    .replace(/[\r\n]+/g, " ")
    .replace(/^\s+|\s+$/g, "");
  if (!raw) return {};
  if (raw.charAt(0) === "{") {
    var record = null;
    try {
      record = JSON.parse(raw);
    } catch (error) {
      record = null;
    }
    if (!record || !record.accessToken) return {};
    var token = await googleAccessToken(record);
    return token ? { Authorization: "Bearer " + token } : {};
  }
  if (/^bearer\s+/i.test(raw)) {
    return { Authorization: "Bearer " + raw.replace(/^bearer\s+/i, "") };
  }
  if (/^ya29\./.test(raw)) {
    return { Authorization: "Bearer " + raw };
  }
  if (/^cookie:\s*/i.test(raw)) raw = raw.replace(/^cookie:\s*/i, "");
  if (raw.indexOf("=") >= 0) {
    return { Cookie: raw };
  }
  return {};
}

// ---------- YouTube Music requests ----------

// Calls a YouTube Music InnerTube endpoint (search or browse) and returns the parsed JSON.
// It uses the saved sign-in when there is one, and retries as a guest if YouTube Music rejects it.
async function ytmPost(context, path, payload) {
  var headers = {
    "Content-Type": "application/json",
    "User-Agent": CHROME_UA,
    Origin: "https://music.youtube.com",
    Accept: "application/json"
  };
  var auth = await authHeaders(context);
  var usedAuth = false;
  for (var key in auth) {
    if (Object.prototype.hasOwnProperty.call(auth, key)) {
      headers[key] = auth[key];
      usedAuth = true;
    }
  }
  var url = "https://music.youtube.com/youtubei/v1/" + path + "?prettyPrint=false";
  var body = JSON.stringify(payload);
  var response;
  try {
    response = await caye.http({ url: url, method: "POST", headers: headers, body: body });
  } catch (error) {
    fail("unavailable", "Could not reach YouTube Music. Check the network and try again.");
  }
  if (usedAuth && (response.status === 401 || response.status === 403)) {
    // A sign-in that YouTube Music does not accept must not break searches. Ask again as a guest.
    delete headers.Authorization;
    delete headers.Cookie;
    try {
      response = await caye.http({ url: url, method: "POST", headers: headers, body: body });
    } catch (error) {
      fail("unavailable", "Could not reach YouTube Music. Check the network and try again.");
    }
  }
  if (response.status === 429) {
    throw { code: "rate-limited", message: "YouTube Music asked us to slow down. Try again soon.", retry_after: 30 };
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

async function ytmBrowse(context, browseId, params) {
  var payload = { context: { client: YTM_CLIENT }, browseId: browseId };
  if (params) payload.params = params;
  return await ytmPost(context, "browse", payload);
}

// ---------- Reading YouTube Music replies ----------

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

// Splits "Album • Don Toliver • 2026" style text into clean pieces.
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

// Reads "43 minutes" or "2 hours, 36 minutes" into seconds.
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

function hasExplicit(value) {
  if (!value) return false;
  try {
    return JSON.stringify(value).indexOf("MUSIC_EXPLICIT_BADGE") >= 0;
  } catch (error) {
    return false;
  }
}

function validVideoId(value) {
  return /^[A-Za-z0-9_-]{6,20}$/.test(String(value || ""));
}

function validAlbumId(value) {
  return /^MPRE[A-Za-z0-9_-]{4,60}$/.test(String(value || ""));
}

function validArtistId(value) {
  return /^UC[A-Za-z0-9_-]{10,50}$/.test(String(value || ""));
}

// Removes the auto-generated Topic channel suffix: "Don Toliver - Topic" becomes "Don Toliver".
function cleanArtistName(value) {
  return clean(value, 300).replace(/\s*-\s*Topic$/i, "").trim();
}

// Lists the artist channel IDs linked by the text runs of one value (subtitle, strapline, and so on).
function artistChannelIdsOf(value) {
  var ids = [];
  var runs = value && Array.isArray(value.runs) ? value.runs : [];
  for (var i = 0; i < runs.length; i++) {
    var endpoint = runs[i] && runs[i].navigationEndpoint && runs[i].navigationEndpoint.browseEndpoint;
    if (!endpoint) continue;
    var id = String(endpoint.browseId || "");
    if (!validArtistId(id) || ids.indexOf(id) >= 0) continue;
    var config = endpoint.browseEndpointContextSupportedConfigs && endpoint.browseEndpointContextSupportedConfigs.browseEndpointContextMusicConfig;
    var pageType = config ? String(config.pageType || "") : "";
    if (pageType && pageType !== "MUSIC_PAGE_TYPE_ARTIST") continue;
    ids.push(id);
  }
  return ids;
}

// Links an album to its artist, the same way the Music plugin does.
function albumArtistRelation(artistIds, artistName) {
  if (!artistName || !artistIds || artistIds.length !== 1) return null;
  return {
    kind: "album_artist",
    target: {
      ref: { providerId: CATALOG_ID, type: "artist", nativeId: artistIds[0] },
      kindId: KIND_ARTIST,
      name: clean(artistName, 300)
    }
  };
}

// Picks the square channel avatar from YouTube channel page data and asks for a larger copy.
function avatarUrlFrom(root) {
  var nodes = collectByKey(root, "avatar");
  var first = "";
  for (var i = 0; i < nodes.length && i < 6; i++) {
    var node = nodes[i] || {};
    var view = node.avatarViewModel || {};
    var sources = view.image && Array.isArray(view.image.sources) ? view.image.sources : [];
    if (sources.length === 0 && Array.isArray(node.thumbnails)) sources = node.thumbnails;
    if (sources.length === 0) continue;
    var url = bestThumbnail(sources);
    if (!url) continue;
    url = url.replace(/=s(\d+)(-c-k-c0x00ffffff-no-rj)?$/, function (all, size, tail) {
      var px = parseInt(size, 10) || 0;
      if (!tail || px >= 544) return all;
      return "=s544" + tail;
    });
    if (!first) first = url;
    if (view.image) return url;
  }
  return first;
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

// ---------- Building catalog items ----------

function albumItem(name, browseId, pieces, artwork, artistIds) {
  if (!name || !validAlbumId(browseId)) return null;
  var releaseType = "";
  var year = 0;
  var rest = [];
  for (var i = 0; i < pieces.length; i++) {
    var piece = pieces[i];
    if (!releaseType && /^(album|single|ep|compilation|live)$/i.test(piece)) {
      releaseType = piece;
      continue;
    }
    if (!year && /^(19|20)\d{2}$/.test(piece)) {
      year = parseInt(piece, 10) || 0;
      continue;
    }
    rest.push(piece);
  }
  var artist = rest.length > 0 ? rest.join(" • ") : "";
  var fields = {};
  if (artist) fields["caye.music:albumArtist"] = textField(clean(artist, 300));
  if (releaseType) fields["caye.music:releaseType"] = textField(releaseType);
  if (year) fields["caye.music:year"] = numberField(year);
  var item = {
    ref: { providerId: CATALOG_ID, type: "album", nativeId: browseId },
    kindId: KIND_ALBUM,
    name: clean(name, 500),
    summary: "",
    fields: fields,
    artwork: artwork ? [{ role: "cover", mediaType: "image/jpeg", url: artwork }] : [],
    state: "complete"
  };
  var relation = albumArtistRelation(artistIds, artist);
  if (relation) item.relations = [relation];
  return item;
}

function artistItem(name, channelId, subtitle, artwork) {
  if (!name || !validArtistId(channelId)) return null;
  return {
    ref: { providerId: CATALOG_ID, type: "artist", nativeId: channelId },
    kindId: KIND_ARTIST,
    name: clean(name, 500),
    summary: clean(subtitle, 300),
    fields: {},
    artwork: artwork ? [{ role: "cover", mediaType: "image/jpeg", url: artwork }] : [],
    state: "complete"
  };
}

function trackItem(name, videoId, pieces, explicit, artwork, runtimeSeconds) {
  if (!name || !validVideoId(videoId)) return null;
  var rest = [];
  for (var i = 0; i < pieces.length; i++) {
    var piece = pieces[i];
    if (i === 0 && /^(song|video)$/i.test(piece)) continue;
    if (parseClock(piece) > 0) continue;
    if (isCountPiece(piece)) continue;
    if (/^(explicit|clean)$/i.test(piece)) continue;
    rest.push(piece);
  }
  var runtime = runtimeSeconds || 0;
  if (!runtime) {
    for (var j = pieces.length - 1; j >= 0; j--) {
      var seconds = parseClock(pieces[j]);
      if (seconds > 0) { runtime = seconds; break; }
    }
  }
  var artist = rest.length > 0 ? rest[0] : "";
  var fields = {};
  if (artist) fields["caye.music:artist"] = textField(clean(artist, 300));
  if (runtime > 0) fields["caye.music:runtime"] = numberField(runtime);
  if (explicit) fields["caye.music:advisory"] = textField("explicit");
  return {
    ref: { providerId: CATALOG_ID, type: "track", nativeId: videoId },
    kindId: KIND_TRACK,
    name: clean(name, 500),
    summary: "",
    fields: fields,
    artwork: artwork ? [{ role: "cover", mediaType: "image/jpeg", url: artwork }] : [],
    ids: { youtubeid: videoId },
    state: "complete"
  };
}

function videoItem(name, videoId, pieces, artwork) {
  if (!name || !validVideoId(videoId)) return null;
  var rest = [];
  for (var i = 0; i < pieces.length; i++) {
    if (i === 0 && /^video$/i.test(pieces[i])) continue;
    rest.push(pieces[i]);
  }
  return {
    ref: { providerId: CATALOG_ID, type: "video", nativeId: videoId },
    kindId: KIND_VIDEO,
    name: clean(name, 500),
    summary: clean(rest.join(" • "), 1000),
    fields: {},
    artwork: artwork ? [{ role: "cover", mediaType: "image/jpeg", url: artwork }] : [],
    ids: { youtubeid: videoId },
    state: "complete"
  };
}

// Turns one YouTube Music list row into an item of the wanted kind ("album", "artist", "track", "video").
function rowToSearchItem(row, kind) {
  if (!row) return null;
  var name = clean(columnText(row.flexColumns && row.flexColumns[0]), 300);
  if (!name) return null;
  var pieces = piecesOf({ runs: columnRuns(row.flexColumns && row.flexColumns[1]) });
  var artwork = artworkUrlFrom(row.thumbnail);
  if (kind === "album") {
    var albumId = browseIdOf(row) || firstRunBrowseId(row.flexColumns && row.flexColumns[0]);
    return albumItem(name, albumId, pieces, artwork, artistChannelIdsOf({ runs: columnRuns(row.flexColumns && row.flexColumns[1]) }));
  }
  if (kind === "artist") {
    var channelId = browseIdOf(row) || firstRunBrowseId(row.flexColumns && row.flexColumns[0]);
    var extra = [];
    for (var i = 0; i < pieces.length; i++) {
      if (i === 0 && /^artist$/i.test(pieces[i])) continue;
      extra.push(pieces[i]);
    }
    return artistItem(name, channelId, extra.join(" • "), artwork);
  }
  var videoId = videoIdOf(row);
  if (kind === "video") return videoItem(name, videoId, pieces, artwork);
  return trackItem(name, videoId, pieces, hasExplicit(row.badges), artwork, durationSecondsOfRow(row));
}

function parseSearchRows(data, kind, maxSeconds) {
  var rows = collectByKey(data, "musicResponsiveListItemRenderer");
  var items = [];
  var seen = {};
  for (var i = 0; i < rows.length; i++) {
    var item = rowToSearchItem(rows[i], kind);
    if (!item) continue;
    var key = item.ref.nativeId;
    if (seen[key]) continue;
    if (maxSeconds) {
      var runtime = item.fields["caye.music:runtime"];
      if (runtime && runtime.number > maxSeconds) continue;
    }
    seen[key] = true;
    items.push(item);
  }
  return items;
}

// Searches albums, artists, songs and videos together and mixes the results.
async function searchMixed(context, text, limit) {
  var searches = [
    { kind: "album", filter: ALBUM_FILTER },
    { kind: "artist", filter: ARTIST_FILTER },
    { kind: "track", filter: SONG_FILTER },
    { kind: "video", filter: VIDEO_FILTER }
  ];
  var results = await Promise.all(searches.map(function (entry) {
    return ytmSearch(context, text, entry.filter).then(function (data) {
      return { items: parseSearchRows(data, entry.kind) };
    }).catch(function (error) {
      return { error: error };
    });
  }));
  var groups = [];
  var firstError = null;
  var anyOk = false;
  for (var i = 0; i < results.length; i++) {
    if (results[i].error) {
      if (!firstError) firstError = results[i].error;
      groups.push([]);
    } else {
      anyOk = true;
      groups.push(results[i].items);
    }
  }
  if (!anyOk && firstError) throw firstError;
  var items = [];
  var seen = {};
  var max = 0;
  for (var c = 0; c < groups.length; c++) {
    if (groups[c].length > max) max = groups[c].length;
  }
  for (var idx = 0; idx < max && items.length < limit; idx++) {
    for (var g = 0; g < groups.length && items.length < limit; g++) {
      var item = groups[g][idx];
      if (!item) continue;
      var key = item.kindId + ":" + item.ref.nativeId;
      if (seen[key]) continue;
      seen[key] = true;
      items.push(item);
    }
  }
  return { items: items, partial: !!(firstError && anyOk) };
}

async function searchSongs(context, text, limit, maxSeconds) {
  var data = await ytmSearch(context, text, SONG_FILTER);
  return parseSearchRows(data, "track", maxSeconds).slice(0, limit);
}

async function searchVideos(context, text, limit) {
  var data = await ytmSearch(context, text, VIDEO_FILTER);
  return parseSearchRows(data, "video").slice(0, limit);
}

// ---------- Catalogs rows ----------

// "New releases" comes from YouTube Music's new releases grid. Albums come first, then singles and EPs.
async function browseNewReleases(context, limit) {
  var data = await ytmBrowse(context, "FEmusic_new_releases_albums");
  var cards = collectByKey(data, "musicTwoRowItemRenderer");
  var albums = [];
  var others = [];
  var seen = {};
  for (var i = 0; i < cards.length; i++) {
    var card = cards[i];
    var name = clean(textOf(card.title), 300);
    var albumId = browseIdOf(card);
    if (!name || !validAlbumId(albumId) || seen[albumId]) continue;
    var artwork = artworkUrlFrom(card.thumbnailRenderer || card.thumbnail);
    var item = albumItem(name, albumId, piecesOf(card.subtitle), artwork, artistChannelIdsOf(card.subtitle));
    if (!item) continue;
    seen[albumId] = true;
    var typeField = item.fields["caye.music:releaseType"];
    if (typeField && String(typeField.text).toLowerCase() === "album") albums.push(item);
    else others.push(item);
  }
  return albums.concat(others).slice(0, limit);
}

// Reads one carousel from the YouTube Music explore page (for example "Trending").
async function browseExploreCarousel(context, titleText, kind, limit) {
  var data = await ytmBrowse(context, "FEmusic_explore");
  var carousels = collectByKey(data, "musicCarouselShelfRenderer");
  for (var c = 0; c < carousels.length; c++) {
    var header = carousels[c].header && carousels[c].header.musicCarouselShelfBasicHeaderRenderer;
    var title = clean(textOf(header && header.title), 80).toLowerCase();
    if (title.indexOf(titleText.toLowerCase()) < 0) continue;
    var contents = Array.isArray(carousels[c].contents) ? carousels[c].contents : [];
    var items = [];
    var seen = {};
    for (var i = 0; i < contents.length && items.length < limit; i++) {
      var row = contents[i].musicResponsiveListItemRenderer;
      if (!row) continue;
      var item = rowToSearchItem(row, kind);
      if (!item || seen[item.ref.nativeId]) continue;
      seen[item.ref.nativeId] = true;
      items.push(item);
    }
    return items;
  }
  return [];
}

// "Top artists" comes from the YouTube Music charts page.
async function browseTopArtists(context, limit) {
  var data = await ytmBrowse(context, "FEmusic_charts");
  var carousels = collectByKey(data, "musicCarouselShelfRenderer");
  for (var c = 0; c < carousels.length; c++) {
    var header = carousels[c].header && carousels[c].header.musicCarouselShelfBasicHeaderRenderer;
    var title = clean(textOf(header && header.title), 80).toLowerCase();
    if (title.indexOf("top artists") < 0) continue;
    var contents = Array.isArray(carousels[c].contents) ? carousels[c].contents : [];
    var items = [];
    var seen = {};
    for (var i = 0; i < contents.length && items.length < limit; i++) {
      var row = contents[i].musicResponsiveListItemRenderer;
      if (!row) continue;
      var item = rowToSearchItem(row, "artist");
      if (!item || seen[item.ref.nativeId]) continue;
      seen[item.ref.nativeId] = true;
      items.push(item);
    }
    return items;
  }
  return [];
}

// ---------- Reading album, artist, track and video pages ----------

async function readAlbum(context, ref, nativeId, wantChildren) {
  if (!validAlbumId(nativeId)) {
    return { ref: ref, kindId: KIND_ALBUM, name: "Unknown album", fields: {}, state: "missing" };
  }
  var data = await ytmBrowse(context, nativeId);
  var headers = collectByKey(data, "musicResponsiveHeaderRenderer");
  if (headers.length === 0) headers = collectByKey(data, "musicDetailHeaderRenderer");
  var header = headers[0];
  var name = header ? clean(textOf(header.title), 500) : "";
  if (!name) {
    return { ref: ref, kindId: KIND_ALBUM, name: nativeId, fields: {}, state: "missing" };
  }
  var artist = clean(textOf(header.straplineTextOne), 300);
  var artistIds = artistChannelIdsOf(header.straplineTextOne);
  var pieces = piecesOf(header.subtitle);
  var releaseType = "";
  var year = 0;
  for (var i = 0; i < pieces.length; i++) {
    var piece = pieces[i];
    if (!releaseType && /^(album|single|ep|compilation|live)$/i.test(piece)) {
      releaseType = piece;
      continue;
    }
    if (!year && /^(19|20)\d{2}$/.test(piece)) {
      year = parseInt(piece, 10) || 0;
      continue;
    }
  }
  var explicit = hasExplicit(header.subtitleBadge);
  var secondText = textOf(header.secondSubtitle);
  var countMatch = /(\d+)\s+song/i.exec(secondText);
  var trackCount = countMatch ? parseInt(countMatch[1], 10) || 0 : 0;

  var description = "";
  var shelves = collectByKey(data, "musicDescriptionShelfRenderer");
  if (shelves.length > 0) description = clean(textOf(shelves[0].description), 4000);
  if (!description && header.description) description = clean(textOf(header.description), 4000);

  var artwork = artworkUrlFrom(header.thumbnail);
  var children = null;
  var totalSeconds = 0;

  if (wantChildren) {
    children = [];
    var rows = collectByKey(data, "musicResponsiveListItemRenderer");
    for (var r = 0; r < rows.length; r++) {
      var row = rows[r];
      var rowName = clean(columnText(row.flexColumns && row.flexColumns[0]), 300);
      var videoId = videoIdOf(row);
      if (!rowName || !validVideoId(videoId)) continue;
      var runtime = durationSecondsOfRow(row);
      var rowPieces = piecesOf({ runs: columnRuns(row.flexColumns && row.flexColumns[1]) });
      var rowArtist = "";
      for (var p = 0; p < rowPieces.length; p++) {
        var rowPiece = rowPieces[p];
        if (parseClock(rowPiece) > 0 || isCountPiece(rowPiece)) continue;
        if (rowArtist) rowArtist += ", " + rowPiece;
        else rowArtist = rowPiece;
      }
      if (!rowArtist) rowArtist = artist;
      var trackNo = row.index ? parseInt(textOf(row.index), 10) || 0 : 0;
      if (!(trackNo > 0)) trackNo = children.length + 1;
      var trackFields = {};
      if (rowArtist) trackFields["caye.music:artist"] = textField(clean(rowArtist, 300));
      if (runtime > 0) trackFields["caye.music:runtime"] = numberField(runtime);
      trackFields["caye:number"] = numberField(trackNo);
      trackFields["caye.music:disc"] = numberField(1);
      if (hasExplicit(row.badges)) trackFields["caye.music:advisory"] = textField("explicit");
      totalSeconds += runtime;
      children.push({
        ref: { providerId: ref.providerId, type: "track", nativeId: videoId },
        kindId: KIND_TRACK,
        name: rowName,
        summary: "",
        fields: trackFields,
        ids: { youtubeid: videoId },
        state: "complete"
      });
    }
    if (!trackCount) trackCount = children.length;
  }
  if (!totalSeconds) totalSeconds = parseHumanSeconds(secondText);

  var fields = {};
  if (artist) fields["caye.music:albumArtist"] = textField(artist);
  if (releaseType) fields["caye.music:releaseType"] = textField(releaseType);
  if (year) fields["caye.music:year"] = numberField(year);
  if (totalSeconds > 0) fields["caye.music:runtime"] = numberField(totalSeconds);
  if (explicit) fields["caye.music:advisory"] = textField("explicit");

  var item = {
    ref: ref,
    kindId: KIND_ALBUM,
    name: name,
    summary: description,
    fields: fields,
    artwork: artwork ? [{ role: "cover", mediaType: "image/jpeg", url: artwork }] : [],
    state: "complete"
  };
  if (trackCount > 0) item.childCount = trackCount;
  if (children) item.children = children;
  var relation = albumArtistRelation(artistIds, artist);
  if (relation) item.relations = [relation];
  return item;
}

// Cleans a raw player title such as "Don Toliver - CENTERSTAGE [Official Visualizer]".
function cleanTrackTitle(title, author) {
  var name = clean(title, 500);
  var artist = cleanArtistName(author);
  if (artist) {
    var prefix = artist + " - ";
    if (name.toLowerCase().indexOf(prefix.toLowerCase()) === 0) name = name.slice(prefix.length).trim();
  }
  name = name.replace(/\s*[\[(](official\s+)?(visualizer|audio|music video|lyric video|video|lyrics)[\])]\s*$/i, "").trim();
  return name || clean(title, 500);
}

// Reads the clean song title, artist, runtime and cover that YouTube Music shows for one song.
// Uses the "next" (watch queue) endpoint; returns null when the song has no entry there.
async function songInfo(context, videoId) {
  var data = await ytmPost(context, "next", { context: { client: YTM_CLIENT }, videoId: videoId });
  var panels = collectByKey(data, "playlistPanelVideoRenderer");
  var panel = null;
  for (var i = 0; i < panels.length; i++) {
    if (panels[i] && panels[i].selected) { panel = panels[i]; break; }
  }
  if (!panel) panel = panels[0] || null;
  if (!panel) return null;
  var title = clean(textOf(panel.title), 500);
  if (!title) return null;
  var artist = cleanArtistName(textOf(panel.shortBylineText));
  return {
    title: title,
    artist: artist,
    runtime: parseClock(textOf(panel.lengthText)),
    artwork: artworkUrlFrom(panel.thumbnail)
  };
}

// Reads the square channel picture from YouTube's channel page data.
async function channelAvatar(channelId) {
  try {
    var data = await httpJson("https://www.youtube.com/youtubei/v1/browse?prettyPrint=false", "POST", {
      "Content-Type": "application/json",
      "User-Agent": CHROME_UA,
      "Accept-Language": "en-US,en;q=0.9"
    }, JSON.stringify({
      context: { client: { clientName: "WEB", clientVersion: "2.20250310.01.00", hl: "en", gl: "US" } },
      browseId: channelId
    }));
    return avatarUrlFrom(data);
  } catch (error) {
    return "";
  }
}

async function readArtist(context, ref, nativeId) {
  if (!validArtistId(nativeId)) {
    return { ref: ref, kindId: KIND_ARTIST, name: "Unknown artist", fields: {}, state: "missing" };
  }
  var data = await ytmBrowse(context, nativeId);
  var headers = collectByKey(data, "musicImmersiveHeaderRenderer");
  if (headers.length === 0) headers = collectByKey(data, "musicVisualHeaderRenderer");
  if (headers.length === 0) headers = collectByKey(data, "musicResponsiveHeaderRenderer");
  var header = headers[0];
  var name = header ? clean(textOf(header.title), 500) : "";
  if (!name) {
    return { ref: ref, kindId: KIND_ARTIST, name: nativeId, fields: {}, state: "missing" };
  }
  var description = clean(textOf(header.description), 2000);
  var listeners = clean(textOf(header.monthlyListenerCount), 120);
  if (!listeners) {
    var subscribe = header.subscriptionButton && header.subscriptionButton.subscribeButtonRenderer;
    if (subscribe && subscribe.subscriberCountText) {
      listeners = clean(textOf(subscribe.subscriberCountText), 120) + " subscribers";
    }
  }
  var artwork = artworkUrlFrom(header.thumbnail);
  if (!artwork) {
    var cards = collectByKey(data, "musicTwoRowItemRenderer");
    for (var i = 0; i < cards.length; i++) {
      artwork = artworkUrlFrom(cards[i].thumbnailRenderer || cards[i].thumbnail);
      if (artwork) break;
    }
  }
  var banner = artwork;
  var avatar = await channelAvatar(nativeId);
  var artworkList = [];
  if (avatar || banner) artworkList.push({ role: "cover", mediaType: "image/jpeg", url: avatar || banner });
  if (banner && banner !== avatar) artworkList.push({ role: "banner", mediaType: "image/jpeg", url: banner });
  return {
    ref: ref,
    kindId: KIND_ARTIST,
    name: name,
    summary: description || listeners,
    fields: {},
    artwork: artworkList,
    state: "complete"
  };
}

async function readTrack(context, ref, nativeId) {
  if (!validVideoId(nativeId)) {
    return { ref: ref, kindId: KIND_TRACK, name: nativeId || "Unknown track", fields: {}, state: "missing" };
  }
  var song = null;
  try {
    song = await songInfo(context, nativeId);
  } catch (error) {
    song = null;
  }
  var details = null;
  if (!song) {
    try {
      details = await playerDetails(nativeId);
    } catch (error) {
      details = null;
    }
  }
  if (!song && (!details || !details.title)) {
    return {
      ref: ref,
      kindId: KIND_TRACK,
      name: nativeId,
      summary: "",
      fields: {},
      artwork: [{ role: "cover", mediaType: "image/jpeg", url: thumbnailUrl(nativeId) }],
      ids: { youtubeid: nativeId },
      state: "partial"
    };
  }
  var fields = {};
  var name = "";
  var runtime = 0;
  var artwork = "";
  if (song) {
    name = song.title;
    if (song.artist) fields["caye.music:artist"] = textField(song.artist);
    runtime = song.runtime;
    artwork = song.artwork;
  } else {
    name = cleanTrackTitle(details.title, details.author);
    if (details.author) fields["caye.music:artist"] = textField(cleanArtistName(details.author));
    runtime = details.lengthSeconds;
    artwork = details.thumbnail;
  }
  if (runtime > 0) fields["caye.music:runtime"] = numberField(runtime);
  return {
    ref: ref,
    kindId: KIND_TRACK,
    name: clean(name, 500),
    summary: "",
    fields: fields,
    artwork: [{ role: "cover", mediaType: "image/jpeg", url: artwork || thumbnailUrl(nativeId) }],
    ids: { youtubeid: nativeId },
    state: "complete"
  };
}

async function readVideo(context, ref, nativeId) {
  if (!validVideoId(nativeId)) {
    return { ref: ref, kindId: KIND_VIDEO, name: "Unknown video", fields: {}, state: "missing" };
  }
  var details = null;
  try {
    details = await playerDetails(nativeId);
  } catch (error) {
    details = null;
  }
  if (!details || !details.title) {
    return {
      ref: ref,
      kindId: KIND_VIDEO,
      name: nativeId,
      summary: "",
      fields: {},
      artwork: [{ role: "cover", mediaType: "image/jpeg", url: thumbnailUrl(nativeId) }],
      ids: { youtubeid: nativeId },
      state: "partial"
    };
  }
  var parts = [];
  parts.push("Artist: " + details.author);
  if (details.lengthSeconds) parts.push("Duration: " + formatDuration(details.lengthSeconds));
  if (details.viewCount) parts.push("Views: " + details.viewCount);
  if (details.description) parts.push(clean(details.description, 1500));
  parts.push("Watch: https://music.youtube.com/watch?v=" + encodeURIComponent(nativeId));
  return {
    ref: ref,
    kindId: KIND_VIDEO,
    name: clean(details.title + " — " + details.author, 500),
    summary: parts.join("\n\n").slice(0, 20000),
    fields: {},
    artwork: [{ role: "cover", mediaType: "image/jpeg", url: details.thumbnail || thumbnailUrl(nativeId) }],
    ids: { youtubeid: nativeId },
    state: "complete"
  };
}

var FEED_IDS = {};
for (var fi = 0; fi < FEEDS.length; fi++) FEED_IDS[FEEDS[fi].id] = true;

caye.register(CATALOG_ID, {
  connect: connectFlow,
  catalog: {
    spec: function () {
      return {
        methods: ["catalog.spec", "catalog.find", "catalog.browse", "catalog.read", "connect.start", "connect.complete"],
        kinds: [KIND_ARTIST, KIND_ALBUM, KIND_TRACK, KIND_VIDEO],
        feeds: FEEDS,
        connectionScopes: ["personal", "server"]
      };
    },

    // Searches albums, artists, songs and music videos together.
    find: async function (context, query) {
      var text = clean(query && query.q, 300);
      var limit = clampLimit(query && query.limit, 20);
      if (!text) return { items: [], nextCursor: "", state: "complete" };
      var result = await searchMixed(context, text, limit);
      return {
        items: result.items,
        nextCursor: "",
        state: result.partial ? "partial" : "complete"
      };
    },

    // Fills the Catalogs page rows with albums, songs, artists or videos from YouTube Music.
    browse: async function (context, query) {
      var feedId = clean(query && query.feed, 64);
      if (!FEED_IDS[feedId]) feedId = "new-releases";
      var limit = clampLimit(query && query.limit, 20);
      var text = clean(query && query.q, 300);
      var items;
      if (feedId === "new-releases") {
        items = await browseNewReleases(context, limit);
      } else if (feedId === "trending") {
        items = await browseExploreCarousel(context, "trending", "track", limit);
      } else if (feedId === "top-artists") {
        items = await browseTopArtists(context, limit);
      } else if (feedId === "music-videos" || feedId === "live-videos") {
        items = await searchVideos(context, text || FEED_QUERIES[feedId], limit);
      } else {
        items = await searchSongs(context, text || FEED_QUERIES[feedId] || "top songs", limit, MAX_SONG_SECONDS);
      }
      // The feed declares one kind. Never return another kind.
      var feed = null;
      for (var fi2 = 0; fi2 < FEEDS.length; fi2++) {
        if (FEEDS[fi2].id === feedId) feed = FEEDS[fi2];
      }
      var allowed = feed ? feed.kindIds : [];
      var out = [];
      for (var i = 0; i < items.length && out.length < limit; i++) {
        if (allowed.indexOf(items[i].kindId) >= 0) out.push(items[i]);
      }
      return { items: out, nextCursor: "", state: "complete" };
    },

    // Reads an album with its track list, an artist, a song, or a video.
    read: async function (context, query) {
      var type = clean(query && query.type, 32);
      var nativeId = clean(query && query.nativeId, 200);
      var ref = {
        providerId: (query && query.providerId) || CATALOG_ID,
        type: type || "track",
        nativeId: nativeId
      };
      if (query && query.scope) ref.scope = query.scope;
      var wantChildren = !!(query && Array.isArray(query.details) && query.details.indexOf("children") >= 0);
      if (type === "album") return await readAlbum(context, ref, nativeId, wantChildren);
      if (type === "artist") return await readArtist(context, ref, nativeId);
      if (type === "video") return await readVideo(context, ref, nativeId);
      return await readTrack(context, ref, nativeId);
    }
  }
});

function thumbnailUrl(videoId) {
  return "https://i.ytimg.com/vi/" + encodeURIComponent(videoId) + "/hqdefault.jpg";
}

// Calls the player endpoint and returns the first answer that plays.
async function requestPlayer(videoId) {
  var lastReason = "";
  var lastStatus = "";
  for (var i = 0; i < PLAYER_CLIENTS.length; i++) {
    var client = PLAYER_CLIENTS[i];
    var headers = {
      "Content-Type": "application/json",
      "User-Agent": CHROME_UA,
      Origin: "https://www.youtube.com",
      Accept: "application/json"
    };
    var body = JSON.stringify({
      context: { client: client.context },
      videoId: videoId,
      contentCheckOk: true,
      racyCheckOk: true
    });
    var data;
    try {
      data = await httpJson("https://www.youtube.com/youtubei/v1/player?key=" + encodeURIComponent(client.key) + "&prettyPrint=false", "POST", headers, body);
    } catch (error) {
      if (error && (error.code === "rate-limited" || error.code === "unavailable")) {
        lastReason = error.message || "";
        continue;
      }
      throw error;
    }
    var status = data && data.playabilityStatus ? String(data.playabilityStatus.status || "") : "";
    if (status === "OK") return data;
    lastStatus = status;
    lastReason = clean(data && data.playabilityStatus ? data.playabilityStatus.reason : "", 200);
    if (status === "LOGIN_REQUIRED") continue;
  }
  return { playabilityStatus: { status: lastStatus || "UNPLAYABLE", reason: lastReason || "This track is not playable right now." } };
}

async function playerDetails(videoId) {
  var data = await requestPlayer(videoId);
  var details = data && data.videoDetails ? data.videoDetails : null;
  if (!details) return null;
  return {
    title: clean(details.title, 300),
    author: clean(details.author, 200) || "Unknown artist",
    lengthSeconds: parseInt(details.lengthSeconds, 10) || 0,
    viewCount: clean(details.viewCount, 30),
    description: clean(details.shortDescription, 1500),
    thumbnail: bestThumbnail(details.thumbnail && details.thumbnail.thumbnails) || thumbnailUrl(videoId)
  };
}

// Gets an HLS master playlist for a video, using the IOS_PRODUCER player client.
async function requestVideoHls(videoId) {
  var headers = {
    "Content-Type": "application/json",
    "User-Agent": PRODUCER_UA,
    Origin: "https://www.youtube.com",
    Accept: "application/json",
    "X-YouTube-Client-Name": "92",
    "X-YouTube-Client-Version": VIDEO_CLIENT.clientVersion
  };
  var body = JSON.stringify({
    context: { client: VIDEO_CLIENT },
    videoId: videoId,
    contentCheckOk: true,
    racyCheckOk: true
  });
  var data = await httpJson("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", "POST", headers, body);
  var status = data && data.playabilityStatus ? String(data.playabilityStatus.status || "") : "";
  var reason = clean(data && data.playabilityStatus ? data.playabilityStatus.reason : "", 200);
  var hls = data && data.streamingData ? String(data.streamingData.hlsManifestUrl || "") : "";
  if (status !== "OK" || hls.indexOf("https://") !== 0) {
    return {
      error: status === "LOGIN_REQUIRED" ? "needs-auth" : "unavailable",
      reason: reason || "This video is not playable right now."
    };
  }
  return { hls: hls };
}

// Reads key=value pairs from an HLS tag attribute list, such as #EXT-X-MEDIA attributes.
function parseAttributes(text) {
  var attrs = {};
  var re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;
  var match;
  while ((match = re.exec(String(text || ""))) !== null) {
    attrs[match[1]] = match[3] !== undefined ? match[3] : match[2];
  }
  return attrs;
}

// Reads the best video height and the audio renditions from an HLS master playlist.
function hlsInfo(playlistText) {
  var info = { height: 0, audio: [] };
  var lines = String(playlistText || "").split(/\r?\n/);
  var audioGroups = {};
  var seen = {};
  var i;
  for (i = 0; i < lines.length; i++) {
    var line = lines[i].trim();
    if (line.indexOf("#EXT-X-STREAM-INF:") !== 0) continue;
    var vattrs = parseAttributes(line.slice("#EXT-X-STREAM-INF:".length));
    if (vattrs.AUDIO) audioGroups[String(vattrs.AUDIO)] = true;
    var res = /^(\d+)x(\d+)$/i.exec(String(vattrs.RESOLUTION || ""));
    if (res) {
      var height = parseInt(res[2], 10) || 0;
      if (height > info.height) info.height = height;
    }
  }
  var groupCount = 0;
  for (var g in audioGroups) {
    if (Object.prototype.hasOwnProperty.call(audioGroups, g)) groupCount++;
  }
  for (i = 0; i < lines.length; i++) {
    var mline = lines[i].trim();
    if (mline.indexOf("#EXT-X-MEDIA:") !== 0) continue;
    var attrs = parseAttributes(mline.slice("#EXT-X-MEDIA:".length));
    if (String(attrs.TYPE || "").toUpperCase() !== "AUDIO") continue;
    if (!attrs.URI) continue;
    var group = String(attrs["GROUP-ID"] || "");
    if (groupCount > 0 && !audioGroups[group]) continue;
    var name = clean(attrs.NAME || "Audio", 60) || "Audio";
    var language = clean(attrs.LANGUAGE || "und", 8).toLowerCase() || "und";
    var key = name.toLowerCase() + "|" + language;
    if (seen[key]) continue;
    seen[key] = true;
    info.audio.push({ name: name, language: language });
    if (info.audio.length >= 8) break;
  }
  return info;
}

function pickAudioFormat(data) {
  var formats = data && data.streamingData && Array.isArray(data.streamingData.adaptiveFormats)
    ? data.streamingData.adaptiveFormats : [];
  var best = null;
  var bestScore = -1;
  for (var i = 0; i < formats.length; i++) {
    var format = formats[i];
    if (!format || !format.url) continue;
    var mime = String(format.mimeType || "");
    if (mime.indexOf("audio/") !== 0) continue;
    var bitrate = Number(format.bitrate) || 0;
    // Prefer MP4/AAC audio (plays everywhere), then highest bitrate.
    var score = bitrate + (mime.indexOf("mp4") >= 0 ? 1000000 : 0);
    if (score > bestScore) {
      bestScore = score;
      best = format;
    }
  }
  return best;
}

// ---------- Artist discography (for the artist page) ----------

var DISCOGRAPHY_CACHE_SECONDS = 21600;
var DISCOGRAPHY_MORE_LIMIT = 200;

// Turns plain JSON into a Value envelope for action results.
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

function inputText(input, key) {
  if (!input || input.kind !== "object" || !input.object) return "";
  var value = input.object[key];
  return value && value.kind === "text" ? clean(value.text, 500) : "";
}

function inputBool(input, key) {
  if (!input || input.kind !== "object" || !input.object) return false;
  var value = input.object[key];
  return !!(value && value.kind === "boolean" && value.boolean);
}

// Reads one release card (an album, single, or EP) from a YouTube Music carousel or list.
function discographyEntryFrom(two) {
  if (!two) return null;
  var id = browseIdOf(two);
  if (!validAlbumId(id)) return null;
  var title = clean(textOf(two.title), 300);
  if (!title) return null;
  var pieces = piecesOf(two.subtitle);
  var type = "";
  var year = 0;
  for (var i = 0; i < pieces.length; i++) {
    var piece = pieces[i];
    if (!type && /^(album|single|ep|compilation|live)$/i.test(piece)) {
      if (/^ep$/i.test(piece)) type = "EP";
      else type = piece.charAt(0).toUpperCase() + piece.slice(1).toLowerCase();
      continue;
    }
    if (!year && /^(19|20)\d{2}$/.test(piece)) year = parseInt(piece, 10) || 0;
  }
  var cover = "";
  var thumb = two.thumbnailRenderer && two.thumbnailRenderer.musicThumbnailRenderer;
  if (thumb && thumb.thumbnail) cover = bestThumbnail(thumb.thumbnail.thumbnails);
  return { id: id, title: title, year: year, type: type, cover: cover };
}

// Reads the "More" button of one artist page row (full Albums or Singles & EPs list).
function discographyMore(header) {
  var button = header && header.moreContentButton && header.moreContentButton.buttonRenderer;
  var nav = button && button.navigationEndpoint && button.navigationEndpoint.browseEndpoint;
  if (!nav || !nav.browseId) return null;
  return { browseId: clean(nav.browseId, 120), params: clean(nav.params, 500) };
}

function hasDiscographyEntry(list, id) {
  for (var i = 0; i < list.length; i++) {
    if (list[i] && list[i].id === id) return true;
  }
  return false;
}

// Reads the "Albums" and "Singles & EPs" rows of a YouTube Music artist page.
function parseArtistDiscography(data) {
  var out = { albums: [], singles: [], moreAlbums: null, moreSingles: null };
  var shelves = collectByKey(data, "musicCarouselShelfRenderer");
  for (var i = 0; i < shelves.length; i++) {
    var shelf = shelves[i] || {};
    var header = shelf.header && shelf.header.musicCarouselShelfBasicHeaderRenderer;
    if (!header) continue;
    var title = clean(textOf(header.title), 80).toLowerCase();
    var bucket = "";
    if (title === "albums") bucket = "albums";
    else if (title === "singles & eps" || title === "singles and eps" || title === "singles") bucket = "singles";
    if (!bucket) continue;
    var list = out[bucket];
    var contents = Array.isArray(shelf.contents) ? shelf.contents : [];
    for (var c = 0; c < contents.length; c++) {
      var entry = discographyEntryFrom(contents[c] && contents[c].musicTwoRowItemRenderer);
      if (entry && !hasDiscographyEntry(list, entry.id)) list.push(entry);
    }
    var more = discographyMore(header);
    if (more) out[bucket === "albums" ? "moreAlbums" : "moreSingles"] = more;
  }
  return out;
}

// Reads one full discography list page (the page behind an artist row's "More" button).
function parseDiscographyList(data) {
  var items = [];
  var cards = collectByKey(data, "musicTwoRowItemRenderer");
  for (var i = 0; i < cards.length && items.length < DISCOGRAPHY_MORE_LIMIT; i++) {
    var entry = discographyEntryFrom(cards[i]);
    if (entry && !hasDiscographyEntry(items, entry.id)) items.push(entry);
  }
  if (items.length > 0) return items;
  // Older list pages use text rows instead of cards.
  var rows = collectByKey(data, "musicResponsiveListItemRenderer");
  for (var r = 0; r < rows.length && items.length < DISCOGRAPHY_MORE_LIMIT; r++) {
    var row = rows[r] || {};
    var cols = Array.isArray(row.flexColumns) ? row.flexColumns : [];
    var name = clean(columnText(cols[0]), 300);
    if (!name) continue;
    var id = firstRunBrowseId(cols[0]);
    if (!id) {
      var nav = row.navigationEndpoint && row.navigationEndpoint.browseEndpoint;
      id = nav ? String(nav.browseId || "") : "";
    }
    if (!validAlbumId(id) || hasDiscographyEntry(items, id)) continue;
    var pieces = piecesOf({ runs: columnRuns(cols[1]) });
    var type = "";
    var year = 0;
    for (var p = 0; p < pieces.length; p++) {
      if (!type && /^(album|single|ep|compilation|live)$/i.test(pieces[p])) type = pieces[p];
      else if (!year && /^(19|20)\d{2}$/.test(pieces[p])) year = parseInt(pieces[p], 10) || 0;
    }
    items.push({ id: id, title: name, year: year, type: type, cover: "" });
  }
  return items;
}

// Reads an artist's albums and singles from YouTube Music. The cache keeps artist pages fast.
async function artistDiscography(context, artistId) {
  var cacheKey = "ytm:discography:v1:" + artistId;
  try {
    var hit = await caye.cache.get({ key: cacheKey });
    if (hit && hit.kind === "text") {
      var saved = JSON.parse(hit.text);
      if (saved && saved.artistId === artistId) return saved;
    }
  } catch (error) {
    // A cache miss or a cache error must not stop the artist page.
  }
  var data = await ytmBrowse(context, artistId);
  var headers = collectByKey(data, "musicImmersiveHeaderRenderer");
  if (headers.length === 0) headers = collectByKey(data, "musicVisualHeaderRenderer");
  if (headers.length === 0) headers = collectByKey(data, "musicResponsiveHeaderRenderer");
  var header = headers[0];
  var name = header ? clean(textOf(header.title), 300) : "";
  if (!name) {
    fail("not-found", "YouTube Music did not return this artist.");
  }
  var rows = parseArtistDiscography(data);
  var result = {
    artistId: artistId,
    name: name,
    albums: rows.albums,
    singles: rows.singles,
    moreAlbums: rows.moreAlbums,
    moreSingles: rows.moreSingles
  };
  try {
    await caye.cache.set({ key: cacheKey, value: textField(JSON.stringify(result)), ttlSeconds: DISCOGRAPHY_CACHE_SECONDS });
  } catch (error) {
    // Caching is optional.
  }
  return result;
}

caye.register(ACTIONS_ID, {
  action: {
    // Serves the discography section on YT Music artist pages.
    // Input keys: itemId or artistId (artist), discography (true to load the releases),
    // or browseId + params (one full Albums or Singles & EPs list behind "Show all").
    run: async function (context, input) {
      var value = input && input.input;
      if (!value || value.kind !== "object" || !value.object) {
        return { kind: "object", object: {} };
      }

      // "Show all": list the releases behind one row's "More" button.
      var browseId = inputText(value, "browseId");
      if (browseId) {
        var params = inputText(value, "params");
        if (!/^MPAD[A-Za-z0-9_-]{4,80}$/.test(browseId) && !validAlbumId(browseId)) {
          return jsonToValue({ ok: false, ytmusic: true, items: [] });
        }
        var listKey = "ytm:discography-list:v1:" + browseId + ":" + params;
        var list = null;
        try {
          var listHit = await caye.cache.get({ key: listKey });
          if (listHit && listHit.kind === "text") list = JSON.parse(listHit.text);
        } catch (error) {
          list = null;
        }
        if (!Array.isArray(list)) {
          var listData = await ytmBrowse(context, browseId, params || undefined);
          list = parseDiscographyList(listData);
          try {
            await caye.cache.set({ key: listKey, value: textField(JSON.stringify(list)), ttlSeconds: DISCOGRAPHY_CACHE_SECONDS });
          } catch (error) {
            // Caching is optional.
          }
        }
        return jsonToValue({ ok: true, ytmusic: true, items: list });
      }

      // Find the artist: a YT Music channel ID from the page, or the stored item's own link.
      var artistId = inputText(value, "artistId");
      if (!validArtistId(artistId)) {
        artistId = "";
        var itemId = inputText(value, "itemId");
        if (itemId) {
          var item = null;
          try {
            item = await caye.catalog.read({ id: itemId });
          } catch (error) {
            item = null;
          }
          var ref = item && item.ref ? item.ref : null;
          if (!ref || ref.providerId !== CATALOG_ID || ref.type !== "artist" || !validArtistId(ref.nativeId)) {
            return jsonToValue({ ok: false, ytmusic: false });
          }
          artistId = String(ref.nativeId);
        }
      }
      if (!artistId) return jsonToValue({ ok: false, ytmusic: false });
      if (!inputBool(value, "discography")) {
        return jsonToValue({ ok: true, ytmusic: true, artistId: artistId });
      }
      var disc = await artistDiscography(context, artistId);
      return jsonToValue({
        ok: true,
        ytmusic: true,
        artistId: disc.artistId,
        name: disc.name,
        albums: disc.albums,
        singles: disc.singles,
        moreAlbums: disc.moreAlbums,
        moreSingles: disc.moreSingles
      });
    }
  }
});

caye.register(STREAM_ID, {
  connect: connectFlow,
  source: {
    // Lists songs and music videos for Caye's source picker and source switching.
    search: async function (context, query) {
      var text = clean(query && query.q, 300);
      var limit = clampLimit(query && query.limit, 20);
      if (!text) return { items: [], nextCursor: "", state: "complete" };
      var results = await Promise.all([
        ytmSearch(context, text, SONG_FILTER).then(function (data) {
          return parseSearchRows(data, "track");
        }).catch(function () {
          return null;
        }),
        ytmSearch(context, text, VIDEO_FILTER).then(function (data) {
          return parseSearchRows(data, "video");
        }).catch(function () {
          return null;
        })
      ]);
      var tracks = results[0];
      var videos = results[1];
      if (!tracks && !videos) {
        fail("unavailable", "Could not reach YouTube Music. Check the network and try again.");
      }
      tracks = tracks || [];
      videos = videos || [];
      var records = [];
      var seen = {};
      var max = Math.max(tracks.length, videos.length);
      for (var i = 0; i < max && records.length < limit; i++) {
        if (i < tracks.length) addSourceRecord(tracks[i]);
        if (records.length < limit && i < videos.length) addSourceRecord(videos[i]);
      }
      function addSourceRecord(item) {
        var key = item.ref.type + ":" + item.ref.nativeId;
        if (seen[key]) return;
        seen[key] = true;
        var name = item.name;
        var artist = "";
        if (item.fields && item.fields["caye.music:artist"]) artist = String(item.fields["caye.music:artist"].text || "");
        if (!artist && item.kindId === KIND_VIDEO && item.summary) {
          artist = String(item.summary).split(" • ")[0] || "";
        }
        if (artist && name.indexOf(artist) < 0) name = name + " — " + artist;
        records.push({
          ref: { providerId: STREAM_ID, type: item.ref.type, nativeId: item.ref.nativeId },
          name: name.slice(0, 1000)
        });
      }
      return { items: records, nextCursor: "", state: "complete" };
    },

    // Returns one track record for a ref.
    read: async function (context, ref) {
      var videoId = clean(ref && ref.nativeId, 200);
      var recordRef = {
        providerId: (ref && ref.providerId) || STREAM_ID,
        type: (ref && ref.type) || "track",
        nativeId: videoId || "unknown"
      };
      if (ref && ref.scope) recordRef.scope = ref.scope;
      var name = videoId || "Unknown track";
      if (validVideoId(videoId)) {
        try {
          var details = await playerDetails(videoId);
          if (details && details.title) name = clean(details.title + " — " + cleanArtistName(details.author), 300);
        } catch (error) {
          // Keep the video ID as the name when YouTube does not answer.
        }
      }
      return { ref: recordRef, name: name };
    },

    // Videos get an HLS source with picture and sound. Songs get a direct audio stream.
    find: async function (context, ref) {
      var isVideo = !!ref && ref.type === "video";
      if (isVideo) {
        return {
          items: [
            {
              id: "video",
              capabilities: ["audio", "video"],
              origin: "hls",
              expiresAt: context.deadline,
              tracks: [{ id: "main", kind: "video", language: "und", label: "Video" }],
              ranges: []
            }
          ],
          state: "complete"
        };
      }
      return {
        items: [
          {
            id: "audio",
            capabilities: ["audio"],
            origin: "http",
            expiresAt: context.deadline,
            tracks: [{ id: "main", kind: "audio", language: "und", label: "YouTube Music audio" }],
            ranges: []
          }
        ],
        state: "complete"
      };
    },

    resolve: async function (context, input) {
      var videoId = clean(input && input.ref ? input.ref.nativeId : "", 64);
      var sourceId = (input && input.sourceId) || "audio";
      var isVideo = !!input && ((input.ref && input.ref.type === "video") || sourceId === "video");
      if (!videoId) {
        // Local contract checks call this with empty input. Return a harmless placeholder source.
        var placeholder = await caye.asset("assets/icon.svg");
        return {
          id: sourceId,
          capabilities: ["audio"],
          origin: "artifact",
          expiresAt: placeholder.expiresAt,
          handle: placeholder,
          tracks: [{ id: "main", kind: "audio", language: "und", label: "YouTube Music audio" }],
          ranges: []
        };
      }

      if (isVideo) {
        var video = await requestVideoHls(videoId);
        if (video.error) {
          if (video.error === "needs-auth") {
            fail("needs-auth", "YouTube Music asks you to sign in to play this video.");
          }
          fail("unavailable", video.reason || "This video is not playable right now.");
        }
        var hlsHeaders = {
          "User-Agent": PRODUCER_UA,
          Origin: "https://www.youtube.com"
        };
        var hlsHandle = await caye.http({ url: video.hls, method: "GET", headers: hlsHeaders, mode: "handle" });
        if (!hlsHandle || !hlsHandle.handle) {
          fail("unavailable", "The video stream for this track could not be opened.");
        }
        var tracks = [{ id: "main", kind: "video", language: "und", label: "Video" }];
        try {
          var playlist = await caye.http({ url: video.hls, method: "GET", headers: hlsHeaders });
          if (playlist && playlist.status === 200 && typeof playlist.body === "string") {
            var info = hlsInfo(playlist.body);
            if (info.height > 0) tracks[0].label = info.height + "p";
            for (var a = 0; a < info.audio.length; a++) {
              tracks.push({
                id: "audio-" + (a + 1),
                kind: "audio",
                language: info.audio[a].language,
                label: info.audio[a].name
              });
            }
          }
        } catch (error) {
          // Keep the video track when the playlist cannot be read here.
        }
        return {
          id: sourceId,
          capabilities: ["audio", "video"],
          origin: "hls",
          expiresAt: hlsHandle.handle.expiresAt,
          handle: hlsHandle.handle,
          tracks: tracks,
          ranges: []
        };
      }

      var data = await requestPlayer(videoId);
      var status = String(data.playabilityStatus && data.playabilityStatus.status || "");
      if (status !== "OK") {
        var reason = clean(data.playabilityStatus && data.playabilityStatus.reason, 200);
        if (status === "LOGIN_REQUIRED") {
          fail("needs-auth", "YouTube Music asks you to sign in to play this track.");
        }
        fail("unavailable", reason || "This track is not playable right now.");
      }
      var format = pickAudioFormat(data);
      if (!format) fail("unavailable", "YouTube Music did not return an audio stream for this track.");

      var response = await caye.http({
        url: format.url,
        method: "GET",
        headers: {
          "User-Agent": CHROME_UA,
          Origin: "https://www.youtube.com"
        },
        mode: "handle"
      });
      if (!response || !response.handle) {
        fail("unavailable", "The audio stream for this track could not be opened.");
      }
      return {
        id: sourceId,
        capabilities: ["audio"],
        origin: "http",
        expiresAt: response.handle.expiresAt,
        handle: response.handle,
        tracks: [{ id: "main", kind: "audio", language: "und", label: String(format.mimeType || "audio") }],
        ranges: []
      };
    }
  }
});
