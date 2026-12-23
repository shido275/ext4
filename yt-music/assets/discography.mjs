// YT Music discography: shows a YouTube Music artist's albums and singles on the artist page.

const CATALOG_ID = "com.example.ytmusic:catalog";
const ACTION_ID = "com.example.ytmusic:discography";
const COVER_WIDTH = 384;

function asObject(value) {
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function asText(value) {
    return typeof value === "string" ? value : "";
}

function textValue(value) {
    return { kind: "text", text: String(value) };
}

// Turns a Value envelope from the plugin backend into plain JSON.
function decode(value) {
    const v = asObject(value);
    if (!v) return null;
    if (v.kind === "text") return asText(v.text);
    if (v.kind === "number") return typeof v.number === "number" ? v.number : 0;
    if (v.kind === "boolean") return v.boolean === true;
    if (v.kind === "list") return Array.isArray(v.list) ? v.list.map(decode) : [];
    if (v.kind === "object") {
        const out = {};
        const source = asObject(v.object) || {};
        for (const key of Object.keys(source)) out[key] = decode(source[key]);
        return out;
    }
    return null;
}

// Builds the app route for one YouTube Music album or single, like the Music plugin does.
function albumRoute(id) {
    const parts = [CATALOG_ID, "album", String(id)].map((part) =>
        part.split("%").join("%25").split("~").join("%7E"),
    );
    return "/provider-items/" + parts.join("~");
}

function coverUrl(cover) {
    if (!cover) return "";
    const query = new URLSearchParams();
    query.set("provider", CATALOG_ID);
    query.set("url", cover);
    query.set("width", String(COVER_WIDTH));
    return "/api/pictures?" + query.toString();
}

function entryDetail(entry) {
    const type = asText(entry.type);
    const year = typeof entry.year === "number" && entry.year > 0 ? String(entry.year) : "";
    return [type, year].filter(Boolean).join(" \u2022 ");
}

function hasId(list, id) {
    return list.some((entry) => asText(entry.id) === id);
}

// Shows the section only on YT Music artist items. Preview pages carry the artist ref;
// stored items ask the backend whether their link is a YT Music artist.
export async function shows(host) {
    const context = asObject(host && host.context) || {};
    const ref = asObject(context.ref);
    if (ref && asText(ref.providerId)) {
        return ref.providerId === CATALOG_ID && ref.type === "artist" && asText(ref.nativeId) !== "";
    }
    const itemId = asText(context.itemId);
    const bridge = host && host.bridge;
    if (!itemId || !bridge || typeof bridge.action !== "function") return false;
    try {
        const result = await bridge.action(ACTION_ID, {
            kind: "object",
            object: { itemId: textValue(itemId) },
        });
        const data = decode(asObject(result) && result.value);
        return !!(data && data.ytmusic === true);
    } catch (error) {
        return false;
    }
}

export default function surface(host) {
    const React = host.React;
    const ui = host.ui;
    const bridge = host.bridge;
    const h = React.createElement;

    function ReleaseCover(props) {
        const entry = props.entry;
        const state = React.useState(false);
        const failed = state[0];
        const setFailed = state[1];
        const cover = coverUrl(asText(entry.cover));
        if (!cover || failed) {
            return h("div", { className: "ytmd-blank", "aria-hidden": "true" }, "\u266A");
        }
        return h("img", {
            src: cover,
            alt: "",
            loading: "lazy",
            decoding: "async",
            onError: () => setFailed(true),
        });
    }

    function ReleaseCard(props) {
        const entry = props.entry;
        const title = asText(entry.title);
        const detail = entryDetail(entry);
        const open = () => bridge.navigate(albumRoute(asText(entry.id)));
        return h(
            ui.MediaCard,
            {
                role: "link",
                tabIndex: 0,
                "aria-label": detail ? title + ", " + detail : title,
                className: "ytmd-card",
                onClick: open,
                onKeyDown: (event) => {
                    if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        open();
                    }
                },
            },
            h(ui.MediaCardCover, { aspect: "square" }, h(ReleaseCover, { entry: entry })),
            h(
                ui.MediaCardContent,
                null,
                h(ui.MediaCardTitle, { title: title }, title),
                detail ? h(ui.MediaCardSubtitle, null, detail) : null,
            ),
        );
    }

    function Ghosts() {
        return h(
            "div",
            { className: "ytmd-grid", "aria-hidden": "true" },
            ...Array.from({ length: 6 }, (_, index) =>
                h(
                    "div",
                    { key: index, className: "ytmd-ghost" },
                    h(ui.Skeleton, { className: "ytmd-ghost-cover" }),
                    h(ui.Skeleton, { shape: "pill", className: "ytmd-ghost-line" }),
                ),
            ),
        );
    }

    return function DiscographySection({ context }) {
        const page = asObject(context) || {};
        const ref = asObject(page.ref);
        const refArtist =
            ref && ref.providerId === CATALOG_ID && ref.type === "artist" ? asText(ref.nativeId) : "";
        const itemId = refArtist ? "" : asText(page.itemId);
        const target = refArtist ? "artist:" + refArtist : itemId ? "item:" + itemId : "";

        const statusState = React.useState("loading");
        const dataState = React.useState(null);
        const errorState = React.useState("");
        const tickState = React.useState(0);
        const extraAlbumsState = React.useState(null);
        const extraSinglesState = React.useState(null);
        const busyState = React.useState("");
        const moreErrorState = React.useState("");
        const status = statusState[0];
        const setStatus = statusState[1];
        const data = dataState[0];
        const setData = dataState[1];
        const error = errorState[0];
        const setError = errorState[1];
        const tick = tickState[0];
        const setTick = tickState[1];
        const extraAlbums = extraAlbumsState[0];
        const setExtraAlbums = extraAlbumsState[1];
        const extraSingles = extraSinglesState[0];
        const setExtraSingles = extraSinglesState[1];
        const busy = busyState[0];
        const setBusy = busyState[1];
        const moreError = moreErrorState[0];
        const setMoreError = moreErrorState[1];

        React.useEffect(() => {
            let alive = true;
            setExtraAlbums(null);
            setExtraSingles(null);
            setBusy("");
            setMoreError("");
            if (!target) {
                setData(null);
                setStatus("ready");
                return () => {
                    alive = false;
                };
            }
            setStatus("loading");
            setError("");
            const input = refArtist
                ? { artistId: textValue(refArtist), discography: { kind: "boolean", boolean: true } }
                : { itemId: textValue(itemId), discography: { kind: "boolean", boolean: true } };
            bridge.action(ACTION_ID, { kind: "object", object: input }).then(
                (result) => {
                    if (!alive) return;
                    const decoded = decode(asObject(result) && result.value) || {};
                    if (decoded.ok !== true || decoded.ytmusic !== true) {
                        setData(null);
                        setStatus("ready");
                        return;
                    }
                    setData(decoded);
                    setStatus("ready");
                },
                (failure) => {
                    if (!alive) return;
                    setError(failure && failure.message ? String(failure.message) : "");
                    setStatus("failed");
                },
            );
            return () => {
                alive = false;
            };
        }, [target, tick]);

        function loadMore(bucket, more) {
            const browseId = asText(more && more.browseId);
            if (!browseId || busy) return;
            setBusy(bucket);
            setMoreError("");
            bridge.action(ACTION_ID, {
                kind: "object",
                object: { browseId: textValue(browseId), params: textValue(asText(more && more.params)) },
            }).then(
                (result) => {
                    const decoded = decode(asObject(result) && result.value) || {};
                    const items = Array.isArray(decoded.items) ? decoded.items : [];
                    if (items.length === 0) {
                        setMoreError("YouTube Music did not return more releases.");
                    } else if (bucket === "albums") {
                        setExtraAlbums(items);
                    } else {
                        setExtraSingles(items);
                    }
                    setBusy("");
                },
                () => {
                    setMoreError("Couldn't load more releases.");
                    setBusy("");
                },
            );
        }

        if (status === "loading") {
            return h(
                "section",
                { className: "ytmd" },
                h("h2", { className: "ytmd-heading" }, "Discography"),
                h(Ghosts),
            );
        }

        if (status === "failed") {
            return h(
                "section",
                { className: "ytmd" },
                h(
                    "div",
                    { className: "ytmd-notice", role: "alert" },
                    h("h2", { className: "ytmd-heading" }, "Discography"),
                    h("p", { className: "ytmd-text" }, "Couldn't load the discography from YouTube Music."),
                    error ? h("p", { className: "ytmd-fine" }, error) : null,
                    h(
                        ui.Button,
                        { variant: "outline", size: "sm", onClick: () => setTick(tick + 1) },
                        "Try again",
                    ),
                ),
            );
        }

        if (!data || data.ytmusic !== true) return null;
        const baseAlbums = Array.isArray(data.albums) ? data.albums : [];
        const baseSingles = Array.isArray(data.singles) ? data.singles : [];
        if (baseAlbums.length === 0 && baseSingles.length === 0) return null;

        function group(key, label, base, extra, more) {
            const entries = extra
                ? base.concat(extra.filter((entry) => !hasId(base, asText(entry.id))))
                : base;
            if (entries.length === 0) return null;
            const loading = busy === key;
            const showMore = more && asText(more.browseId) && !extra;
            return h(
                "div",
                { key: key, className: "ytmd-group" },
                h("h3", { className: "ytmd-label" }, label),
                h(
                    "div",
                    { className: "ytmd-grid" },
                    entries.map((entry) => h(ReleaseCard, { key: asText(entry.id), entry: entry })),
                ),
                showMore
                    ? h(
                          "div",
                          { className: "ytmd-more" },
                          moreError ? h("p", { className: "ytmd-text", role: "alert" }, moreError) : null,
                          h(
                              ui.Button,
                              {
                                  variant: "outline",
                                  size: "sm",
                                  disabled: loading,
                                  onClick: () => loadMore(key, more),
                              },
                              loading ? "Loading\u2026" : moreError ? "Try again" : "Show all",
                          ),
                      )
                    : null,
            );
        }

        return h(
            "section",
            { className: "ytmd" },
            h("h2", { className: "ytmd-heading" }, "Discography"),
            h(
                "div",
                { className: "ytmd-groups" },
                group("albums", "Albums", baseAlbums, extraAlbums, data.moreAlbums),
                group("singles", "Singles & EPs", baseSingles, extraSingles, data.moreSingles),
            ),
        );
    };
}

export const styles = `.ytmd{display:grid;gap:16px}
.ytmd-heading{margin:0;font-size:18px;font-weight:700;color:var(--foreground)}
.ytmd-groups{display:grid;gap:24px}
.ytmd-group{display:grid;gap:12px;min-width:0}
.ytmd-label{margin:0;font-size:14px;font-weight:600;color:var(--muted-foreground)}
.ytmd-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:20px 16px}
.ytmd-card:focus-visible [data-slot=media-card-cover]{outline:2px solid var(--ring);outline-offset:2px}
.ytmd-blank{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;background:var(--muted);color:var(--muted-foreground);font-size:32px}
.ytmd-ghost{display:grid;gap:10px}
.ytmd-ghost-cover{aspect-ratio:1/1;width:100%}
.ytmd-ghost-line{height:12px;width:70%}
.ytmd-notice{display:grid;gap:8px;justify-items:start}
.ytmd-text{margin:0;font-size:14px;color:var(--foreground)}
.ytmd-fine{margin:0;font-size:13px;color:var(--muted-foreground)}
.ytmd-more{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
@media (max-width:640px){.ytmd-grid{grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:16px 12px}}`;
