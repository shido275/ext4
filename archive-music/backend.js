// Archive Music: a Caye plugin that scrapes music from Internet Archive (archive.org).
// It has two providers:
//   1. catalog: searches archive.org and returns song/album info.
//   2. downloads: returns direct audio file links that Caye's Direct downloads client can save.

var PLUGIN_ID = "com.example.archivemusic";
var CATALOG_ID = PLUGIN_ID + ":catalog";
var DOWNLOADS_ID = PLUGIN_ID + ":downloads";
var ARCHIVE = "https://archive.org";

var AUDIO_EXT = /\.(mp3|flac|ogg|oga|m4a|opus|wav)$/i;
var SEARCH_FIELDS = ["identifier", "title", "creator", "date", "year", "description", "genre"];

function textOf(value) {
  if (value === undefined || value === null) return "";
  if (Array.isArray(value)) {
    return value.map(textOf).filter(Boolean).join(", ");
  }
  if (typeof value === "object") return "";
  return String(value);
}

function clean(value, maxLength) {
  var text = textOf(value)
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (maxLength && text.length > maxLength) {
    text = text.slice(0, maxLength - 1).trimEnd() + "…";
  }
  return text;
}

function firstLine(value) {
  var text = textOf(value).replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]*>/g, " ");
  var lines = text.split(/\r?\n/);
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].replace(/\s+/g, " ").trim();
    if (line) return line;
  }
  return "";
}

function fail(code, message) {
  throw { code: code, message: message };
}

function parseBody(response, what) {
  if (response.status === 429) {
    throw { code: "rate-limited", message: "Internet Archive asked us to slow down. Try again soon.", retry_after: 30 };
  }
  if (response.status === 404 || response.status === 410) return null;
  if (response.status < 200 || response.status >= 300 || !response.body) {
    fail("unavailable", what + " failed with status " + response.status + ".");
  }
  try {
    return JSON.parse(response.body);
  } catch (error) {
    fail("unavailable", what + " returned a reply Caye could not read.");
  }
}

async function getJson(path) {
  var response = await caye.http({
    url: ARCHIVE + path,
    method: "GET",
    headers: { Accept: "application/json" }
  });
  return parseBody(response, "Internet Archive request");
}

function queryString(params) {
  var parts = [];
  for (var key in params) {
    if (!Object.prototype.hasOwnProperty.call(params, key)) continue;
    var values = params[key];
    if (Array.isArray(values)) {
      for (var i = 0; i < values.length; i++) {
        parts.push(encodeURIComponent(key) + "=" + encodeURIComponent(values[i]));
      }
    } else {
      parts.push(encodeURIComponent(key) + "=" + encodeURIComponent(values));
    }
  }
  return parts.join("&");
}

