// OpenSubsonic API (https://opensubsonic.netlify.app/) over the YouTube Music
// catalogue, so native Subsonic clients (Amperfy, substreamer, play:Sub, …) can
// browse, search and stream this instance. On iOS that replaces the PWA's
// fragile background-audio path with a real native player: lock screen,
// CarPlay, gapless and offline caching are the client's job.
//
// Scope: single-listener library playback. Rooms, the shared queue stream and
// venue mode have no Subsonic equivalent and are deliberately not exposed.
//
// ── authentication ─────────────────────────────────────────────────────
// Account passphrases are stored as scrypt hashes, and Subsonic's token scheme
// (t = md5(password + s)) needs the plaintext on the server. So each user gets
// a separate, generated *app password* for Subsonic clients, stored encrypted
// (AES-256-GCM via src/cookies.js) in the `secrets` table. It is never the
// sign-in passphrase, it can be rotated or revoked from Settings, and a wrong
// guess counts toward the same per-account lockout as the web sign-in.
//
// The record is bound to the account's id, name and creation time: SQLite
// reuses a deleted user's id, and a stale record must not authenticate the
// next account that receives it.
//
// ── ids ────────────────────────────────────────────────────────────────
// Subsonic ids are opaque strings, so the catalogue's own ids are carried with
// a type prefix and nothing has to be stored to map them back:
//   song      <videoId>             (11 chars, unprefixed)
//   album     al-<MPR… | PL… | VL…> (a Music album or a playlist read as one)
//   top songs at-<UC…>              (an artist's popular songs as an album)
//   artist    ar-<UC…>  | an-<base64url(name)>  (name: from listening history)
//   playlist  pl-<n>                (this account's own playlists)
//   cover art v-<videoId> | u-<base64url(https url)>

import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  db, findUser, getUser, getTrack, upsertTrack, transaction, cacheGet, cacheSet,
  listLikes, recentlyPlayed, topArtists, listFollows, followArtist, unfollowArtist,
  toggleLike, toggleDislike, recordPlay, listPlaylists, getPlaylist, createPlaylist,
  addPlaylistItem, removePlaylistItem, deletePlaylist, recordAudit,
} from './db.js';
import { encrypt, decrypt, dbGet, dbSet, dbDel } from './cookies.js';
import { audioPath } from './audio.js';
import {
  searchTracks, searchAlbums, searchArtists, searchPlaylists, artistIdFor, artistPage, albumPage,
  playlistTracks, upNext, fetchLyrics,
} from './youtube.js';

const API_VERSION = '1.16.1';
const SERVER_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  } catch {
    return '0.0.0';
  }
})();

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const CHANNEL_ID = /^UC[\w-]{20,}$/;
const ALBUM_RAW = /^[\w-]{2,200}$/;
const PLAYLIST_ID = /^pl-(\d{1,15})$/;
const PAGE_TTL = 10 * 60_000;

/** A Subsonic-level failure: HTTP 200 with status="failed" and this code. */
export class SubsonicError extends Error {
  constructor(code, message) {
    super(message);
    this.subsonicCode = code;
  }
}
const GENERIC = 0;
const MISSING = 10;
const BAD_CREDENTIALS = 40;
const AUTH_UNSUPPORTED = 42;
const FORBIDDEN = 50;
const NOT_FOUND = 70;

const notFound = (what = 'Requested data was not found.') => new SubsonicError(NOT_FOUND, what);
const missing = (name) => new SubsonicError(MISSING, `Required parameter is missing: ${name}`);

// ── app passwords ──────────────────────────────────────────────────────

const secretName = (uid) => `subsonic:${uid}`;
const PASSWORD_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

function generatePassword() {
  let out = '';
  for (let i = 0; i < 20; i++) {
    if (i && i % 5 === 0) out += '-';
    out += PASSWORD_ALPHABET[crypto.randomInt(PASSWORD_ALPHABET.length)];
  }
  return out;
}

/** The decrypted record for this user row, or null (none, stale or corrupt). */
export function readAppPassword(user) {
  if (!user?.id) return null;
  const blob = dbGet(secretName(user.id));
  if (!blob) return null;
  try {
    const rec = JSON.parse(decrypt(blob));
    if (rec?.uid !== user.id || rec?.name !== user.name || rec?.created !== user.created_at) return null;
    if (typeof rec.pw !== 'string' || !rec.pw) return null;
    return rec;
  } catch {
    return null;
  }
}

/** Mint (or rotate) a user's app password and return it in plaintext, once. */
export function issueAppPassword(user) {
  const pw = generatePassword();
  const at = new Date().toISOString();
  dbSet(secretName(user.id), encrypt(JSON.stringify({
    uid: user.id, name: user.name, created: user.created_at, pw, at,
  })));
  // The app password doubles as the OpenSubsonic API key; only its hash is
  // indexed, so a key can be resolved to its account without a username.
  itemDelKind(user.id, 'apikey');
  itemPut(user.id, 'apikey', sha256hex(pw), null);
  return { password: pw, createdAt: at };
}

export function revokeAppPassword(uid) {
  dbDel(secretName(uid));
  itemDelKind(uid, 'apikey');
}

const sha256 = (s) => crypto.createHash('sha256').update(String(s), 'utf8').digest();
/** Constant-time string equality that does not leak the length either. */
const safeEqual = (a, b) => crypto.timingSafeEqual(sha256(a), sha256(b));
const sha256hex = (s) => crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');

// ── subsonic_items: starred albums, ratings, bookmarks, history, API keys ─

const stmtCache = new Map();
const sqlStmt = (sql) => {
  let st = stmtCache.get(sql);
  if (!st) { st = db.prepare(sql); stmtCache.set(sql, st); }
  return st;
};
const ITEM_ORDER = {
  recent: 'updated_at DESC',
  frequent: 'count DESC, updated_at DESC',
  created: 'created_at DESC',
};
const ITEM_COLS = 'item_id AS id, value, count, created_at AS createdAt, updated_at AS updatedAt';
const parseVal = (row) => { try { return JSON.parse(row?.value ?? 'null'); } catch { return null; } };

function itemGet(uid, kind, id) {
  return sqlStmt(`SELECT ${ITEM_COLS} FROM subsonic_items WHERE user_id = ? AND kind = ? AND item_id = ?`)
    .get(uid, kind, id) ?? null;
}
function itemList(uid, kind, order = 'recent', limit = 500) {
  return sqlStmt(`SELECT ${ITEM_COLS} FROM subsonic_items WHERE user_id = ? AND kind = ?
    ORDER BY ${ITEM_ORDER[order] ?? ITEM_ORDER.recent} LIMIT ?`).all(uid, kind, limit);
}
function itemPut(uid, kind, id, value, { bump = false } = {}) {
  const now = new Date().toISOString();
  sqlStmt(`INSERT INTO subsonic_items (user_id, kind, item_id, value, count, created_at, updated_at)
    VALUES (?, ?, ?, ?, 1, ?, ?)
    ON CONFLICT(user_id, kind, item_id) DO UPDATE SET value = excluded.value,
      updated_at = excluded.updated_at, count = subsonic_items.count + ?`)
    .run(uid, kind, id, JSON.stringify(value ?? null), now, now, bump ? 1 : 0);
}
function itemDel(uid, kind, id) {
  sqlStmt('DELETE FROM subsonic_items WHERE user_id = ? AND kind = ? AND item_id = ?').run(uid, kind, id);
}
function itemDelKind(uid, kind) {
  sqlStmt('DELETE FROM subsonic_items WHERE user_id = ? AND kind = ?').run(uid, kind);
}

/** The real byte size once a track is in the audio cache, else null. */
function realSize(videoId) {
  try {
    const st = fs.statSync(audioPath(videoId));
    return st.isFile() && st.size > 0 ? st.size : null;
  } catch {
    return null;
  }
}

// Which album (and which following tracks) a song was last served in. Lets a
// scrobble count toward the album's play history and a stream warm the next
// tracks. In memory and bounded: losing it on restart only costs a prefetch.
const songContext = new Map();
function rememberSong(id, value) {
  songContext.delete(id);
  songContext.set(id, value);
  if (songContext.size > 5000) songContext.delete(songContext.keys().next().value);
}

// Native clients fire one songs-only search per artist they show (Arpeggi:
// ~30 in a few minutes), which is what got this instance throttled by YouTube.
// Those secondary lookups get a small per-account budget; past it they are
// answered from the last good result only.
const secondarySearches = new Map();
function secondaryBurstOk(uid) {
  const now = Date.now();
  const recent = (secondarySearches.get(uid) ?? []).filter((t) => now - t < 60_000);
  const ok = recent.length < 6;
  if (ok) recent.push(now);
  secondarySearches.set(uid, recent);
  if (secondarySearches.size > 512) secondarySearches.delete(secondarySearches.keys().next().value);
  return ok;
}

// ── request parameters ─────────────────────────────────────────────────

