import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { freePort } from './helpers/cdp.js';

// OpenSubsonic (/rest) regression tests for the response shapes native players
// (Amperfy, Arpeggi) parse strictly. Boots the real server like library.test.js,
// but everything here runs offline: scrobble makes songs known, and the audio
// cache is seeded with local files, so no call needs YouTube. The station draw
// needs YouTube once an account has history with *titled* tracks; the tracks
// created here never gain titles offline, so the station stays empty and every
// station-backed answer falls back to the library (an empty station is fine).

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TMP = fileURLToPath(new URL('./.tmp', import.meta.url));
const RUN = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
const DB = path.join(TMP, `subsonic-${RUN}.db`);
const AUDIO = path.join(TMP, `subsonic-audio-${RUN}`);

const USER = 'admin';
const PASSPHRASE = 'hunter2hunter2';
const SALT = 's4ltT3st9x7';
const BAD_API_KEY = 'wrong-api-key-123';
// Valid 11-character base64url video ids.
const SONG_A = 'dQw4w9WgXcQ';
const SONG_B = 'abcDEF12345';
const SONG_C = 'xyzXYZ67890';
// Larger than the 1 MiB chunk /api/stream clamps to, so the cap is visible.
const A_BYTES = 1_500_000;
const SMALL_BYTES = 4096;

let PORT = 0;
let BASE = '';
let proc;
let cookie = '';
let appPassword = '';
let tokenUsed = '';
let encHexUsed = '';
const logs = [];

// ── required-field shape checks ─────────────────────────────────────────
// Strict JSON clients drop a whole response when one required field is
// missing or null, so every object under these keys is validated on every
// JSON response, not just the ones a test happens to look at.

const SHAPES = {
  song: [['id', 'string'], ['isDir', 'boolean'], ['title', 'string'], ['size', 'positive']],
  entry: [['id', 'string'], ['isDir', 'boolean'], ['title', 'string'], ['size', 'positive']],
  child: [['id', 'string'], ['isDir', 'boolean'], ['title', 'string'], ['size', 'positive']],
  album: [['id', 'string'], ['name', 'string'], ['songCount', 'count'], ['duration', 'count'], ['created', 'string']],
  artist: [['id', 'string'], ['name', 'string'], ['albumCount', 'count']],
  playlist: [['id', 'string'], ['name', 'string'], ['songCount', 'count'], ['duration', 'count'],
    ['created', 'string'], ['changed', 'string']],
};

function checkField(value, kind, where) {
  if (kind === 'string') {
    assert.ok(typeof value === 'string' && value.length > 0,
      `${where} must be a non-empty string, got ${JSON.stringify(value)}`);
  } else if (kind === 'boolean') {
    assert.equal(typeof value, 'boolean', `${where} must be a boolean, got ${JSON.stringify(value)}`);
  } else if (kind === 'positive') {
    assert.ok(typeof value === 'number' && Number.isFinite(value) && value > 0,
      `${where} must be a positive number, got ${JSON.stringify(value)}`);
  } else if (kind === 'count') {
    assert.ok(typeof value === 'number' && Number.isFinite(value) && value >= 0,
      `${where} must be a non-negative number, got ${JSON.stringify(value)}`);
  }
}

// Walks a whole response. A shape key holding a string (a song's "album"/"artist"
// name reference) is not an entity and is skipped; an object or array of objects
// under a shape key is validated field by field, then walked into for nesting
// (a playlist's entry songs, a bookmark's entry, ...).
function checkShapes(node, where = '$') {
  if (Array.isArray(node)) {
    node.forEach((v, i) => checkShapes(v, `${where}[${i}]`));
    return;
  }
  if (!node || typeof node !== 'object') return;
  for (const [key, value] of Object.entries(node)) {
    const shape = SHAPES[key];
    if (shape && value !== null && typeof value === 'object') {
      const items = Array.isArray(value) ? value : [value];
      items.forEach((item, i) => {
        const at = `${where}.${key}${Array.isArray(value) ? `[${i}]` : ''}`;
        assert.ok(item && typeof item === 'object' && !Array.isArray(item), `${at} must be an object`);
        for (const [field, kind] of shape) {
          assert.ok(field in item, `${at}.${field} is missing`);
          checkField(item[field], kind, `${at}.${field}`);
        }
      });
    }
    checkShapes(value, `${where}.${key}`);
  }
}