// Searches archive.org for audio items.
async function searchItems(text, limit, page) {
  // Match the song or album title and the artist name. Remove quotes so the search stays valid.
  var term = text.replace(/"/g, " ").replace(/\s+/g, " ").trim();
  if (!term) return { docs: [], total: 0 };
  var params = {
    q: "(title:(\"" + term + "\") OR creator:(\"" + term + "\")) AND mediatype:(audio)",
    rows: String(limit),
    page: String(page || 1),
    output: "json"
  };
  params["fl[]"] = SEARCH_FIELDS;
  var data = await getJson("/advancedsearch.php?" + queryString(params));
  var response = data && data.response ? data.response : {};
  var docs = Array.isArray(response.docs) ? response.docs : [];
  return { docs: docs, total: Number(response.numFound) || 0 };
}

async function fetchMetadata(identifier) {
  var data = await getJson("/metadata/" + encodeURIComponent(identifier));
  if (!data || !data.metadata) return null;
  // Skip items that need an archive.org login to download.
  if (String(data.metadata["access-restricted-item"] || "").toLowerCase() === "true") return null;
  return data;
}

function creators(meta) {
  var value = meta && meta.metadata ? meta.metadata.creator : "";
  return clean(value, 300);
}

function coverUrl(identifier) {
  return ARCHIVE + "/services/img/" + encodeURIComponent(identifier);
}

function audioFiles(meta) {
  var files = meta && Array.isArray(meta.files) ? meta.files : [];
  var found = [];
  for (var i = 0; i < files.length; i++) {
    var file = files[i];
    if (!file || !file.name) continue;
    if (!AUDIO_EXT.test(file.name)) continue;
    if (String(file.private || "").toLowerCase() === "true") continue;
    var format = String(file.format || "");
    // Skip small previews and metadata files.
    if (/spectrogram|waveform|peaks/i.test(file.name)) continue;
    found.push({
      name: String(file.name),
      format: format,
      title: clean(file.title, 200),
      artist: clean(file.artist || creators(meta), 200),
      album: clean(file.album, 200),
      track: textOf(file.track),
      size: Number(file.size) || 0,
      length: textOf(file.length),
      original: String(file.source || "") === "original"
    });
  }
  // Prefer common, smaller streaming formats first.
  function score(file) {
    var format = file.format.toLowerCase();
    var value = 50;
    if (format.indexOf("mp3") >= 0) value = 10;
    else if (format.indexOf("ogg") >= 0 || format.indexOf("vorbis") >= 0) value = 20;
    else if (format.indexOf("m4a") >= 0 || format.indexOf("aac") >= 0) value = 30;
    else if (format.indexOf("opus") >= 0) value = 25;
    else if (format.indexOf("flac") >= 0) value = 40;
    else if (format.indexOf("wav") >= 0) value = 45;
    return value;
  }
  found.sort(function (a, b) {
    var diff = score(a) - score(b);
    if (diff !== 0) return diff;
    return a.name.localeCompare(b.name);
  });
  return found;
}

function downloadUrl(identifier, fileName) {
  var encoded = fileName.split("/").map(encodeURIComponent).join("/");
  return ARCHIVE + "/download/" + encodeURIComponent(identifier) + "/" + encoded;
}

// ---------- Catalog provider: scrapes song info ----------

function catalogItem(doc, fullMeta) {
  var identifier = textOf(doc.identifier);
  if (!identifier) return null;
  var title = clean(doc.title, 500) || identifier;
  var artist = clean(doc.creator, 300);
  var name = artist ? title + " — " + artist : title;
  var parts = [];
  var description = firstLine(doc.description);
  if (description) parts.push(clean(description, 1200));
  if (fullMeta) {
    var meta = fullMeta.metadata || {};
    var year = clean(meta.year || doc.year, 20) || clean(meta.date || doc.date, 10).slice(0, 4);
    if (year) parts.push("Year: " + year);
    var genre = clean(meta.genre || doc.genre, 200);
    if (genre) parts.push("Genre: " + genre);
    if (artist) parts.push("Artist: " + artist);
    var tracks = audioFiles(fullMeta).slice(0, 20);
    if (tracks.length > 0) {
      var lines = [];
      for (var i = 0; i < tracks.length; i++) {
        var label = tracks[i].title || tracks[i].name;
        var extra = [];
        if (tracks[i].length) extra.push(tracks[i].length);
        if (tracks[i].format) extra.push(tracks[i].format);
        lines.push("- " + label + (extra.length ? " (" + extra.join(", ") + ")" : ""));
      }
      parts.push("Tracks:\n" + lines.join("\n"));
    }
    parts.push("Page: " + ARCHIVE + "/details/" + identifier);
  }
  var item = {
    ref: { providerId: CATALOG_ID, type: "recording", nativeId: identifier },
    kindId: "caye:audio",
    name: name.slice(0, 500),
    summary: parts.join("\n\n").slice(0, 20000),
    fields: {},
    artwork: [{ role: "cover", mediaType: "image/jpeg", url: coverUrl(identifier) }],
    ids: { archiveorg: identifier },
    state: "complete"
  };
  return item;
}

caye.register(CATALOG_ID, {
  catalog: {
    spec: function () {
      return {
        methods: ["catalog.spec", "catalog.find", "catalog.read"],
        kinds: ["caye:audio"],
        connectionScopes: ["server"]
      };
    },

    find: async function (context, query) {
      var text = clean(query && query.q, 300);
      var limit = Number(query && query.limit) || 20;
      if (limit < 1) limit = 1;
      if (limit > 50) limit = 50;
      if (!text) return { items: [], nextCursor: "", state: "complete" };
      var page = parseInt(query && query.cursor, 10);
      if (!(page > 0)) page = 1;
      var result = await searchItems(text, limit, page);
      var items = [];
      for (var i = 0; i < result.docs.length && items.length < limit; i++) {
        var item = catalogItem(result.docs[i], null);
        if (item) items.push(item);
      }
      var next = page * limit < result.total && page * limit < 5000 ? String(page + 1) : "";
      return { items: items, nextCursor: next, state: "complete" };
    },

    read: async function (context, query) {
      var identifier = clean(query && query.nativeId, 300);
      var ref = {
        providerId: (query && query.providerId) || CATALOG_ID,
        type: (query && query.type) || "recording",
        nativeId: identifier
      };
      if (query && query.scope) ref.scope = query.scope;
      if (!identifier) {
        return { ref: ref, kindId: "caye:audio", name: "Unknown", fields: {}, state: "missing" };
      }
      var meta = await fetchMetadata(identifier);
      if (!meta) {
        return { ref: ref, kindId: "caye:audio", name: identifier, fields: {}, state: "missing" };
      }
      var doc = {
        identifier: identifier,
        title: meta.metadata.title,
        creator: meta.metadata.creator,
        date: meta.metadata.date,
        year: meta.metadata.year,
        description: meta.metadata.description,
        genre: meta.metadata.genre
      };
      var item = catalogItem(doc, meta);
      item.ref = ref;
      return item;
    }
  }
});

// ---------- Downloads provider: finds direct audio links ----------

caye.register(DOWNLOADS_ID, {
  acquisition: {
    find: async function (context, query) {
      var text = clean(query && query.text, 300);
      var limit = Number(query && query.limit) || 15;
      if (limit < 1) limit = 1;
      if (limit > 30) limit = 30;
      if (!text) return { items: [], state: "complete" };

      var result = await searchItems(text, Math.min(limit, 20), 1);
      var options = [];
      var seen = {};

      for (var i = 0; i < result.docs.length && options.length < limit; i++) {
        var doc = result.docs[i];
        var identifier = textOf(doc.identifier);
        if (!identifier || seen[identifier]) continue;
        seen[identifier] = true;

        var meta = null;
        try {
          meta = await fetchMetadata(identifier);
        } catch (error) {
          // One bad item should not stop the whole search.
          if (error && (error.code === "rate-limited" || error.code === "needs-auth")) throw error;
          meta = null;
        }
        if (!meta) continue;
        var files = audioFiles(meta).slice(0, 4);
        var releaseTitle = clean(meta.metadata.title || doc.title, 200) || identifier;
        var releaseArtist = clean(meta.metadata.creator || doc.creator, 200);

        for (var j = 0; j < files.length && options.length < limit; j++) {
          var file = files[j];
          var trackTitle = file.title || clean(file.name.replace(AUDIO_EXT, ""), 200);
          var artist = file.artist || releaseArtist;
          var formatLabel = file.format || file.name.split(".").pop().toUpperCase();
          var name = (artist ? artist + " — " : "") + trackTitle +
            (file.album && file.album !== releaseTitle ? " (" + file.album + ")" : "") +
            " [" + formatLabel + "]";
          var uri = downloadUrl(identifier, file.name);
          options.push({
            id: (identifier + ":" + file.name).slice(0, 200),
            name: name.slice(0, 500),
            kind: "direct",
            uri: uri,
            files: [],
            facts: [],
            availability: "available",
            eligible: true,
            reasons: [],
            size: file.size,
            pageUrl: ARCHIVE + "/details/" + identifier
          });
        }
      }
      return { items: options, state: "complete" };
    }
  }
});