function paramsOf(req) {
  const values = new Map();
  const add = (k, v) => {
    if (v == null) return;
    const arr = values.get(k) ?? [];
    for (const x of [].concat(v)) arr.push(String(x));
    values.set(k, arr);
  };
  for (const [k, v] of Object.entries(req.query ?? {})) add(k, v);
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    for (const [k, v] of Object.entries(req.body)) add(k, v);
  }
  const get = (k) => values.get(k)?.[0] ?? null;
  return {
    get,
    all: (k) => values.get(k) ?? [],
    int(k, fallback, min, max) {
      const raw = get(k);
      const n = raw === null || raw === '' ? NaN : Number(raw);
      if (!Number.isFinite(n)) return fallback;
      return Math.min(max, Math.max(min, Math.trunc(n)));
    },
    bool(k, fallback) {
      const raw = get(k);
      if (raw === null) return fallback;
      return !/^(false|0|no)$/i.test(raw);
    },
  };
}

// ── response serialisation ─────────────────────────────────────────────

function xmlEsc(value) {
  return String(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;')
    // XML 1.0 cannot carry most control characters even escaped.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
}

/**
 * The Subsonic JSON shape mapped onto its XML shape: scalars are attributes,
 * objects are child elements, arrays repeat the element, and a scalar `value`
 * key is the element's text (lyrics).
 */
function xmlNode(name, value) {
  if (value == null) return '';
  if (Array.isArray(value)) return value.map((v) => xmlNode(name, v)).join('');
  if (typeof value !== 'object') return `<${name}>${xmlEsc(value)}</${name}>`;
  let attrs = '';
  let kids = '';
  let text = '';
  for (const [k, v] of Object.entries(value)) {
    if (v == null) continue;
    if (k === 'value' && typeof v !== 'object') { text = xmlEsc(v); continue; }
    if (typeof v === 'object') kids += xmlNode(k, v);
    else attrs += ` ${k}="${xmlEsc(v)}"`;
  }
  return kids || text ? `<${name}${attrs}>${kids}${text}</${name}>` : `<${name}${attrs}/>`;
}

function respond(reply, P, payload, failure = null) {
  const body = {
    status: failure ? 'failed' : 'ok',
    version: API_VERSION,
    type: 'sonora',
    serverVersion: SERVER_VERSION,
    openSubsonic: true,
    ...(failure ? { error: failure } : payload),
  };
  reply.code(200).header('cache-control', 'no-store');
  const format = String(P.get('f') ?? 'xml').toLowerCase();
  if (format === 'json' || format === 'jsonp') {
    const json = JSON.stringify({ 'subsonic-response': body }, (_k, v) => (v === null ? undefined : v));
    const callback = P.get('callback');
    if (format === 'jsonp' && callback && /^[A-Za-z_$][\w$.]{0,63}$/.test(callback)) {
      return reply.type('application/javascript; charset=utf-8').send(`${callback}(${json});`);
    }
    return reply.type('application/json; charset=utf-8').send(json);
  }
  const xml = '<?xml version="1.0" encoding="UTF-8"?>'
    + xmlNode('subsonic-response', { xmlns: 'http://subsonic.org/restapi', ...body });
  return reply.type('text/xml; charset=utf-8').send(xml);
}

// ── ids and entities ───────────────────────────────────────────────────

const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64url');
const unb64 = (s) => {
  if (!/^[A-Za-z0-9_-]{1,2048}$/.test(String(s ?? ''))) return null;
  return Buffer.from(s, 'base64url').toString('utf8') || null;
};
const artistKey = (id, name) => {
  if (CHANNEL_ID.test(id ?? '')) return `ar-${id}`;
  return name ? `an-${b64(name)}` : null;
};
const albumKey = (id) => (id && ALBUM_RAW.test(id) ? `al-${id}` : null);
const artKey = (url) => (url && /^https:\/\//.test(url) ? `u-${b64(url)}` : null);
const created = (year) => (/^\d{4}$/.test(String(year ?? '')) ? `${year}-01-01T00:00:00.000Z` : '1970-01-01T00:00:00.000Z');
const yearOf = (year) => (/^\d{4}$/.test(String(year ?? '')) ? Number(year) : undefined);

function context(user) {
  let liked = null;
  let follows = null;
  let ratings = null;
  let albums = null;
  return {
    user,
    ratingOf(id) {
      ratings ??= new Map(itemList(user.id, 'rating', 'recent', 5000).map((r) => [r.id, Number(parseVal(r)) || 0]));
      const v = ratings.get(id);
      return v > 0 ? v : undefined;
    },
    albumStarredAt(id) {
      albums ??= new Map(itemList(user.id, 'staralbum', 'created', 2000).map((r) => [r.id, r.createdAt]));
      return albums.get(id) ?? undefined;
    },
    starredAt(videoId) {
      liked ??= new Map(listLikes(user.id).map((l) => [l.videoId, l.likedAt]));
      return liked.get(videoId) ?? undefined;
    },
    followedAt(channelId) {
      follows ??= new Map(listFollows(user.id).map((f) => [f.artistId, f.since]));
      return follows.get(channelId) ?? undefined;
    },
  };
}

function song(t, ctx, over = {}) {
  const id = t.videoId;
  const artist = t.artist ?? t.channel ?? undefined;
  const albumId = over.albumId ?? albumKey(t.albumId) ?? undefined;
  return {
    id,
    parent: albumId,
    isDir: false,
    title: t.title || id,
    album: over.album ?? t.album ?? undefined,
    artist,
    track: over.track,
    year: over.year,
    coverArt: over.coverArt ?? `v-${id}`,
    duration: Number.isFinite(t.durationS) ? t.durationS : undefined,
    // Amperfy hides every song whose size is 0 (it treats that as "deleted on
    // the server"), and the catalogue has no byte count until a track is
    // downloaded. YouTube's m4a audio is ~128 kbps AAC, so estimate from that.
    size: realSize(id) ?? (Number.isFinite(t.durationS) && t.durationS > 0 ? Math.round(t.durationS * 16_000) : 4_000_000),
    bitRate: 128,
    contentType: 'audio/mp4',
    suffix: 'm4a',
    type: 'music',
    mediaType: 'song',
    isVideo: false,
    albumId,
    artistId: artistKey(t.channelId, t.artist ?? t.channel) ?? undefined,
    starred: ctx.starredAt(id),
    userRating: ctx.ratingOf(id),
  };
}

function albumEntry(release, { artistName, artistId, ctx } = {}) {
  const id = albumKey(release?.id);
  if (!id || !release.title) return null;
  // An album already opened once has its real track list in the page cache.
  const known = cacheGet(`album:${release.id}`);
  return {
    id,
    parent: artistId,
    isDir: true,
    name: release.title,
    title: release.title,
    album: release.title,
    artist: release.author ?? artistName ?? undefined,
    artistId,
    year: yearOf(release.year),
    coverArt: artKey(release.thumb) ?? undefined,
    // Required by the spec (AlbumID3): strict JSON clients (Arpeggi) drop the
    // whole response when one is missing, so an unknown count is 0, not absent.
    songCount: Number.isFinite(release.trackCount) ? release.trackCount : (known?.tracks?.length ?? 0),
    duration: Array.isArray(known?.tracks)
      ? known.tracks.reduce((s, t) => s + (Number.isFinite(t.durationS) ? t.durationS : 0), 0) : 0,
    created: created(release.year),
    starred: ctx?.albumStarredAt(id),
  };
}

/** Albums on an artist page already in the cache; 0 when never opened. */
function knownAlbumCount(key) {
  if (!String(key ?? '').startsWith('ar-')) return 0;
  const page = cacheGet(`artist:${key.slice(3).toLowerCase()}`);
  if (!page) return 0;
  return (page.albums?.length ?? 0) + (page.singles?.length ?? 0) + (page.songs?.length ? 1 : 0);
}

function artistEntry({ key, name, thumb, starred }) {
  return {
    id: key,
    name,
    coverArt: artKey(thumb) ?? undefined,
    artistImageUrl: thumb ?? undefined,
    // Required by ArtistID3 in strict clients; the catalogue has no count.
    albumCount: knownAlbumCount(key),
    starred: starred ?? undefined,
  };
}

// ── catalogue loaders (shared cache keys with the /api routes) ─────────

async function cached(key, ttl, load) {
  const hit = cacheGet(key);
  if (hit !== null && hit !== undefined) return hit;
  const value = await load();
  cacheSet(key, value, ttl);
  return value;
}

/** Same key and payload shape as GET /api/artist/:id, so the two share a cache. */
function loadArtist(channelId) {
  return cached(`artist:${channelId.toLowerCase()}`, PAGE_TTL, async () => {
    const page = await artistPage(channelId);
    transaction(() => { for (const t of [...page.songs, ...page.videos]) upsertTrack(t); });
    return { ...page, id: channelId };
  });
}

/** Same key and payload shape as GET /api/album/:id. */
function loadAlbum(raw) {
  return cached(`album:${raw}`, PAGE_TTL, async () => {
    if (/^MPR[\w-]+$/.test(raw)) {
      const data = await albumPage(raw);
      transaction(() => { for (const t of data.tracks) upsertTrack(t); });
      return { ...data, albumId: raw };
    }
    const { title, author, type, tracks } = await playlistTracks(raw);
    transaction(() => { for (const t of tracks) upsertTrack(t); });
    return { title, author, type, tracks };
  });
}

// Set by registerSubsonic: a name lookup is a fresh YouTube search, so it is
// charged to the account's distinct-query budget like /api/search.
let artistLookupAllowed = () => true;

async function resolveArtist(key, uid = null) {
  const raw = String(key ?? '');
  if (raw.startsWith('ar-')) {
    const id = raw.slice(3);
    if (!CHANNEL_ID.test(id)) throw notFound('Artist not found.');
    return id;
  }
  if (raw.startsWith('an-')) {
    const name = unb64(raw.slice(3))?.trim().slice(0, 200);
    if (!name) throw notFound('Artist not found.');
    const hit = await cached(`subsonic:artistid:${name.toLowerCase()}`, 24 * 60 * 60_000, async () => {
      if (uid !== null && !artistLookupAllowed(uid, name)) {
        throw new SubsonicError(GENERIC, 'Too many different lookups at once. Wait a minute and try again.');
      }
      return { id: (await artistIdFor(name)) ?? null };
    });
    if (!hit?.id) throw notFound('Artist not found.');
    return hit.id;
  }
  throw notFound('Artist not found.');
}

async function lyricsFor(videoId) {
  const key = `lyrics:${videoId}`;
  const hit = cacheGet(key);
  if (hit) return hit.text ?? null;
  const text = await fetchLyrics(videoId);
  // Same policy as /api/lyrics: a definite answer for hours, a null briefly.
  cacheSet(key, { text }, text ? 6 * 60 * 60_000 : 3 * 60_000);
  return text;
}

// ── library views ──────────────────────────────────────────────────────

/** Followed artists plus the artists this account actually plays. */
function libraryArtists(ctx) {
  const seen = new Set();
  const out = [];
  for (const f of listFollows(ctx.user.id)) {
    const name = f.name?.trim();
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push({ key: `ar-${f.artistId}`, name, thumb: f.thumb ?? null, starred: f.since });
  }
  for (const a of topArtists(ctx.user.id, 200)) {
    const name = a.title?.trim();
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push({ key: `an-${b64(name)}`, name, thumb: a.thumb ?? null });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
}

function artistIndex(ctx, shape) {
  const groups = new Map();
  for (const a of libraryArtists(ctx)) {
    const first = a.name.normalize('NFKD')[0]?.toUpperCase() ?? '#';
    const letter = /[A-Z]/.test(first) ? first : '#';
    if (!groups.has(letter)) groups.set(letter, []);
    groups.get(letter).push(shape(a));
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a === '#' ? 1 : b === '#' ? -1 : a.localeCompare(b)))
    .map(([name, artist]) => ({ name, artist }));
}

/** Releases by the artists this account listens to (same feed as Browse → Albums). */
async function albumFeed(ctx) {
  const seeds = topArtists(ctx.user.id, 3).map((a) => a.title).filter(Boolean);
  if (!seeds.length) seeds.push('music');
  const results = await Promise.allSettled(seeds.map((seed) => (
    cached(`browse:albums:${seed}`, PAGE_TTL, () => searchAlbums(seed))
  )));
  const ok = results.filter((r) => r.status === 'fulfilled');
  if (!ok.length) throw results[0].reason;
  const seen = new Set();
  const out = [];
  for (const r of ok) {
    for (const item of r.value ?? []) {
      const entry = albumEntry(item, { ctx });
      if (!entry || seen.has(entry.id)) continue;
      seen.add(entry.id);
      out.push(entry);
    }
  }
  return out;
}

function libraryTracks(ctx) {
  const seen = new Set();
  const out = [];
  for (const t of [...listLikes(ctx.user.id), ...recentlyPlayed(ctx.user.id, 200)]) {
    if (!t?.videoId || seen.has(t.videoId)) continue;
    seen.add(t.videoId);
    out.push(t);
  }
  return out;
}

function shuffle(list) {
  for (let i = list.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

// ── playlists ──────────────────────────────────────────────────────────

const playlistIdOf = (raw) => {
  const m = PLAYLIST_ID.exec(String(raw ?? ''));
  return m ? Number(m[1]) : null;
};

function playlistOut(ctx, id) {
  const full = getPlaylist(ctx.user.id, id);
  if (!full) throw notFound('Playlist not found.');
  const tracks = full.tracks ?? [];
  const firstArt = full.artVideo ?? tracks[0]?.videoId ?? null;
  return {
    id: `pl-${full.id}`,
    name: full.title,
    comment: full.description ?? undefined,
    owner: ctx.user.name,
    public: false,
    songCount: tracks.length,
    duration: tracks.reduce((sum, t) => sum + (Number.isFinite(t.durationS) ? t.durationS : 0), 0),
    created: full.updatedAt,
    changed: full.updatedAt,
    coverArt: firstArt ? `v-${firstArt}` : undefined,
    entry: tracks.map((t) => song(t, ctx)),
  };
}

function addSongs(ctx, playlistId, ids) {
  for (const raw of ids) {
    if (!VIDEO_ID.test(raw)) continue;
    const known = getTrack(raw);
    addPlaylistItem(ctx.user.id, playlistId, known ? { ...known, videoId: raw } : { videoId: raw });
  }
}

function renamePlaylist(ctx, id, { name, comment }) {
  if (name == null && comment == null) return;
  const row = db.prepare('SELECT title, description FROM playlists WHERE id = ? AND user_id = ?').get(id, ctx.user.id);
  if (!row) return;
  db.prepare('UPDATE playlists SET title = ?, description = ?, updated_at = ? WHERE id = ? AND user_id = ?').run(
    name != null && name.trim() ? name.trim().slice(0, 200) : row.title,
    comment != null ? (comment.trim().slice(0, 1000) || null) : row.description,
    new Date().toISOString(), id, ctx.user.id,
  );
}

// ── the API ────────────────────────────────────────────────────────────

/**
 * Mount the OpenSubsonic API at /rest and the app-password settings routes
 * at /api/subsonic. `deps` is what this module needs from server.js and must
 * not reimplement: authorised audio serving, the image proxy, the search
 * budget, the sign-in lockout and the station cache.
 */
export function registerSubsonic(app, deps) {
  const {
    serveAudio, proxyImage, imgUpstream, imageHostAllowed, searchGroup, searchLimits,
    loginLockedFor, noteLoginFailure, clearLoginFailures, requireUser, invalidateStation,
    likePresent, stationTracks, stationEpoch, stationName,
    warmTrack, getPlayerState, savePlayerState, searchBudgetOk, stationBudgetOk,
  } = deps;
  artistLookupAllowed = (uid, name) => searchBudgetOk(uid, name);

  // ── the personal station ──────────────────────────────────────────────
  // Subsonic has no endless-radio primitive, so the station is offered where
  // clients already look: a playlist, an album at the top of Home, and the
  // random-songs feed. Each draw is three station pages (~70 tracks). It is
  // cached per station epoch, and a scrobble bumps the epoch, so opening it
  // again after listening gives a new draw: it never runs out.
  const STATION_ALBUM = 'sr-station';
  const STATION_PLAYLIST = 'pl-station';
  const stationCursors = new Map();
  const stationInFlight = new Map();
  const stationLast = new Map();
  const stationKey = (uid) => `subsonic:station:${uid}:${stationEpoch(uid)}`;
  // One date per draw: "now" on every call made the station jump around in
  // clients' Recent / Newest ordering.
  const stationBorn = new Map();
  const stationBornAt = (ctx) => {
    const k = stationKey(ctx.user.id);
    let v = stationBorn.get(k);
    if (!v) {
      v = new Date().toISOString();
      stationBorn.set(k, v);
      if (stationBorn.size > 1024) stationBorn.delete(stationBorn.keys().next().value);
    }
    return v;
  };

  function stationSongs(ctx) {
    const uid = ctx.user.id;
    const key = stationKey(uid);
    const hit = cacheGet(key);
    if (hit) return Promise.resolve(hit);
    if (stationInFlight.has(key)) return stationInFlight.get(key);
    // A scrobble bumps the epoch, so scrobble+getRandomSongs in a loop would
    // rebuild three station pages per iteration. Same budget as
    // /api/station/next (3 pages per draw); past it, the last draw is reused.
    const budget = [0, 1, 2].every(() => stationBudgetOk(uid));
    if (!budget) {
      const last = stationLast.get(uid);
      if (last) return Promise.resolve(last);
      return Promise.reject(new SubsonicError(GENERIC, 'The station is already loading. Try again in a minute.'));
    }
    const job = (async () => {
      const start = stationCursors.get(uid) ?? 0;
      stationCursors.delete(uid);
      stationCursors.set(uid, start + 9);
      if (stationCursors.size > 512) stationCursors.delete(stationCursors.keys().next().value);
      const pages = await Promise.allSettled([0, 3, 6].map((step, i) => (
        stationTracks(uid, { cursor: start + step, first: i === 0 })
      )));
      const ok = pages.filter((r) => r.status === 'fulfilled');
      if (!ok.length) throw pages[0].reason;
      const seen = new Set();
      const tracks = [];
      for (const r of ok) {
        for (const t of r.value ?? []) {
          if (!t?.videoId || seen.has(t.videoId)) continue;
          seen.add(t.videoId);
          tracks.push(t);
        }
      }
      transaction(() => { for (const t of tracks) upsertTrack(t); });
      // An empty draw (no listening history yet) is retried soon, not pinned.
      cacheSet(key, tracks, tracks.length ? PAGE_TTL : 60_000);
      if (tracks.length) {
        stationLast.delete(uid);
        stationLast.set(uid, tracks);
        if (stationLast.size > 256) stationLast.delete(stationLast.keys().next().value);
      }
      return tracks;
    })().finally(() => stationInFlight.delete(key));
    stationInFlight.set(key, job);
    return job;
  }

  const stationTitle = (ctx) => stationName(ctx.user.name);
  const stationCover = (ctx) => {
    const first = cacheGet(stationKey(ctx.user.id))?.[0]?.videoId;
    return first ? `v-${first}` : STATION_ALBUM;
  };
  const stationAlbumEntry = (ctx) => ({
    id: STATION_ALBUM, isDir: true, name: stationTitle(ctx), title: stationTitle(ctx),
    album: stationTitle(ctx), artist: 'Sonora', coverArt: stationCover(ctx),
    songCount: cacheGet(stationKey(ctx.user.id))?.length ?? 0,
    duration: (cacheGet(stationKey(ctx.user.id)) ?? [])
      .reduce((s, t) => s + (Number.isFinite(t.durationS) ? t.durationS : 0), 0),
    created: stationBornAt(ctx),
  });

  async function stationPlaylistOut(ctx) {
    const tracks = await stationSongs(ctx);
    const now = stationBornAt(ctx);
    return {
      id: STATION_PLAYLIST,
      name: stationTitle(ctx),
      comment: 'Your endless station. Reopen it after listening for a fresh draw.',
      owner: ctx.user.name,
      public: false,
      songCount: tracks.length,
      duration: tracks.reduce((sum, t) => sum + (Number.isFinite(t.durationS) ? t.durationS : 0), 0),
      created: now,
      changed: now,
      coverArt: tracks[0] ? `v-${tracks[0].videoId}` : undefined,
      entry: tracks.map((t) => song(t, ctx)),
    };
  }

  function authenticate(P, req) {
    // OpenSubsonic apiKeyAuthentication: the key is the app password.
    const apiKey = P.get('apiKey');
    if (apiKey !== null) {
      if (P.get('u') !== null || P.get('p') !== null || P.get('t') !== null) {
        throw new SubsonicError(43, 'Send either apiKey, or u with p or t, not both.');
      }
      const lockName = `apikey:${req.ip}`;
      if (loginLockedFor(lockName) > 0) {
        throw new SubsonicError(44, 'Too many failed attempts. Wait a few minutes and try again.');
      }
      const hit = sqlStmt('SELECT user_id AS uid FROM subsonic_items WHERE kind = ? AND item_id = ?')
        .get('apikey', sha256hex(apiKey));
      const row = hit ? getUser(hit.uid) : null;
      const rec = row && !row.disabled ? readAppPassword(row) : null;
      if (!rec || !safeEqual(rec.pw, String(apiKey))) {
        noteLoginFailure(lockName);
        throw new SubsonicError(44, 'Invalid API key. Use the Subsonic app password from Settings.');
      }
      clearLoginFailures(lockName);
      return { id: row.id, name: row.name, role: row.role };
    }
    const name = String(P.get('u') ?? '').trim().slice(0, 200);
    if (!name) throw missing('u');
    const token = P.get('t');
    const salt = P.get('s');
    const plain = P.get('p');
    if (!(token && salt) && plain === null) throw missing('p, or t and s');
    if (loginLockedFor(name) > 0) {
      throw new SubsonicError(BAD_CREDENTIALS, 'Too many failed attempts. Wait a few minutes and try again.');
    }
    const row = findUser(name);
    const rec = row && !row.disabled ? readAppPassword(row) : null;
    let ok = false;
    if (token && salt) {
      const want = crypto.createHash('md5').update(`${rec?.pw ?? ''}${salt}`, 'utf8').digest('hex');
      ok = safeEqual(want, String(token).toLowerCase()) && Boolean(rec);
    } else {
      let pass = String(plain);
      if (pass.startsWith('enc:')) {
        const hex = pass.slice(4);
        pass = /^(?:[0-9a-fA-F]{2})*$/.test(hex) ? Buffer.from(hex, 'hex').toString('utf8') : '';
      }
      ok = safeEqual(pass, rec?.pw ?? '\u0000') && Boolean(rec);
    }
    if (!ok) {
      noteLoginFailure(name);
      throw new SubsonicError(BAD_CREDENTIALS,
        'Wrong username or password. Use the Subsonic app password from Settings, not your sign-in passphrase.');
    }
    clearLoginFailures(name);
    // Passwords issued before API keys existed get their key row on first use.
    if (!itemGet(row.id, 'apikey', sha256hex(rec.pw))) {
      itemDelKind(row.id, 'apikey');
      itemPut(row.id, 'apikey', sha256hex(rec.pw), null);
    }
    return { id: row.id, name: row.name, role: row.role };
  }

  function warm(ctx, videoId, delayMs = 0) {
    const run = () => Promise.resolve().then(() => warmTrack(ctx.user.id, videoId)).catch(() => {});
    if (!delayMs) { run(); return; }
    const timer = setTimeout(run, delayMs);
    timer.unref?.();
  }

  /** An album or playlist was opened: remember its order, warm its start. */
  function afterOpen(ctx, album, songs = []) {
    const ids = songs.map((x) => x.id).filter((id) => VIDEO_ID.test(id));
    const entry = album && album.id !== STATION_ALBUM ? {
      id: album.id, isDir: true, name: album.name, title: album.title ?? album.name, album: album.name,
      artist: album.artist, artistId: album.artistId, coverArt: album.coverArt, year: album.year,
      songCount: album.songCount ?? ids.length, duration: album.duration ?? 0, created: album.created,
    } : null;
    ids.forEach((id, i) => rememberSong(id, { album: entry, next: ids.slice(i + 1, i + 3) }));
    // Cold tracks take ~15 s; the first two of what was just opened are what
    // the listener is about to press. The warm budget bounds the rest.
    for (const id of ids.slice(0, 2)) warm(ctx, id);
  }

  function recordAlbumPlay(uid, album) {
    itemPut(uid, 'albumplay', album.id, album, { bump: true });
    sqlStmt(`DELETE FROM subsonic_items WHERE user_id = ? AND kind = 'albumplay' AND item_id NOT IN (
      SELECT item_id FROM subsonic_items WHERE user_id = ? AND kind = 'albumplay'
      ORDER BY updated_at DESC LIMIT 500)`).run(uid, uid);
  }

  async function setAlbumStar(ctx, key, on) {
    const id = String(key ?? '');
    if (!/^(al|at|sr)-/.test(id)) return;
    if (!on) { itemDel(ctx.user.id, 'staralbum', id); return; }
    const { song: _songs, ...entry } = await albumView(ctx, id);
    itemPut(ctx.user.id, 'staralbum', id, { ...entry, isDir: true, title: entry.title ?? entry.name });
  }

  const starredAlbums = (ctx) => itemList(ctx.user.id, 'staralbum', 'created', 2000)
    .map((r) => ({ ...(parseVal(r) ?? {}), starred: r.createdAt }))
    .filter((a) => a.id && a.name);

  /** Starred YouTube Music playlists, listed with the account's own. */
  const savedPlaylists = (ctx) => starredAlbums(ctx)
    .filter((a) => /^al-(VL|PL)/.test(a.id))
    .map((a) => ({
      id: `pl-yt-${a.id.slice(3)}`, name: a.name, comment: 'Saved from YouTube Music',
      owner: ctx.user.name, public: false, songCount: a.songCount ?? 0, duration: a.duration ?? 0,
      created: a.starred, changed: a.starred, coverArt: a.coverArt,
    }));

  function setDislike(ctx, videoId, on) {
    if (!getTrack(videoId)) upsertTrack({ videoId });
    toggleDislike(ctx.user.id, videoId, on);
    invalidateStation(ctx.user.id);
  }

  function setLike(ctx, videoId, on) {
    if (Boolean(likePresent(ctx.user.id, videoId)) === on) return;
    if (!getTrack(videoId)) upsertTrack({ videoId });
    toggleLike(ctx.user.id, videoId, on);
    invalidateStation(ctx.user.id);
    recordPlay({ userId: ctx.user.id, videoId, kind: on ? 'like' : 'unlike', source: 'subsonic' });
  }

  async function setFollow(ctx, key, on) {
    const channelId = await resolveArtist(key, ctx.user.id);
    if (!on) { unfollowArtist(ctx.user.id, channelId); return; }
    const page = cacheGet(`artist:${channelId.toLowerCase()}`);
    followArtist(ctx.user.id, { artistId: channelId, name: page?.name ?? null, thumb: page?.thumb ?? null });
  }

  async function albumView(ctx, key) {
    const raw = String(key ?? '');
    if (raw === STATION_ALBUM) {
      const tracks = await stationSongs(ctx);
      const title = stationTitle(ctx);
      // The album's songs must name this album, or a client that lists an
      // album by its songs' album link (Amperfy) shows it empty.
      const songs = tracks.map((t, i) => song(t, ctx, { albumId: raw, album: title, track: i + 1 }));
      return {
        id: raw, name: title, title, artist: 'Sonora', coverArt: tracks[0] ? `v-${tracks[0].videoId}` : undefined,
        songCount: songs.length, duration: songs.reduce((s, x) => s + (x.duration ?? 0), 0),
        created: stationBornAt(ctx), starred: ctx.albumStarredAt(raw), song: songs,
      };
    }
    if (raw.startsWith('at-')) {
      const channelId = raw.slice(3);
      if (!CHANNEL_ID.test(channelId)) throw notFound('Album not found.');
      const page = await loadArtist(channelId);
      const artistId = `ar-${channelId}`;
      const title = `${page.name ?? 'Artist'} · Top songs`;
      const coverArt = artKey(page.thumb) ?? undefined;
      const songs = (page.songs ?? []).map((t, i) => song(t, ctx, {
        albumId: raw, album: title, track: i + 1, coverArt: coverArt ?? `v-${t.videoId}`,
      }));
      return {
        id: raw, name: title, artist: page.name ?? undefined, artistId, coverArt,
        songCount: songs.length, duration: songs.reduce((s, x) => s + (x.duration ?? 0), 0),
        created: created(null), starred: ctx.albumStarredAt(raw), song: songs,
      };
    }
    if (!raw.startsWith('al-') || !ALBUM_RAW.test(raw.slice(3))) throw notFound('Album not found.');
    const id = raw.slice(3);
    const page = await loadAlbum(id);
    const title = page.title ?? 'Album';
    const coverArt = artKey(page.thumb) ?? (page.tracks?.[0] ? `v-${page.tracks[0].videoId}` : undefined);
    const artistId = artistKey(page.authorId, page.author) ?? undefined;
    const year = yearOf(page.year);
    const songs = (page.tracks ?? []).map((t, i) => song(t, ctx, {
      albumId: raw, album: title, track: i + 1, year, coverArt,
    }));
    return {
      id: raw, name: title, title, artist: page.author ?? undefined, artistId, coverArt,
      songCount: songs.length, duration: songs.reduce((s, x) => s + (x.duration ?? 0), 0),
      year, created: created(page.year), starred: ctx.albumStarredAt(raw), song: songs,
    };
  }

  async function artistView(ctx, key) {
    const channelId = await resolveArtist(key, ctx.user.id);
    const page = await loadArtist(channelId);
    const id = String(key);
    const name = page.name ?? (id.startsWith('an-') ? unb64(id.slice(3)) : null) ?? 'Artist';
    const albums = [];
    if (page.songs?.length) {
      albums.push({
        id: `at-${channelId}`, parent: id, isDir: true, name: `${name} · Top songs`,
        title: `${name} · Top songs`, artist: name, artistId: id, coverArt: artKey(page.thumb) ?? undefined,
        songCount: page.songs.length, duration: page.songs.reduce((s, t) => s + (Number.isFinite(t.durationS) ? t.durationS : 0), 0),
        created: created(null),
      });
    }
    for (const r of [...(page.albums ?? []), ...(page.singles ?? [])]) {
      const entry = albumEntry(r, { artistName: name, artistId: id, ctx });
      if (entry) albums.push(entry);
    }
    return {
      id, name, coverArt: artKey(page.thumb) ?? undefined, artistImageUrl: page.thumb ?? undefined,
      albumCount: albums.length, starred: ctx.followedAt(channelId), album: albums,
    };
  }

  async function search(ctx, P) {
    const q = String(P.get('query') ?? '').trim().replace(/^"+|"+$/g, '').replace(/\*+$/, '').trim().slice(0, 200);
    const songCount = P.int('songCount', 20, 0, 500);
    const songOffset = P.int('songOffset', 0, 0, 100_000);
    const albumCount = P.int('albumCount', 20, 0, 500);
    const albumOffset = P.int('albumOffset', 0, 0, 100_000);
    const artistCount = P.int('artistCount', 20, 0, 500);
    const artistOffset = P.int('artistOffset', 0, 0, 100_000);

    // An empty query is how clients sync "everything": answer from the library.
    if (!q) {
      return {
        artist: libraryArtists(ctx).slice(artistOffset, artistOffset + artistCount).map(artistEntry),
        album: [],
        song: libraryTracks(ctx).slice(songOffset, songOffset + songCount).map((t) => song(t, ctx)),
      };
    }

    const uid = ctx.user.id;
    // A native client fires a search per artist it shows, so one browse can
    // spend the per-minute search budget, and YouTube refuses bursts outright
    // now and then. The last good answer for a query is kept for a day and
    // served when a fresh lookup fails, so a hiccup never blanks the screen.
    const lastKey = (type) => `subsonic:lastsearch:${type}:${q.normalize('NFKC').toLowerCase()}`;
    const shelf = (want, type, load) => (want
      ? searchGroup(type, q, uid, load).then(
        (r) => {
          const items = r.items ?? [];
          if (items.length) cacheSet(lastKey(type), items, 24 * 60 * 60_000);
          return items;
        },
        (err) => {
          const stale = cacheGet(lastKey(type));
          if (Array.isArray(stale) && stale.length) return stale;
          throw err;
        },
      )
      : Promise.resolve([]));
    const secondary = artistCount === 0 && albumCount === 0 && songCount > 0;
    if (secondary && !secondaryBurstOk(uid)) {
      const stale = cacheGet(lastKey('song'));
      return {
        artist: [], album: [],
        song: (Array.isArray(stale) ? stale : []).slice(songOffset, songOffset + songCount).map((t) => song(t, ctx)),
      };
    }
    const settled = await Promise.allSettled([
      shelf(songCount > 0, 'song', () => searchTracks(q, searchLimits.song)),
      shelf(albumCount > 0, 'album', () => searchAlbums(q, searchLimits.album)),
      shelf(artistCount > 0, 'artist', () => searchArtists(q, searchLimits.artist)),
      // Subsonic search has no playlist results, and clients' Playlists tabs
      // only filter the account's own playlists. YouTube Music playlists are
      // offered as albums instead (they open through the same album path).
      shelf(albumCount > 0, 'playlist', () => searchPlaylists(q, searchLimits.playlist)),
    ]);
    if (settled.every((r) => r.status === 'rejected')) throw settled[0].reason;
    const [songs, releases, artists, playlists] = settled.map((r) => (r.status === 'fulfilled' ? r.value : []));
    const albums = [...releases, ...playlists.map((p) => ({ ...p, year: null }))];
    transaction(() => { for (const t of songs) if (t?.videoId) upsertTrack(t); });
    return {
      artist: artists
        .map((a) => {
          const key = artistKey(a.id, a.title);
          return key && a.title ? artistEntry({
            key, name: a.title, thumb: a.thumb,
            starred: CHANNEL_ID.test(a.id ?? '') ? ctx.followedAt(a.id) : undefined,
          }) : null;
        })
        .filter(Boolean).slice(artistOffset, artistOffset + artistCount),
      album: albums.map((a) => albumEntry(a, { ctx })).filter(Boolean).slice(albumOffset, albumOffset + albumCount),
      song: songs.filter((t) => t?.videoId).slice(songOffset, songOffset + songCount).map((t) => song(t, ctx)),
    };
  }

  async function albumList(ctx, P) {
    const size = P.int('size', 10, 1, 500);
    const offset = P.int('offset', 0, 0, 100_000);
    const type = String(P.get('type') ?? '');
    if (!type) throw missing('type');
    if (type === 'byGenre') return [];
    if (type === 'starred') return starredAlbums(ctx).slice(offset, offset + size);
    if (type === 'recent' || type === 'frequent') {
      const played = itemList(ctx.user.id, 'albumplay', type)
        .map((r) => ({ ...(parseVal(r) ?? {}), starred: ctx.albumStarredAt(r.id) }))
        .filter((a) => a.id && a.name);
      if (played.length) return [stationAlbumEntry(ctx), ...played].slice(offset, offset + size);
    }
    let list = await albumFeed(ctx);
    if (type === 'random') list = shuffle([...list]);
    if (type === 'alphabeticalByName') list = [...list].sort((a, b) => a.name.localeCompare(b.name));
    if (type === 'alphabeticalByArtist') list = [...list].sort((a, b) => String(a.artist ?? '').localeCompare(String(b.artist ?? '')));
    if (type === 'newest' || type === 'byYear') list = [...list].sort((a, b) => (b.year ?? 0) - (a.year ?? 0));
    // The station leads every feed a client shows on its home screen.
    list = [stationAlbumEntry(ctx), ...list];
    return list.slice(offset, offset + size);
  }

  async function similar(ctx, P) {
    const id = String(P.get('id') ?? '');
    if (!id) throw missing('id');
    const count = P.int('count', 50, 1, 100);
    if (VIDEO_ID.test(id)) {
      const tracks = await cached(`subsonic:similar:${id}`, PAGE_TTL, async () => {
        const found = await upNext(id, 50);
        transaction(() => { for (const t of found) upsertTrack(t); });
        return found;
      });
      return tracks.filter((t) => t.videoId !== id).slice(0, count).map((t) => song(t, ctx));
    }
    const page = await loadArtist(await resolveArtist(id, ctx.user.id));
    return (page.songs ?? []).slice(0, count).map((t) => song(t, ctx));
  }

  const starredSongs = (ctx) => listLikes(ctx.user.id).map((t) => song(t, ctx));
  const starredArtists = (ctx) => listFollows(ctx.user.id)
    .filter((f) => f.name)
    .map((f) => artistEntry({ key: `ar-${f.artistId}`, name: f.name, thumb: f.thumb, starred: f.since }));

  const userView = (ctx) => ({
    username: ctx.user.name,
    email: '',
    scrobblingEnabled: true,
    adminRole: ctx.user.role === 'admin',
    settingsRole: false,
    downloadRole: true,
    uploadRole: false,
    playlistRole: true,
    coverArtRole: true,
    commentRole: false,
    podcastRole: false,
    streamRole: true,
    jukeboxRole: false,
    shareRole: false,
    videoConversionRole: false,
    folder: [1],
  });

  // Methods answered with a Subsonic envelope.
  const handlers = {
    ping: () => ({}),
    getLicense: () => ({ license: { valid: true, email: '', licenseExpires: '2099-12-31T00:00:00.000Z' } }),
    getOpenSubsonicExtensions: () => ({
      openSubsonicExtensions: [
        { name: 'formPost', versions: [1] },
        { name: 'songLyrics', versions: [1] },
        { name: 'apiKeyAuthentication', versions: [1] },
      ],
    }),
    getMusicFolders: () => ({ musicFolders: { musicFolder: [{ id: 1, name: 'Sonora' }] } }),
    getScanStatus: (ctx) => ({ scanStatus: { scanning: false, count: listLikes(ctx.user.id).length } }),
    startScan: (ctx) => ({ scanStatus: { scanning: false, count: listLikes(ctx.user.id).length } }),
    getUser: (ctx, P) => {
      const name = P.get('username');
      if (name && name !== ctx.user.name) throw new SubsonicError(FORBIDDEN, 'You can only read your own account.');
      return { user: userView(ctx) };
    },
    getUsers: (ctx) => ({ users: { user: [userView(ctx)] } }),

    getArtists: (ctx) => ({ artists: { ignoredArticles: '', index: artistIndex(ctx, artistEntry) } }),
    getIndexes: (ctx) => ({
      indexes: {
        lastModified: Date.now(),
        ignoredArticles: '',
        index: artistIndex(ctx, (a) => ({ id: a.key, name: a.name, albumCount: knownAlbumCount(a.key), starred: a.starred ?? undefined })),
      },
    }),
    getArtist: async (ctx, P) => {
      const id = P.get('id');
      if (!id) throw missing('id');
      return { artist: await artistView(ctx, id) };
    },
    getAlbum: async (ctx, P) => {
      const id = P.get('id');
      if (!id) throw missing('id');
      const album = await albumView(ctx, id);
      afterOpen(ctx, album, album.song);
      return { album };
    },
    getMusicDirectory: async (ctx, P) => {
      const id = String(P.get('id') ?? '');
      if (!id) throw missing('id');
      if (id.startsWith('ar-') || id.startsWith('an-')) {
        const a = await artistView(ctx, id);
        return { directory: { id: a.id, name: a.name, starred: a.starred, child: a.album } };
      }
      const album = await albumView(ctx, id);
      afterOpen(ctx, album, album.song);
      return {
        directory: {
          id: album.id, name: album.name, parent: album.artistId, child: album.song,
        },
      };
    },
    getSong: (ctx, P) => {
      const id = String(P.get('id') ?? '');
      if (!VIDEO_ID.test(id)) throw notFound('Song not found.');
      const t = getTrack(id);
      if (!t) throw notFound('Song not found.');
      return { song: song(t, ctx) };
    },
    getArtistInfo: async (ctx, P) => ({ artistInfo: await artistInfo(ctx, P) }),
    getArtistInfo2: async (ctx, P) => ({ artistInfo2: await artistInfo(ctx, P) }),
    getAlbumInfo: () => ({ albumInfo: {} }),
    getAlbumInfo2: () => ({ albumInfo: {} }),
    getGenres: () => ({ genres: {} }),

    getAlbumList: async (ctx, P) => ({ albumList: { album: await albumList(ctx, P) } }),
    getAlbumList2: async (ctx, P) => ({ albumList2: { album: await albumList(ctx, P) } }),
    getRandomSongs: async (ctx, P) => {
      const size = P.int('size', 10, 1, 500);
      let pool = [];
      try { pool = await stationSongs(ctx); } catch { pool = []; }
      if (!pool.length) pool = libraryTracks(ctx);
      return { randomSongs: { song: shuffle([...pool]).slice(0, size).map((t) => song(t, ctx)) } };
    },
    getSongsByGenre: () => ({ songsByGenre: {} }),
    getStarred: (ctx) => ({ starred: { artist: starredArtists(ctx), album: starredAlbums(ctx), song: starredSongs(ctx) } }),
    getStarred2: (ctx) => ({ starred2: { artist: starredArtists(ctx), album: starredAlbums(ctx), song: starredSongs(ctx) } }),
    getTopSongs: async (ctx, P) => {
      const name = String(P.get('artist') ?? '').trim();
      if (!name) throw missing('artist');
      const count = P.int('count', 50, 1, 100);
      const page = await loadArtist(await resolveArtist(`an-${b64(name)}`, ctx.user.id));
      return { topSongs: { song: (page.songs ?? []).slice(0, count).map((t) => song(t, ctx)) } };
    },
    getSimilarSongs: async (ctx, P) => ({ similarSongs: { song: await similar(ctx, P) } }),
    getSimilarSongs2: async (ctx, P) => ({ similarSongs2: { song: await similar(ctx, P) } }),
    getNowPlaying: () => ({ nowPlaying: {} }),

    search2: async (ctx, P) => ({ searchResult2: await search(ctx, P) }),
    search3: async (ctx, P) => ({ searchResult3: await search(ctx, P) }),

    getPlaylists: (ctx) => ({
      playlists: {
        playlist: [{
          id: STATION_PLAYLIST,
          name: stationTitle(ctx),
          comment: 'Your endless station. Reopen it after listening for a fresh draw.',
          owner: ctx.user.name,
          public: false,
          songCount: cacheGet(stationKey(ctx.user.id))?.length ?? 70,
          duration: 0,
          created: stationBornAt(ctx),
          changed: stationBornAt(ctx),
          coverArt: stationCover(ctx),
        }, ...listPlaylists(ctx.user.id).map((p) => ({
          id: `pl-${p.id}`,
          name: p.title,
          comment: p.description ?? undefined,
          owner: ctx.user.name,
          public: false,
          songCount: p.trackCount ?? 0,
          duration: 0,
          created: p.updatedAt,
          changed: p.updatedAt,
          coverArt: `pl-${p.id}`,
        })), ...savedPlaylists(ctx)],
      },
    }),
    getPlaylist: async (ctx, P) => {
      const raw = String(P.get('id') ?? '');
      let playlist;
      if (raw === STATION_PLAYLIST) {
        playlist = await stationPlaylistOut(ctx);
      } else if (raw.startsWith('pl-yt-')) {
        if (!ALBUM_RAW.test(raw.slice(6))) throw notFound('Playlist not found.');
        const a = await albumView(ctx, `al-${raw.slice(6)}`);
        const at = ctx.albumStarredAt(`al-${raw.slice(6)}`) ?? a.created;
        playlist = {
          id: raw, name: a.name, comment: 'Saved from YouTube Music', owner: ctx.user.name, public: false,
          songCount: a.songCount, duration: a.duration, created: at, changed: at, coverArt: a.coverArt, entry: a.song,
        };
      } else {
        const id = playlistIdOf(raw);
        if (id === null) throw notFound('Playlist not found.');
        playlist = playlistOut(ctx, id);
      }
      afterOpen(ctx, null, playlist.entry ?? []);
      return { playlist };
    },
    createPlaylist: (ctx, P) => {
      const songIds = P.all('songId');
      const existing = playlistIdOf(P.get('playlistId'));
      if (existing !== null) {
        const current = getPlaylist(ctx.user.id, existing);
        if (!current) throw notFound('Playlist not found.');
        for (const t of current.tracks ?? []) removePlaylistItem(ctx.user.id, existing, t.videoId);
        addSongs(ctx, existing, songIds);
        renamePlaylist(ctx, existing, { name: P.get('name') });
        return { playlist: playlistOut(ctx, existing) };
      }
      const name = String(P.get('name') ?? '').trim().slice(0, 200);
      if (!name) throw missing('name');
      const id = createPlaylist(ctx.user.id, { title: name });
      addSongs(ctx, id, songIds);
      return { playlist: playlistOut(ctx, id) };
    },
    updatePlaylist: (ctx, P) => {
      if (P.get('playlistId') === STATION_PLAYLIST || String(P.get('playlistId') ?? '').startsWith('pl-yt-')) throw new SubsonicError(FORBIDDEN, 'The station is generated and cannot be edited.');
      const id = playlistIdOf(P.get('playlistId'));
      if (id === null) throw missing('playlistId');
      const current = getPlaylist(ctx.user.id, id);
      if (!current) throw notFound('Playlist not found.');
      // Indexes refer to the order before this call, so resolve them first.
      const order = (current.tracks ?? []).map((t) => t.videoId);
      const drop = P.all('songIndexToRemove')
        .map(Number).filter((i) => Number.isInteger(i) && i >= 0 && i < order.length)
        .map((i) => order[i]);
      for (const videoId of new Set(drop)) removePlaylistItem(ctx.user.id, id, videoId);
      addSongs(ctx, id, P.all('songIdToAdd'));
      renamePlaylist(ctx, id, { name: P.get('name'), comment: P.get('comment') });
      return {};
    },
    deletePlaylist: (ctx, P) => {
      if (P.get('id') === STATION_PLAYLIST) throw new SubsonicError(FORBIDDEN, 'The station cannot be deleted.');
      if (String(P.get('id') ?? '').startsWith('pl-yt-')) {
        itemDel(ctx.user.id, 'staralbum', `al-${String(P.get('id')).slice(6)}`);
        return {};
      }
      const id = playlistIdOf(P.get('id'));
      if (id === null || !deletePlaylist(ctx.user.id, id)) throw notFound('Playlist not found.');
      return {};
    },

    star: async (ctx, P) => {
      for (const id of P.all('id')) {
        if (VIDEO_ID.test(id)) setLike(ctx, id, true);
        else if (/^a[rn]-/.test(id)) await setFollow(ctx, id, true);
        else if (/^(al|at|sr)-/.test(id)) await setAlbumStar(ctx, id, true);
      }
      for (const id of P.all('albumId')) await setAlbumStar(ctx, id, true);
      for (const id of P.all('artistId')) await setFollow(ctx, id, true);
      return {};
    },
    unstar: async (ctx, P) => {
      for (const id of P.all('id')) {
        if (VIDEO_ID.test(id)) setLike(ctx, id, false);
        else if (/^a[rn]-/.test(id)) await setFollow(ctx, id, false);
        else if (/^(al|at|sr)-/.test(id)) await setAlbumStar(ctx, id, false);
      }
      for (const id of P.all('albumId')) await setAlbumStar(ctx, id, false);
      for (const id of P.all('artistId')) await setFollow(ctx, id, false);
      return {};
    },
    setRating: (ctx, P) => {
      const id = String(P.get('id') ?? '');
      if (!id) throw missing('id');
      const rating = P.int('rating', -1, -1, 5);
      if (rating < 0) throw missing('rating');
      const uid = ctx.user.id;
      const prev = Number(parseVal(itemGet(uid, 'rating', id))) || 0;
      if (rating === 0) itemDel(uid, 'rating', id);
      else itemPut(uid, 'rating', id, rating);
      // Songs: 4-5 stars is a like, 1 star is "less like this"; clearing or
      // a middling rating withdraws whatever the old rating had set.
      if (VIDEO_ID.test(id)) {
        if (rating >= 4) setLike(ctx, id, true);
        else if (rating === 1) setDislike(ctx, id, true);
        else {
          if (prev >= 4) setLike(ctx, id, false);
          if (prev === 1) setDislike(ctx, id, false);
        }
      }
      return {};
    },
    scrobble: (ctx, P) => {
      const ids = P.all('id').filter((id) => VIDEO_ID.test(id));
      if (!P.all('id').length) throw missing('id');
      const submission = P.bool('submission', true);
      for (const videoId of ids) {
        if (!getTrack(videoId)) upsertTrack({ videoId });
        recordPlay({ userId: ctx.user.id, videoId, kind: submission ? 'complete' : 'start', source: 'subsonic' });
        const known = songContext.get(videoId);
        if (submission && known?.album?.id) recordAlbumPlay(ctx.user.id, known.album);
        if (!submission) for (const next of known?.next ?? []) warm(ctx, next, 2000);
      }
      if (submission && ids.length) invalidateStation(ctx.user.id);
      return {};
    },

    getLyrics: async (ctx, P) => {
      const artist = String(P.get('artist') ?? '').trim();
      const title = String(P.get('title') ?? '').trim();
      if (!title) return { lyrics: {} };
      const row = db.prepare(`
        SELECT video_id AS videoId FROM tracks WHERE title = ? COLLATE NOCASE
        ORDER BY (channel LIKE ?) DESC, last_seen DESC LIMIT 1
      `).get(title, `%${artist}%`);
      if (!row) return { lyrics: { artist, title } };
      const text = await lyricsFor(row.videoId);
      return { lyrics: { artist, title, value: text ?? undefined } };
    },
    getLyricsBySongId: async (ctx, P) => {
      const id = String(P.get('id') ?? '');
      if (!VIDEO_ID.test(id)) throw missing('id');
      const text = await lyricsFor(id);
      const t = getTrack(id);
      return {
        lyricsList: {
          structuredLyrics: text ? [{
            displayArtist: t?.channel ?? undefined,
            displayTitle: t?.title ?? undefined,
            lang: 'und',
            synced: false,
            offset: 0,
            line: text.split(/\r?\n/).map((value) => ({ value })),
          }] : [],
        },
      };
    },

    // The PWA's saved playhead (/api/now) is the queue: what is playing on the
    // desktop resumes on the phone, and the other way round.
    getPlayQueue: (ctx) => {
      const st = getPlayerState(ctx.user.id);
      const tracks = Array.isArray(st?.tracks)
        ? st.tracks.filter((t) => VIDEO_ID.test(String(t?.videoId ?? ''))) : [];
      if (!tracks.length) return {};
      const idx = Math.min(Math.max(0, Number(st.index) || 0), tracks.length - 1);
      return {
        playQueue: {
          current: tracks[idx].videoId,
          position: Math.max(0, Number(st.positionMs) || 0),
          username: ctx.user.name,
          changed: new Date(st.updatedAt || Date.now()).toISOString(),
          changedBy: st.deviceName || 'sonora',
          entry: tracks.map((t) => song({ ...(getTrack(t.videoId) ?? {}), ...t }, ctx)),
        },
      };
    },
    savePlayQueue: (ctx, P) => {
      const ids = P.all('id').filter((id) => VIDEO_ID.test(id));
      // No ids means "clear" in the spec; refusing to wipe the desktop's queue
      // because a phone app started empty is the safer reading.
      if (!ids.length) return {};
      let index = Math.max(0, ids.indexOf(String(P.get('current') ?? '')));
      // The PWA keeps a 60-track window; keep the one around what is playing.
      const start = Math.max(0, Math.min(index - 10, ids.length - 60));
      index -= start;
      const tracks = ids.slice(start, start + 60).map((videoId) => {
        const t = getTrack(videoId);
        return {
          videoId,
          title: String(t?.title ?? '').slice(0, 300),
          channel: String(t?.channel ?? '').slice(0, 200),
          thumb: String(t?.thumb ?? '').slice(0, 500),
          durationS: Number.isFinite(t?.durationS) ? t.durationS : null,
        };
      });
      const prev = getPlayerState(ctx.user.id);
      const now = Math.max(Date.now(), (prev?.updatedAt ?? 0) + 1);
      // No deviceId: a native app must never make the desktop's next save
      // answer 409; last write wins, as for a legacy client.
      savePlayerState(ctx.user.id, {
        tracks, index, positionMs: P.int('position', 0, 0, Number.MAX_SAFE_INTEGER),
        source: 'subsonic', station: false, deviceId: null,
        deviceName: String(P.get('c') ?? 'Subsonic app').slice(0, 40), playing: false,
        clientSavedAt: null, clientSaveSeq: null, updatedAt: now,
      }, now);
      return {};
    },
    getBookmarks: (ctx) => ({
      bookmarks: {
        bookmark: itemList(ctx.user.id, 'bookmark').map((r) => {
          const t = getTrack(r.id);
          const v = parseVal(r) ?? {};
          return t ? {
            position: Number(v.position) || 0, username: ctx.user.name, comment: v.comment ?? undefined,
            created: r.createdAt, changed: r.updatedAt, entry: song({ ...t, videoId: r.id }, ctx),
          } : null;
        }).filter(Boolean),
      },
    }),
    createBookmark: (ctx, P) => {
      const id = String(P.get('id') ?? '');
      if (!VIDEO_ID.test(id)) throw missing('id');
      if (!getTrack(id)) upsertTrack({ videoId: id });
      itemPut(ctx.user.id, 'bookmark', id, {
        position: P.int('position', 0, 0, Number.MAX_SAFE_INTEGER),
        comment: P.get('comment')?.slice(0, 500) ?? null,
      });
      return {};
    },
    deleteBookmark: (ctx, P) => {
      const id = String(P.get('id') ?? '');
      if (!id) throw missing('id');
      itemDel(ctx.user.id, 'bookmark', id);
      return {};
    },
    getPodcasts: () => ({ podcasts: {} }),
    getNewestPodcasts: () => ({ newestPodcasts: {} }),
    getInternetRadioStations: () => ({ internetRadioStations: {} }),
    getShares: () => ({ shares: {} }),
    getChatMessages: () => ({ chatMessages: {} }),
    getVideos: () => ({ videos: {} }),
  };

  async function artistInfo(ctx, P) {
    const id = P.get('id');
    if (!id) throw missing('id');
    const page = await loadArtist(await resolveArtist(id, ctx.user.id));
    const count = P.int('count', 20, 0, 50);
    return {
      biography: page.description ?? undefined,
      smallImageUrl: page.thumb ?? undefined,
      mediumImageUrl: page.thumb ?? undefined,
      largeImageUrl: page.thumb ?? undefined,
      similarArtist: (page.adjacent ?? []).slice(0, count).map((a) => artistEntry({
        key: `ar-${a.id}`, name: a.name, thumb: a.thumb, starred: ctx.followedAt(a.id),
      })),
    };
  }

  // Methods answered with a body other than the envelope (audio, images).
  const raw = {
    async stream(ctx, P, req, reply) {
      const id = String(P.get('id') ?? '');
      if (!VIDEO_ID.test(id)) throw notFound('Song not found.');
      // serveAudio charges cold downloads to req.user's budget.
      req.user = { id: ctx.user.id, name: ctx.user.name, role: ctx.user.role };
      if (req.method === 'GET' && !/^bytes=[1-9]/.test(String(req.headers.range ?? ''))) {
        for (const next of songContext.get(id)?.next ?? []) warm(ctx, next, 3000);
      }
      return serveAudio(req, reply, id, { standardRanges: true });
    },
    download(ctx, P, req, reply) {
      return raw.stream(ctx, P, req, reply);
    },
    async getCoverArt(ctx, P, req, reply) {
      let id = String(P.get('id') ?? '');
      const size = P.int('size', 0, 0, 2000);
      if (VIDEO_ID.test(id)) id = `v-${id}`;
      if (id === STATION_ALBUM || id === STATION_PLAYLIST) {
        // Only an already-built draw: cover art must never start a station build.
        const first = cacheGet(stationKey(ctx.user.id))?.[0]?.videoId;
        if (!first) return reply.code(404).header('cache-control', 'no-store').send();
        id = `v-${first}`;
      }
      const pl = playlistIdOf(id);
      if (pl !== null) {
        const full = getPlaylist(ctx.user.id, pl);
        const first = full?.artVideo ?? full?.tracks?.[0]?.videoId;
        if (!first) return reply.code(404).header('cache-control', 'no-store').send();
        id = `v-${first}`;
      }
      if (id.startsWith('al-') || id.startsWith('at-')) {
        // Only what is already cached: cover art must never cost an upstream page.
        const page = id.startsWith('al-')
          ? cacheGet(`album:${id.slice(3)}`)
          : cacheGet(`artist:${id.slice(3).toLowerCase()}`);
        const thumb = page?.thumb;
        const firstTrack = page?.tracks?.[0]?.videoId ?? page?.songs?.[0]?.videoId;
        if (thumb) id = `u-${b64(thumb)}`;
        else if (firstTrack) id = `v-${firstTrack}`;
      }
      if (id.startsWith('v-') && VIDEO_ID.test(id.slice(2))) {
        const videoId = id.slice(2);
        const base = `${imgUpstream}/vi/${videoId}`;
        if (size > 320) {
          return proxyImage(`v:${videoId}:hi`, `${base}/maxresdefault.jpg`, reply,
            [`${base}/hq720.jpg`, `${base}/mqdefault.jpg`]);
        }
        return proxyImage(`v:${videoId}`, `${base}/mqdefault.jpg`, reply, [`${base}/hqdefault.jpg`]);
      }
      if (id.startsWith('u-')) {
        let u;
        try { u = new URL(unb64(id.slice(2)) ?? ''); } catch { u = null; }
        if (!u || u.protocol !== 'https:' || (u.port && u.port !== '443') || !imageHostAllowed(u.hostname)) {
          return reply.code(404).header('cache-control', 'no-store').send();
        }
        // Google's image CDN encodes the size in the URL; ask for one that fits
        // a phone's full-screen artwork instead of the 60–120 px list thumbnail.
        const px = Math.min(1200, size || 600);
        let href = u.href;
        if (/=w\d+-h\d+/.test(href)) href = href.replace(/=w\d+-h\d+/, `=w${px}-h${px}`);
        else if (/=s\d+/.test(href)) href = href.replace(/=s\d+/, `=s${px}`);
        return proxyImage(`u:${href}`, href, reply);
      }
      return reply.code(404).header('cache-control', 'no-store').send();
    },
  };

  const NO_AUTH = new Set(['getOpenSubsonicExtensions']);

  async function handle(req, reply) {
    const P = paramsOf(req);
    const method = String(req.params.method ?? '').replace(/\.view$/i, '');
    try {
      if (NO_AUTH.has(method)) return respond(reply, P, await handlers[method]());
      const user = authenticate(P, req);
      const ctx = context(user);
      if (Object.hasOwn(raw, method)) return await raw[method](ctx, P, req, reply);
      if (!Object.hasOwn(handlers, method)) {
        throw new SubsonicError(GENERIC, `Unsupported method: ${method.slice(0, 64)}`);
      }
      return respond(reply, P, await handlers[method](ctx, P, req));
    } catch (err) {
      if (reply.sent) return undefined;
      let failure = err;
      if (!(err instanceof SubsonicError)) {
        req.log.warn({ method, err: err?.message }, 'subsonic call failed');
        failure = new SubsonicError(GENERIC, err?.code === 'SEARCH_RATE_LIMITED'
          ? 'Too many different searches at once. Wait a minute and try again.'
          : 'YouTube Music could not be reached for that. Try again shortly.');
      }
      return respond(reply, P, null, { code: failure.subsonicCode, message: failure.message });
    }
  }

  // Encapsulated so the form parser (OpenSubsonic `formPost`) applies to /rest
  // only; every /api route keeps its JSON-only body rule.
  app.register(async (rest) => {
    rest.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
      const out = Object.create(null);
      for (const [k, v] of new URLSearchParams(body)) (out[k] ??= []).push(v);
      done(null, out);
    });
    rest.route({
      method: ['GET', 'POST'],
      url: '/rest/:method',
      // The global limiter exempts every non-/api path (the PWA shell), and a
      // route's settings are merged over the global ones, so the allowlist has
      // to be cleared explicitly or /rest would have no limit at all. Audio
      // ranges ride this route, hence the same ceiling as /api/stream.
      config: { rateLimit: { max: 6000, timeWindow: '1 minute', allowList: null } },
      handler: handle,
    });
  });

  // ── settings: the app password ───────────────────────────────────────
  app.get('/api/subsonic', async (req, reply) => {
    const user = requireUser(req, reply);
    if (!user) return undefined;
    const rec = readAppPassword(getUser(user.id));
    return { enabled: Boolean(rec), username: user.name, createdAt: rec?.at ?? null, path: '/rest' };
  });

  app.post('/api/subsonic/password', {
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const user = requireUser(req, reply);
    if (!user) return undefined;
    const row = getUser(user.id);
    if (!row) return reply.code(401).send({ error: 'Not signed in.' });
    const issued = issueAppPassword(row);
    recordAudit({ actorId: user.id, actorName: user.name, action: 'subsonic.password' });
    return { username: user.name, password: issued.password, createdAt: issued.createdAt };
  });

  app.delete('/api/subsonic/password', async (req, reply) => {
    const user = requireUser(req, reply);
    if (!user) return undefined;
    revokeAppPassword(user.id);
    recordAudit({ actorId: user.id, actorName: user.name, action: 'subsonic.revoke' });
    return { enabled: false };
  });
}

/** Strip Subsonic credentials from a logged URL. */
export function redactSubsonicUrl(url) {
  const s = String(url ?? '');
  if (!s.includes('?')) return s;
  let parsed;
  try { parsed = new URL(s, 'http://local'); } catch { return s.split('?')[0] + '?***'; }
  let pathname;
  try { pathname = decodeURIComponent(parsed.pathname); } catch { return s.split('?')[0] + '?***'; }
  // Decided on the decoded path: /%72est/ping and absolute-form targets route
  // here too. Parameters are rebuilt from the parsed (decoded) names, so a
  // percent-encoded %70=… is redacted like p=….
  if (!pathname.startsWith('/rest/')) return s;
  const SECRET = new Set(['p', 't', 's', 'apiKey']);
  const parts = [];
  for (const [k, v] of parsed.searchParams) parts.push(`${encodeURIComponent(k)}=${SECRET.has(k) ? '***' : encodeURIComponent(v)}`);
  return `${pathname}?${parts.join('&')}`;
}