// ── helpers ─────────────────────────────────────────────────────────────

const jfetch = async (pathName, opts = {}) => {
  const res = await fetch(BASE + pathName, {
    ...opts,
    headers: {
      ...(opts.body ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
      ...opts.headers,
    },
  });
  const sc = res.headers.getSetCookie?.()[0];
  if (sc) cookie = sc.split(';')[0];
  const isJson = res.headers.get('content-type')?.includes('json');
  return { res, body: isJson ? await res.json() : null };
};

const qs = (params) => {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    for (const x of [].concat(v)) sp.append(k, String(x));
  }
  return sp.toString();
};

const md5 = (s) => crypto.createHash('md5').update(s, 'utf8').digest('hex');

function authParams(mode) {
  if (mode === 'none') return {};
  if (mode === 'apikey') return { apiKey: appPassword };
  if (mode === 'token') return { u: USER, t: md5(`${appPassword}${SALT}`), s: SALT };
  return { u: USER, p: appPassword };
}

async function restRaw(method, params = {}, {
  httpMethod = 'GET', auth = 'password', form = null, headers = {},
} = {}) {
  const url = `${BASE}/rest/${method}?${qs({ f: 'json', ...authParams(auth), ...params })}`;
  if (form) {
    return fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
      body: qs(form),
    });
  }
  return fetch(url, { method: httpMethod, headers });
}

// Every /rest JSON answer: HTTP 200, f=json envelope, shape walk.
async function subsonic(method, params, opts) {
  const res = await restRaw(method, params, opts);
  assert.equal(res.status, 200, `${method} must answer HTTP 200 (Subsonic errors ride in the body)`);
  assert.match(res.headers.get('content-type') ?? '', /json/, `${method} with f=json must answer JSON`);
  const body = await res.json();
  const sr = body?.['subsonic-response'];
  assert.ok(sr && typeof sr === 'object', `${method} must wrap the payload in "subsonic-response"`);
  checkShapes(sr, method);
  return sr;
}

async function ok(method, params, opts) {
  const sr = await subsonic(method, params, opts);
  assert.equal(sr.status, 'ok', `${method} should succeed, got ${JSON.stringify(sr.error)}`);
  return sr;
}

async function fail(method, params, code, opts) {
  const sr = await subsonic(method, params, opts);
  assert.equal(sr.status, 'failed', `${method} should fail`);
  assert.equal(sr.error?.code, code,
    `${method} should answer error code ${code}, got ${JSON.stringify(sr.error)}`);
  return sr;
}

// cachedAudio() accepts a regular file over MIN_AUDIO_BYTES (1024) whose first
// 32 bytes contain an 'ftyp' box; that is enough for the cache to serve the
// track offline and for realSize() to report its true byte count.
function writeFakeM4a(file, size) {
  const buf = Buffer.alloc(size);
  buf.writeUInt32BE(32, 0);
  buf.write('ftyp', 4, 'latin1');
  buf.write('M4A ', 8, 'latin1');
  buf.write('M4A mp42isom', 16, 'latin1');
  fs.writeFileSync(file, buf);
}

// ── boot ────────────────────────────────────────────────────────────────

before(async () => {
  fs.mkdirSync(TMP, { recursive: true });
  fs.mkdirSync(AUDIO, { recursive: true });
  writeFakeM4a(path.join(AUDIO, `${SONG_A}.m4a`), A_BYTES);
  writeFakeM4a(path.join(AUDIO, `${SONG_B}.m4a`), SMALL_BYTES);
  writeFakeM4a(path.join(AUDIO, `${SONG_C}.m4a`), SMALL_BYTES);

  PORT = await freePort();
  BASE = `http://127.0.0.1:${PORT}`;
  proc = spawn(process.execPath, ['--no-warnings', 'src/server.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(PORT), HOST: '127.0.0.1',
      SONORA_DB: DB, SONORA_AUDIO_DIR: AUDIO,
      SONORA_SECRET: 'subsonic-test-secret', SONORA_PASSPHRASE: PASSPHRASE, SONORA_LOG_LEVEL: 'info',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', (d) => logs.push(d.toString()));
  proc.stderr.on('data', (d) => logs.push(d.toString()));
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      // Only this process's pid counts: a leftover server on the port answers
      // health too, on the previous run's database.
      const health = r.ok ? await r.json() : null;
      if (health?.pid === proc.pid) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`server did not start:\n${logs.join('')}`);
});

after(() => proc?.kill('SIGTERM'));

// ── tests ───────────────────────────────────────────────────────────────

test('sign in and mint a Subsonic app password', async () => {
  const login = await jfetch('/api/auth/login', {
    method: 'POST', body: JSON.stringify({ name: USER, passphrase: PASSPHRASE }),
  });
  assert.equal(login.res.status, 200);
  const mint = await jfetch('/api/subsonic/password', { method: 'POST', body: '{}' });
  assert.equal(mint.res.status, 200);
  appPassword = mint.body?.password;
  assert.ok(typeof appPassword === 'string' && appPassword.length >= 20, 'an app password is issued');
});

test('envelope: f=json wrap, XML default, .view suffix, GET and POST', async () => {
  const sr = await subsonic('ping');
  assert.equal(sr.status, 'ok');
  assert.equal(sr.version, '1.16.1');
  assert.equal(sr.type, 'sonora');
  assert.equal(sr.openSubsonic, true);
  assert.ok(typeof sr.serverVersion === 'string' && sr.serverVersion.length > 0);

  assert.equal((await subsonic('ping.view')).status, 'ok', '.view suffix must be accepted');
  assert.equal((await subsonic('ping', {}, { httpMethod: 'POST' })).status, 'ok', 'POST must be accepted');

  // XML is the default when f is absent.
  const xml = await fetch(`${BASE}/rest/ping?${qs(authParams('password'))}`);
  assert.equal(xml.status, 200);
  assert.match(xml.headers.get('content-type') ?? '', /xml/);
  const text = await xml.text();
  assert.match(text, /^<\?xml /);
  assert.match(text, /<subsonic-response/);
  assert.match(text, /status="ok"/);
});

test('getOpenSubsonicExtensions needs no auth and lists apiKeyAuthentication', async () => {
  const sr = await subsonic('getOpenSubsonicExtensions', {}, { auth: 'none' });
  assert.equal(sr.status, 'ok');
  const names = (sr.openSubsonicExtensions ?? []).map((e) => e?.name);
  assert.ok(names.includes('apiKeyAuthentication'),
    `extensions must list apiKeyAuthentication, got ${JSON.stringify(names)}`);
});

test('auth error codes', async () => {
  await fail('ping', {}, 10, { auth: 'none' }); // missing u
  await fail('ping', { u: USER }, 10, { auth: 'none' }); // missing p, or t and s
  await fail('ping', { u: 'no-such-user', p: 'x' }, 40, { auth: 'none' });
  // The sign-in passphrase must never work as the Subsonic password.
  await fail('ping', { u: USER, p: PASSPHRASE }, 40, { auth: 'none' });
  await fail('ping', { apiKey: BAD_API_KEY }, 44, { auth: 'none' });
  await fail('ping', { apiKey: BAD_API_KEY, u: USER, p: 'x' }, 43, { auth: 'none' });
  // A valid password still works after all those failures (no lockout yet:
  // wrong attempts on one account name stay at most two in this file).
  assert.equal((await ok('ping')).status, 'ok');
});

test('token, enc: and apiKey authentication; unknown method answers code 0', async () => {
  tokenUsed = md5(`${appPassword}${SALT}`);
  assert.equal((await ok('ping', {}, { auth: 'token' })).status, 'ok');

  encHexUsed = Buffer.from(appPassword, 'utf8').toString('hex');
  assert.equal((await ok('ping', { u: USER, p: `enc:${encHexUsed}` }, { auth: 'none' })).status, 'ok');

  assert.equal((await ok('ping', {}, { auth: 'apikey' })).status, 'ok');

  await fail('noSuchMethod', {}, 0);
});

// ── fresh account: every read is offline-safe and mostly empty ──

test('getPlaylists always includes the station playlist', async () => {
  const sr = await ok('getPlaylists');
  const list = sr.playlists?.playlist;
  assert.ok(Array.isArray(list), 'playlists.playlist must be an array');
  const station = list.find((p) => p?.id === 'pl-station');
  assert.ok(station, 'pl-station must be listed');
  assert.equal(station.name, `${USER}'s station`);
});

test('getPlaylist on the station (an empty draw is acceptable offline)', async () => {
  const sr = await ok('getPlaylist', { id: 'pl-station' });
  const pl = sr.playlist;
  assert.equal(pl?.id, 'pl-station');
  assert.ok(Array.isArray(pl?.entry), 'playlist.entry must be an array');
  assert.equal(pl.songCount, pl.entry.length);
});

test('starring the station album feeds getStarred2 and getAlbumList2', async () => {
  await ok('star', { id: 'sr-station' });
  const starred = await ok('getStarred2');
  const albums = starred.starred2?.album;
  assert.ok(Array.isArray(albums) && albums.some((a) => a?.id === 'sr-station'),
    'starred2.album must list the starred station album');
  const list = await ok('getAlbumList2', { type: 'starred' });
  const listed = list.albumList2?.album;
  assert.ok(Array.isArray(listed) && listed.some((a) => a?.id === 'sr-station'),
    'getAlbumList2?type=starred must list the starred station album');
});

test('fresh-account reads answer with the right envelope shapes', async () => {
  const artists = await ok('getArtists');
  assert.ok(Array.isArray(artists.artists?.index), 'artists.index must be an array');

  const random = await ok('getRandomSongs', { size: 5 });
  assert.ok(Array.isArray(random.randomSongs?.song), 'randomSongs.song must be an array');

  const search = await ok('search3', { query: '' });
  assert.ok(Array.isArray(search.searchResult3?.song), 'searchResult3.song must be an array');
  assert.ok(Array.isArray(search.searchResult3?.artist), 'searchResult3.artist must be an array');
  assert.ok(Array.isArray(search.searchResult3?.album), 'searchResult3.album must be an array');

  const queue = await ok('getPlayQueue');
  assert.equal(queue.playQueue, undefined, 'an account with no playhead has no playQueue');

  const bookmarks = await ok('getBookmarks');
  assert.ok(Array.isArray(bookmarks.bookmarks?.bookmark), 'bookmarks.bookmark must be an array');
  assert.equal(bookmarks.bookmarks.bookmark.length, 0);
});

// ── make songs known offline, then exercise the library surface ──

test('scrobble inserts a track row; getSong reports the real cached file size', async () => {
  await fail('getSong', { id: SONG_A }, 70); // unknown before any scrobble
  await ok('scrobble', { id: SONG_A });
  await ok('scrobble', { id: [SONG_B, SONG_C] });
  await fail('scrobble', {}, 10); // missing id

  const sr = await ok('getSong', { id: SONG_A });
  assert.equal(sr.song?.id, SONG_A);
  assert.equal(sr.song?.isDir, false);
  assert.equal(sr.song?.suffix, 'm4a');
  assert.equal(sr.song?.size, A_BYTES, 'size must equal the real cached file size');
});

test('setRating drives userRating and the starred feed', async () => {
  await ok('setRating', { id: SONG_A, rating: 5 });
  const song = await ok('getSong', { id: SONG_A });
  assert.equal(song.song?.userRating, 5);

  const starred = await ok('getStarred2');
  const songs = starred.starred2?.song ?? [];
  assert.ok(songs.some((s) => s?.id === SONG_A), 'starred2.song must list the rated song');

  await fail('setRating', { id: SONG_A }, 10); // missing rating
});

test('search3 with an empty query answers from the library', async () => {
  const sr = await ok('search3', { query: '' });
  const ids = (sr.searchResult3?.song ?? []).map((s) => s?.id).sort();
  assert.deepEqual(ids, [SONG_A, SONG_B, SONG_C].sort());
});

test('getRandomSongs falls back to the library when the station is empty', async () => {
  const sr = await ok('getRandomSongs', { size: 10 });
  const songs = sr.randomSongs?.song ?? [];
  assert.ok(songs.length > 0, 'random songs must fall back to the library offline');
  for (const s of songs) {
    assert.ok([SONG_A, SONG_B, SONG_C].includes(s?.id), `unexpected random song ${s?.id}`);
  }
});

test('playlists: create (form POST), read, update, delete', async () => {
  // OpenSubsonic formPost: the method params ride in an urlencoded body.
  const created = await ok('createPlaylist.view', {}, {
    form: { name: 'Road Trip', songId: [SONG_A, SONG_B] },
  });
  const pl = created.playlist;
  assert.match(pl?.id ?? '', /^pl-\d+$/, 'playlist ids are pl-<n>');
  assert.equal(pl?.name, 'Road Trip');
  assert.equal(pl?.songCount, 2);
  assert.deepEqual((pl?.entry ?? []).map((s) => s?.id), [SONG_A, SONG_B]);
  const plId = pl.id;

  const fetched = await ok('getPlaylist', { id: plId });
  assert.equal(fetched.playlist?.name, 'Road Trip');
  assert.deepEqual((fetched.playlist?.entry ?? []).map((s) => s?.id), [SONG_A, SONG_B]);

  const lists = await ok('getPlaylists');
  const ids = (lists.playlists?.playlist ?? []).map((p) => p?.id);
  assert.ok(ids.includes(plId) && ids.includes('pl-station'), 'getPlaylists lists own + station');

  await ok('updatePlaylist', {
    playlistId: plId, name: 'Renamed', songIndexToRemove: 0, songIdToAdd: SONG_C,
  });
  const updated = await ok('getPlaylist', { id: plId });
  assert.equal(updated.playlist?.name, 'Renamed');
  assert.deepEqual((updated.playlist?.entry ?? []).map((s) => s?.id), [SONG_B, SONG_C]);

  // The generated station is read-only.
  await fail('updatePlaylist', { playlistId: 'pl-station', name: 'x' }, 50);
  await fail('deletePlaylist', { id: 'pl-station' }, 50);

  await ok('deletePlaylist', { id: plId });
  const afterDelete = await ok('getPlaylists');
  assert.ok(!(afterDelete.playlists?.playlist ?? []).some((p) => p?.id === plId),
    'a deleted playlist must disappear from getPlaylists');

  await fail('createPlaylist', {}, 10); // missing name
  await fail('getPlaylist', { id: 'pl-999999' }, 70);
});

test('bookmarks round-trip', async () => {
  await ok('createBookmark', { id: SONG_B, position: 1000, comment: 'mark' });
  const sr = await ok('getBookmarks');
  const marks = sr.bookmarks?.bookmark ?? [];
  assert.equal(marks.length, 1);
  assert.equal(marks[0]?.position, 1000);
  assert.equal(marks[0]?.username, USER);
  assert.equal(marks[0]?.entry?.id, SONG_B);

  await ok('deleteBookmark', { id: SONG_B });
  const empty = await ok('getBookmarks');
  assert.equal((empty.bookmarks?.bookmark ?? []).length, 0);

  await fail('createBookmark', { id: 'short' }, 10);
});

test('savePlayQueue writes the PWA playhead (/api/now)', async () => {
  await ok('savePlayQueue', {
    id: [SONG_A, SONG_B, SONG_C], current: SONG_B, position: 12345, c: 'subsonic-test',
  });

  const now = await jfetch('/api/now');
  assert.equal(now.res.status, 200);
  const state = now.body?.state;
  assert.ok(state, '/api/now must return the saved state');
  assert.deepEqual((state.tracks ?? []).map((t) => t?.videoId), [SONG_A, SONG_B, SONG_C]);
  assert.equal(state.index, 1);
  assert.equal(state.positionMs, 12345);

  const sr = await ok('getPlayQueue');
  const pq = sr.playQueue;
  assert.equal(pq?.current, SONG_B);
  assert.equal(pq?.position, 12345);
  assert.equal(pq?.username, USER);
  assert.deepEqual((pq?.entry ?? []).map((s) => s?.id), [SONG_A, SONG_B, SONG_C]);
});

test('stream serves ranges off the local cache, with Subsonic and PWA semantics', async () => {
  const file = fs.readFileSync(path.join(AUDIO, `${SONG_A}.m4a`));
  assert.equal(file.length, A_BYTES);

  // No Range: 200 and the whole file (standard RFC 9110 semantics for /rest).
  let res = await restRaw('stream', { id: SONG_A });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /audio\/mp4/);
  assert.equal(res.headers.get('accept-ranges'), 'bytes');
  assert.equal(res.headers.get('content-length'), String(A_BYTES));
  let body = Buffer.from(await res.arrayBuffer());
  assert.ok(body.equals(file), 'the full file must be served');

  // Open-ended range: 206 with the full remainder.
  res = await restRaw('stream', { id: SONG_A }, { headers: { range: 'bytes=0-' } });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get('content-range'), `bytes 0-${A_BYTES - 1}/${A_BYTES}`);
  assert.equal(res.headers.get('content-length'), String(A_BYTES));
  body = Buffer.from(await res.arrayBuffer());
  assert.ok(body.equals(file), 'bytes=0- must return the full remainder');

  // Bounded range, authenticated with the apiKey alone.
  res = await restRaw('stream', { id: SONG_A }, { auth: 'apikey', headers: { range: 'bytes=100-199' } });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get('content-range'), `bytes 100-199/${A_BYTES}`);
  assert.equal(res.headers.get('content-length'), '100');
  body = Buffer.from(await res.arrayBuffer());
  assert.ok(body.equals(file.subarray(100, 200)));

  // The PWA route clamps an absent Range to one 1 MiB chunk (media element).
  res = await fetch(`${BASE}/api/stream/${SONG_A}`, { headers: { cookie } });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get('content-length'), String(1024 * 1024));
  assert.equal(res.headers.get('content-range'), `bytes 0-${1024 * 1024 - 1}/${A_BYTES}`);
  body = Buffer.from(await res.arrayBuffer());
  assert.ok(body.equals(file.subarray(0, 1024 * 1024)));

  // A bad id answers the Subsonic error envelope, not a crash.
  await fail('stream', { id: 'short' }, 70);
});

test('revoking the app password kills the old password and its apiKey', async () => {
  const del = await jfetch('/api/subsonic/password', { method: 'DELETE' });
  assert.equal(del.res.status, 200);

  await fail('ping', { u: USER, p: appPassword }, 40, { auth: 'none' });
  await fail('ping', { apiKey: appPassword }, 44, { auth: 'none' });
});

test('request logs never contain Subsonic credentials', async () => {
  // Let the logger flush the last requests before reading the capture.
  await new Promise((r) => setTimeout(r, 300));
  const text = logs.join('');
  assert.ok(text.length > 0, 'the server must have logged something at info level');
  for (const [label, secret] of [
    ['app password', appPassword],
    ['token', tokenUsed],
    ['salt', SALT],
    ['enc: password', `enc:${encHexUsed}`],
    ['enc hex', encHexUsed],
    ['sign-in passphrase', PASSPHRASE],
    ['bad apiKey', BAD_API_KEY],
  ]) {
    assert.ok(!text.includes(secret), `logs must not contain the ${label}`);
  }
  // The redaction must actually be visible in the logged URLs.
  assert.match(text, /[?&]p=\*\*\*/, 'logged URLs must show p=***');
  assert.match(text, /[?&]t=\*\*\*/, 'logged URLs must show t=***');
  assert.match(text, /[?&]s=\*\*\*/, 'logged URLs must show s=***');
  assert.match(text, /[?&]apiKey=\*\*\*/, 'logged URLs must show apiKey=***');
});
