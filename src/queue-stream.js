// The queue as one continuous media stream — the server half.
//
// Why this exists: on a locked iPhone the page stops running script (the media
// process keeps playing, the web process is suspended), so a player that starts
// the next track from a `timeupdate` cannot start it at all. Measured against
// the live instance: the last /api/now save the phone made was the
// `visibilitychange` one at the moment of locking, and the track boundary 26 s
// later produced no /api/events and no next /api/stream request at all, for the
// rest of the night.
//
// What survives that is a media resource the *media process* keeps fetching on
// its own. Three transports were tried, and the device decided between them:
//
//   1. fragmented MP4 over one endless response — Chromium plays it; iOS
//      answers `NotSupportedError` (an unseekable chunked fMP4 is an MSE/HLS
//      payload to WebKit, not a progressive source);
//   2. MP3 over one endless response — iOS accepts the connection and then
//      starves: `readyState 1`, `currentTime 0`, no error, forever. An
//      indefinite HTTP body is not a shape AVFoundation will schedule in the
//      background;
//   3. **HLS** — finite MPEG-TS segment files plus a playlist the media process
//      re-fetches on its own cadence. This is the native iOS background-audio
//      transport (every podcast and radio app uses it), it needs no page
//      script at a track boundary, and every response is finite.
//
// So a plan is a list of cached tracks, and the route serves it as a live HLS
// session: the playlist names the slice of the plan the listener is inside, and
// every segment it names that is not on disk yet is cut right there, on demand
// (one ffmpeg per segment, ~a fraction of a second each). There is no paced
// head/tail burst and no background producer — the window slides with what the
// client actually fetches, so a suspended page produces nothing at all. The
// list repeats until it covers a day, so a phone locked overnight never runs
// out; when the playhead does reach the end the playlist carries
// `#EXT-X-ENDLIST` and the client's existing end handling takes over.
//
// Plans are short-lived, per-user, and bound to the account that asked for
// them — the route is a *player* endpoint, not a way to fetch arbitrary tracks
// (every id must already be in the audio cache, which the player itself
// filled).

import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { audioPath, cachedAudio, ensureAudio } from './audio.js';
import { config } from './config.js';

// ── logging ─────────────────────────────────────────────────────────────
// This module runs *inside* the server's request handlers, but most of what it
// has to say is about work no request is waiting for (a cut that failed, a
// session the sweeper reaped). It therefore takes the app's pino instance once,
// at boot, through this seam: a module-level import of the server would be a
// cycle, and a test that drives the module directly gets a silent default.
let log = null;

/** Wire this module's log lines to the server's logger (see src/server.js). */
export function setQueueStreamLogger(l) {
  log = l ?? null;
}

/**
 * One greppable line, never a throw. A logger that is missing (tests) or that
 * itself fails must not turn a cut failure into a request failure.
 */
function emit(level, obj, msg) {
  try {
    log?.[level]?.(obj, msg);
  } catch { /* logging is diagnostics, never control flow */ }
}

/** A valid YouTube video id, as src/audio.js defines it. */
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
/** Tracks in one plan. At ~4 min each this is well over two hours per pass. */
export const MAX_TRACKS = 48;
/**
 * How far ahead the repeated list must reach, so a locked phone never runs out.
 * `config.queueCoverMs` wins when the configuration profile defines it; the
 * environment variable stays as the fallback this module shipped with, and the
 * day-long default is only used when neither says anything.
 */
function coverMs() {
  const fromConfig = Number(config?.queueCoverMs);
  if (Number.isFinite(fromConfig) && fromConfig > 0) return fromConfig;
  const raw = Number(process.env.SONORA_QUEUE_COVER_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 24 * 60 * 60 * 1000;
}
/** A plan outlives any plausible single lock, and is dropped by TTL after. */
const PLAN_TTL_MS = 8 * 60 * 60 * 1000;
const MAX_PLANS = 64;
/** One account's ceiling; a re-planning client must not evict other listeners. */
const MAX_PLANS_PER_USER = 4;
const DURATION_CACHE_MAX = 2048;

/**
 * How long any one ffmpeg/ffprobe child may run before it is killed.
 *
 * Every one of these is a sub-second local decode of a few seconds of audio, so
 * a child that is still alive after this has wedged. Without a deadline it holds
 * one of the six `takeCutSlot()` permits — and its session's temp dir — for the
 * life of the process, so six wedged cuts stop every stream on the host.
 * Overridable only so a test can prove the kill without waiting 15 s.
 */
const CHILD_TIMEOUT_MS = (() => {
  const raw = Number(process.env.SONORA_QUEUE_CHILD_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 15_000;
})();
/** Segment files kept per session: 24 min of audio, enough for any wake window. */
const MAX_SESSION_SEGMENTS = 240;
/** Concurrent cuts one session may run, so a scrubber cannot take every permit. */
const MAX_CUTS_PER_SESSION = 2;

/** Segment length. 6 s is the HLS sweet spot: few requests, small join latency. */
export const SEGMENT_MS = 6000;
/** How far ahead of the playhead the playlist keeps segments listed. */
const LEAD_MS = 3 * SEGMENT_MS;
/** A session whose client has gone quiet is torn down after this. */
const SESSION_IDLE_MS = 120_000;
/** How often the tail's segment list is re-read. */

/** token -> { userId, tracks, at } */
const plans = new Map();
/** token -> live session (segments, playlist state, ffmpeg tail). */
const sessions = new Map();
/** videoId -> { key, durationMs } */
const durations = new Map();
/** userId -> number of sessions ffmpeg is currently producing for them. */
const streamsByUser = new Map();
/** One ffmpeg tail per open session, held for as long as a phone stays locked:
 *  bound it so a client that retries in a loop cannot fill the host with
 *  muxers (each one is cheap, but not free). */
const MAX_STREAMS_PER_USER = 4;
let activeStreams = 0;
const MAX_ACTIVE_STREAMS = 12;

/** ffmpeg/ffprobe, overridable for a deployment that installs them elsewhere. */
function bin(name) {
  const env = name === 'ffprobe' ? process.env.FFPROBE_BIN : process.env.FFMPEG_BIN;
  return env && String(env).trim() ? String(env).trim() : name;
}

/** Every live ffmpeg/ffprobe child, so a shutdown can reap them (see closeQueueStreams). */
const children = new Set();

/**
 * Kill a child and everything it forked.
 *
 * They are spawned `detached`, i.e. as leaders of their own process group, so
 * the group kill reaches a wrapper script's children too — a plain
 * `child.kill()` leaves those running and holding the stdout pipe open. The
 * fallback covers a group that already went away (ESRCH) and platforms without
 * process groups.
 */
function killTree(child) {
  if (!child || child.pid == null || child.exitCode != null || child.signalCode != null) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
    return;
  } catch { /* no such group (already reaped) or unsupported: fall back */ }
  try { child.kill('SIGKILL'); } catch { /* already gone */ }
}

/**
 * Run one ffmpeg/ffprobe to completion, bounded in time and memory.
 *
 * Resolves `{ code, out }` where `out` is the collected output of `stream`, or
 * `null` when the child could not be started or had to be killed at the
 * deadline. Never rejects: every caller here treats a failed child as a missing
 * segment rather than as an error to propagate.
 */
function runChild(binName, args, { stream = 'stdout', maxBytes = 8192 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin(binName), args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        // Its own process group, so the deadline kill reaches any child of it.
        detached: true,
      });
    } catch {
      resolve(null);
      return;
    }
    children.add(child);
    let out = '';
    let settled = false;
    let timer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      children.delete(child);
      resolve(result);
    };
    timer = setTimeout(() => {
      killTree(child);
      finish(null);
    }, CHILD_TIMEOUT_MS);
    timer.unref?.();

    const sink = stream === 'stderr' ? child.stderr : child.stdout;
    const other = stream === 'stderr' ? child.stdout : child.stderr;
    // Drain the pipe nobody reads: a child that fills it blocks instead of
    // exiting, which is the same wedge as a hung process.
    other?.resume();
    sink?.on('data', (chunk) => {
      out += chunk;
      if (out.length > maxBytes) killTree(child);
    });
    child.on('error', () => finish(null));
    child.on('close', (code) => finish({ code, out }));
  });
}

/**
 * One track's playable length, from the file itself.
 *
 * The catalogue's `durationS` is YouTube's idea of the length; the stream is
 * built from the cached file, and the mapping between a stream position and a
 * track only stays honest if it uses the length that is actually in the bytes.
 * ffprobe's answer is cached by (videoId, size) so a plan costs one process per
 * track in its lifetime, not one per request.
 */
function probeDuration(videoId, meta) {
  const key = `${meta.size}`;
  const known = durations.get(videoId);
  if (known && known.key === key) return Promise.resolve(known.durationMs);
  return runChild('ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', meta.file,
  ]).then((result) => {
    // A killed probe answers 0, which the plan builder drops: the track is not
    // worth listing if its length is unknown.
    const durationMs = Math.round((Number.parseFloat(result?.out?.trim()) || 0) * 1000);
    if (durationMs > 0) {
      durations.set(videoId, { key, durationMs });
      if (durations.size > DURATION_CACHE_MAX) {
        const oldest = durations.keys().next().value;
        durations.delete(oldest);
      }
    }
    return durationMs;
  });
}

/** Run `fn` over `items` with at most `limit` in flight, keeping order. */
async function mapBounded(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next;
      next += 1;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * Turn a list of ids into a streamable plan.
 *
 * Only what is already on disk is included: a cold download is exactly the
 * silence this feature exists to avoid, and the plan is requested while the
 * page is still visible and playing, so the track that matters is always there.
 * The first few tracks that were *not* warmed get a best-effort download so the
 * next plan (the next track start re-arms one) can include them.
 */
export async function planQueueStream({ userId, videoIds }) {
  const wanted = [];
  let previous = null;
  for (const raw of Array.isArray(videoIds) ? videoIds : []) {
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (!VIDEO_ID.test(id)) continue;
    // A wrapped short queue repeats the same id back to back; one entry is
    // enough because the stream loops the list anyway.
    if (id === previous) continue;
    previous = id;
    wanted.push(id);
    if (wanted.length >= MAX_TRACKS) break;
  }
  if (!wanted.length) return { token: null, tracks: [] };

  const metas = await mapBounded(wanted, 4, async (id) => cachedAudio(id).catch(() => null));
  const playable = [];
  const missing = [];
  for (let i = 0; i < wanted.length; i += 1) {
    if (metas[i]) playable.push({ videoId: wanted[i], meta: metas[i] });
    else missing.push(wanted[i]);
  }
  // Warm a couple of the gaps in the background: this plan cannot use them, but
  // the next one (a few minutes of listening later) can.
  for (const id of missing.slice(0, 2)) ensureAudio(id).catch(() => {});

  const tracks = [];
  const probed = await mapBounded(playable, 4, async ({ videoId, meta }) => ({
    videoId, durationMs: await probeDuration(videoId, meta),
  }));
  for (const track of probed) {
    if (track.durationMs > 0) tracks.push(track);
  }
  if (!tracks.length) return { token: null, tracks: [] };

  prunePlans();
  const token = crypto.randomBytes(18).toString('base64url');
  // `lastConsumedMs`/`lastK` live on the plan, not the session: the session is
  // torn down after SESSION_IDLE_MS and the position the listener actually
  // reached has to outlive it (see resumeAnchor).
  plans.set(token, {
    userId, tracks, at: Date.now(), lastConsumedMs: 0, lastK: null,
  });
  schedulePersist();
  return { token, tracks };
}

/**
 * The plan behind a token, if it belongs to `userId` and has not expired.
 *
 * A hit refreshes the plan's clock: the TTL is there to reclaim plans nobody
 * uses any more, and a plan that is still opening sessions for a listener must
 * not expire in the middle of a lock (the next-day dead play in the recovery
 * plan's §1(c) was exactly that: an 8 h TTL over an overnight listener).
 */
export function getPlan(token, userId) {
  if (typeof token !== 'string' || !token) return null;
  const plan = plans.get(token);
  if (!plan) return null;
  if (Date.now() - plan.at > PLAN_TTL_MS) {
    plans.delete(token);
    schedulePersist();
    return null;
  }
  if (plan.userId !== userId) return null;
  plan.at = Date.now();
  // The refreshed clock is persisted state too: a plan kept alive by polls
  // must not look expired to the loader after a restart.
  schedulePersist();
  return plan;
}

/**
 * Bound the plan map without evicting a live listener's plan.
 *
 * The old sweep evicted the globally oldest token whenever the map passed its
 * ceiling, so a client that re-planned in a loop could push out another
 * listener's plan — including the one their currently playing stream was
 * opened from. Now each account keeps a bounded set of its own plans, and only
 * tokens no open session depends on are ever evicted.
 */
function prunePlans(now = Date.now()) {
  let removed = 0;
  /** userId -> tokens, oldest first (Map iteration is insertion order). */
  const byUser = new Map();
  for (const [token, plan] of plans) {
    if (now - plan.at > PLAN_TTL_MS && !sessions.has(token)) {
      plans.delete(token);
      removed += 1;
      continue;
    }
    const list = byUser.get(plan.userId);
    if (list) list.push(token);
    else byUser.set(plan.userId, [token]);
  }
  for (const tokens of byUser.values()) {
    let excess = tokens.length - MAX_PLANS_PER_USER;
    if (excess <= 0) continue;
    for (const token of tokens) {
      if (excess <= 0) break;
      if (sessions.has(token)) continue;
      plans.delete(token);
      removed += 1;
      excess -= 1;
    }
  }
  if (plans.size > MAX_PLANS) {
    for (const [token] of plans) {
      if (plans.size <= MAX_PLANS) break;
      if (sessions.has(token)) continue;
      plans.delete(token);
      removed += 1;
    }
  }
  // The file must mirror the map: a plan pruned here would otherwise be
  // resurrected by the next boot's load.
  if (removed) schedulePersist();
}

// ── plan persistence ────────────────────────────────────────────────────
// Plans used to live only in this process's memory, so a container restart
// wiped the plan a locked phone was streaming from: the page is frozen while
// locked and cannot re-plan, every later playlist poll got 404 NO_PLAN, and
// iOS went silent until the user unlocked the phone. The plan map is therefore
// mirrored to `queue-plans.json` next to the DB — only what getPlan,
// resumeAnchor and the playlist route read (token, userId, tracks, at,
// lastConsumedMs, lastK); never sessions, segment files or temp dirs.
//
// Persistence is ARMED by initQueueStreamPlans, which the server awaits at boot
// (the same seam pattern as setQueueStreamLogger). Code that drives this module
// directly without calling it never touches the filesystem.
//
// Writes are debounced (at most one per PERSIST_DEBOUNCE_MS, coalescing every
// mutation in the window) and atomic (a complete tmp file renamed over the
// target, so a crash mid-write leaves the previous file intact). A write
// failure is logged and never thrown into a request; the dirty flag stays set
// so the next mutation or the shutdown flush retries.

/** The plan file's name, in the DB's directory (config.dbPath). */
const PLANS_FILE_NAME = 'queue-plans.json';
/** Coalesce window for plan-file writes. */
const PERSIST_DEBOUNCE_MS = 2_000;
/** Set by initQueueStreamPlans; while null, no plan-file I/O happens at all. */
let plansFile = null;
let persistTimer = null;
let persistDirty = false;
let flushSeq = 0;

/** Mark the plan map changed and schedule a coalesced write. */
function schedulePersist() {
  if (!plansFile) return;
  persistDirty = true;
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    void flushPlansNow();
  }, PERSIST_DEBOUNCE_MS);
  persistTimer.unref?.();
}

/**
 * Write the whole plan map to disk, atomically. Never throws: a failure is
 * logged and leaves the dirty flag set so a later trigger retries.
 */
async function flushPlansNow() {
  if (!plansFile || !persistDirty) return;
  persistDirty = false;
  const entries = [];
  for (const [token, plan] of plans) {
    entries.push({
      token,
      userId: plan.userId,
      tracks: plan.tracks.map((t) => ({ videoId: t.videoId, durationMs: t.durationMs })),
      at: plan.at,
      lastConsumedMs: plan.lastConsumedMs,
      lastK: plan.lastK,
    });
  }
  // The tmp name is unique per flush, so two overlapping flushes cannot
  // interleave on one name; the rename is what makes the file appear complete
  // or not at all.
  flushSeq += 1;
  const tmp = `${plansFile}.${process.pid}.${flushSeq}.tmp`;
  try {
    await fsp.mkdir(path.dirname(plansFile), { recursive: true });
    await fsp.writeFile(tmp, `${JSON.stringify({ version: 1, plans: entries })}\n`, { mode: 0o600 });
    await fsp.rename(tmp, plansFile);
  } catch (err) {
    persistDirty = true;
    emit('warn', { err: err?.message ?? String(err), file: plansFile }, 'queue-stream plan persist failed');
    await fsp.rm(tmp, { force: true }).catch(() => {});
  }
}

/**
 * Validate one entry from the plan file, returning `{ token, plan }` or null.
 * Anything malformed is dropped, not trusted: the file is only ever written by
 * this module, but a hand-edited or damaged one must not put a foreign plan
 * into the map.
 */
function planEntryFromDisk(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (typeof entry.token !== 'string' || !entry.token) return null;
  if (typeof entry.userId !== 'number' && typeof entry.userId !== 'string') return null;
  if (!Number.isFinite(entry.at)) return null;
  if (!Array.isArray(entry.tracks) || entry.tracks.length === 0 || entry.tracks.length > MAX_TRACKS) return null;
  const tracks = [];
  for (const t of entry.tracks) {
    if (!t || typeof t !== 'object') return null;
    if (typeof t.videoId !== 'string' || !VIDEO_ID.test(t.videoId)) return null;
    const durationMs = Number(t.durationMs);
    if (!Number.isFinite(durationMs) || durationMs <= 0) return null;
    tracks.push({ videoId: t.videoId, durationMs });
  }
  const lastConsumedMs = Number(entry.lastConsumedMs);
  return {
    token: entry.token,
    plan: {
      userId: entry.userId,
      tracks,
      at: entry.at,
      lastConsumedMs: Number.isFinite(lastConsumedMs) && lastConsumedMs > 0 ? lastConsumedMs : 0,
      lastK: entry.lastK == null ? null : String(entry.lastK),
    },
  };
}

/**
 * Boot seam: arm persistence and load the plans a previous process saved.
 *
 * The server awaits this once at startup, before it listens (see
 * src/server.js), so the first playlist poll after a restart already finds its
 * plan. A missing file means "no plans"; an unreadable or corrupt one is
 * logged and also means "no plans" — never a failed boot. Entries past
 * PLAN_TTL_MS and malformed ones are dropped, and the loaded set goes through
 * prunePlans so MAX_PLANS / MAX_PLANS_PER_USER hold exactly as they do live.
 * On a repeated call, plans already in memory win over the file.
 */
export async function initQueueStreamPlans() {
  const dbPath = config?.dbPath;
  // Only a plain file path has a directory to put the plan file in; an
  // in-memory or URI database has no meaningful neighbour.
  if (typeof dbPath !== 'string' || !dbPath || dbPath === ':memory:' || dbPath.startsWith('file:')) {
    emit('info', {}, 'queue-stream plan persistence disabled (no file-backed DB)');
    return;
  }
  plansFile = path.join(path.dirname(dbPath), PLANS_FILE_NAME);
  let raw;
  try {
    raw = await fsp.readFile(plansFile, 'utf8');
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      emit('warn', { err: err?.message ?? String(err), file: plansFile },
        'queue-stream plan file unreadable; starting with no plans');
    }
    return;
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    emit('warn', { err: err?.message ?? String(err), file: plansFile },
      'queue-stream plan file corrupt; starting with no plans');
    return;
  }
  const entries = Array.isArray(data) ? data : (Array.isArray(data?.plans) ? data.plans : []);
  const now = Date.now();
  let loaded = 0;
  let dropped = 0;
  for (const entry of entries) {
    const record = planEntryFromDisk(entry);
    if (!record) { dropped += 1; continue; }
    if (now - record.plan.at > PLAN_TTL_MS) { dropped += 1; continue; }
    if (plans.has(record.token)) continue;
    plans.set(record.token, record.plan);
    loaded += 1;
  }
  // The same ceilings prunePlans applies live, applied to what the file held.
  prunePlans(now);
  if (loaded || dropped) {
    emit('info', { loaded, dropped, file: plansFile }, 'queue-stream plans loaded');
  }
}

/** A path inside a single-quoted ffmpeg concat-list line. */
function concatPath(file) {
  return String(file).replace(/'/g, "'\\''");
}

/**
 * Concat-list lines for a slice of the plan's timeline.
 *
 * `fromMs`/`toMs` are positions in the plan (modulo one pass); the first entry
 * carries an `inpoint` and the last an `outpoint`, so the slice starts and ends
 * exactly where the caller asked. `toMs === null` means "to the end of the
 * pass", and `repeatCoverMs` extends the slice across whole further passes —
 * which is how a tail covers a night without listing a night of files.
 */
export function concatSlice(tracks, fromMs, toMs, { repeatCoverMs = 0 } = {}) {
  const list = Array.isArray(tracks) ? tracks : [];
  if (!list.length) return '';
  const lengths = list.map((t) => Math.max(0, Number(t.durationMs) || 0));
  const total = lengths.reduce((a, b) => a + b, 0);
  if (!(total > 0)) return '';
  const norm = (ms) => ((Math.round(Number(ms) || 0) % total) + total) % total;
  const from = norm(fromMs);
  const end = toMs == null ? null : norm(toMs);
  // How much timeline this slice must cover.
  const span = end == null ? total - from : (((end - from) % total) + total) % total || total;
  const target = span + repeatCoverMs;

  // The entry that contains `from`, and how far into it.
  let idx = 0;
  let into = from;
  for (let i = 0; i < list.length; i += 1) {
    if (into < lengths[i] || i === list.length - 1) { idx = i; break; }
    into -= lengths[i];
  }

  const lines = [];
  let covered = 0;
  let pass = 0;
  let first = true;
  const startIndex = idx;
  while (covered < target && pass < 64) {
    const usable = lengths[idx] - (idx === startIndex && pass === 0 ? into : 0);
    lines.push(`file '${concatPath(audioPath(list[idx].videoId))}'`);
    if (first) {
      if (into > 0) lines.push(`inpoint ${(into / 1000).toFixed(3)}`);
      first = false;
    }
    const remaining = target - covered;
    if (remaining < usable - 1) {
      // This entry holds the slice's end: cut it there.
      const outAt = (idx === startIndex && pass === 0 ? into : 0) + remaining / 1000;
      lines.push(`outpoint ${outAt.toFixed(3)}`);
      covered = target;
      break;
    }
    covered += usable;
    idx += 1;
    if (idx >= list.length) { idx = 0; pass += 1; }
    into = 0;
  }
  return `${lines.join('\n')}\n`;
}

/** Parse an ffmpeg segment-list CSV: rows of `name,start,end` in seconds. */
function parseSegmentCsv(text) {
  const rows = [];
  for (const line of String(text ?? '').split('\n')) {
    const [name, start, end] = line.split(',');
    if (!name || !name.endsWith('.ts')) continue;
    const seqMatch = /(\d+)\.ts$/.exec(name);
    if (!seqMatch) continue;
    rows.push({
      seq: Number(seqMatch[1]),
      startMs: Math.round((Number.parseFloat(start) || 0) * 1000),
      endMs: Math.round((Number.parseFloat(end) || 0) * 1000),
    });
  }
  return rows;
}


/**
 * Open a live HLS session for one plan.
 *
 * Segments are produced ON DEMAND, not by a paced tail: the playlist names the
 * slice of the plan timeline the listener is in, and any segment that does not
 * exist yet is cut for it right there — six seconds of audio cost a fraction
 * of a second of encode. That is what makes the stream seekable (a paced
 * broadcast has nothing to offer at a position it has not reached yet, which
 * is exactly what a lock-screen seek kept running into), and the overnight
 * pace falls out for free: the media process polls the playlist every segment
 * and fetches the next one, so production tracks consumption by construction
 * and a suspended listener produces nothing at all.
 *
 * The segment grid is absolute in the plan timeline (segment q covers
 * [q*SEG, (q+1)*SEG)), with one exception: the segment a load or a seek starts
 * in is cut from the exact requested offset, so playback begins where the
 * finger was, not up to six seconds before it. Its PTS offset equals that
 * anchor, and every later segment's equals its grid start, so the MPEG-TS
 * timeline is continuous across independently produced files — no
 * discontinuity tags anywhere.
 */
/**
 * A refusal the route translates into `429` + `retry-after` (see server.js).
 * `BUSY` is the code it switches on; the message is for the log, not the client.
 */
function busy(message) {
  const err = new Error(message);
  err.code = 'BUSY';
  return err;
}

export async function openQueueStream(tracks, atMs, userId = null) {
  const list = Array.isArray(tracks) ? tracks : [];
  const total = list.reduce((n, t) => n + Math.max(0, Number(t.durationMs) || 0), 0);
  if (!list.length || !(total > 0)) {
    const err = new Error('Nothing to stream.');
    err.code = 'EMPTY';
    throw err;
  }
  // The cap the constants above describe was declared and never spent: the route's
  // 429 for it was unreachable, so a client that retried in a loop could open one
  // session per retry and fill the host with ffmpeg cuts. Checked before the temp
  // dir exists, so a refusal costs nothing; released in `cleanup`, which is the
  // one path every teardown takes (DELETE, the idle sweeper, forgetPlans).
  if (userId != null && (streamsByUser.get(userId) ?? 0) >= MAX_STREAMS_PER_USER) {
    emit('info', { userId, activeStreams }, 'queue-stream busy');
    throw busy(`Account ${userId} already has ${MAX_STREAMS_PER_USER} open streams.`);
  }
  if (activeStreams >= MAX_ACTIVE_STREAMS) {
    emit('info', { userId, activeStreams }, 'queue-stream busy');
    throw busy(`Already producing ${MAX_ACTIVE_STREAMS} streams.`);
  }
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), QUEUE_DIR_PREFIX));
  activeStreams += 1;
  if (userId != null) streamsByUser.set(userId, (streamsByUser.get(userId) ?? 0) + 1);
  const anchor = ((Math.round(Number(atMs) || 0) % total) + total) % total;
  const session = {
    userId,
    dir,
    tracks: list,
    total,
    coverEnd: Math.ceil(coverMs() / SEGMENT_MS) * SEGMENT_MS,
    createdAt: Date.now(),
    /** The position the current element load began at (open or seek). */
    anchorMs: anchor,
    anchorSeq: Math.floor(anchor / SEGMENT_MS),
    /** seq -> { startMs, endMs }; the file is `seg%06d.ts` under `dir`. */
    segMeta: new Map(),
    /** seq -> { gen, job }: in-flight production, so concurrent asks share one
     *  cut — but only within a generation, since a cut from the previous anchor
     *  carries the wrong PTS. */
    producing: new Map(),
    /** The listener's playhead, moved by what it fetches (see noteSegmentFetch). */
    nowMs: anchor,
    lastSegAt: 0,
    lastK: null,
    /** Bumped on every re-anchor: in-flight cuts from the old anchor are stale. */
    gen: 0,
    /** Per-session cut permits, in front of the six host-wide ones. */
    cutGate: createGate(MAX_CUTS_PER_SESSION),
    evictedThrough: -1,
    closed: false,
    cleanup: null,
  };
  session.cleanup = async () => {
    if (session.closed) return;
    session.closed = true;
    sessions.delete(session.token ?? '');
    // Release the counters here and nowhere else: DELETE, the idle sweeper and
    // forgetPlans all end up in this function exactly once (the `closed` guard).
    activeStreams = Math.max(0, activeStreams - 1);
    if (userId != null) {
      const left = (streamsByUser.get(userId) ?? 1) - 1;
      if (left > 0) streamsByUser.set(userId, left);
      else streamsByUser.delete(userId);
    }
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  };
  // Cut the opening window eagerly, before the first playlist is served, so a
  // cold open or a seek does not make the listener wait for ffmpeg: the
  // element gets a ready playlist on its very first request. This is awaited
  // (not fire-and-forget) precisely so the playlist that follows is never the
  // empty one.
  await ensureSegments(session, windowSeqs(session, anchor)).catch(() => {});
  return { session, cleanup: session.cleanup, dir };
}

/** The seq whose slice contains a plan position. */
export const seqAt = (ms) => Math.floor(Math.max(0, ms) / SEGMENT_MS);

/** The slice one seq covers, honouring the session's anchor and cover end. */
function segRange(session, seq) {
  const gridStart = seq * SEGMENT_MS;
  const start = seq === session.anchorSeq ? Math.min(session.anchorMs, gridStart + SEGMENT_MS - 1) : gridStart;
  const end = Math.min(gridStart + SEGMENT_MS, session.coverEnd);
  return { start, end };
}

/**
 * The audio length to cut for one slot, derived from the plan's own track
 * durations.
 *
 * Why not just `end - start`: ffmpeg cuts audio at packet boundaries, so a
 * slice ending on a track seam overshoots into the next slot by up to one
 * packet. That overshoot is the *sliver* bug — measured on the device as a
 * playlist of 0.021 s "segments" after an anchored open, because the cut at a
 * seam ended slot produced a few hundred bytes of audio instead of six
 * seconds. Asking the plan for the slot's true length (and telling ffmpeg via
 * `-t`) keeps every slice a real one: slots are `SEGMENT_MS` of audio except
 * the anchor slot, whose length is the grid remainder measured along the plan,
 * and the last slot before the cover end.
 */
function slotAudioMs(session, seq) {
  const gridStart = seq * SEGMENT_MS;
  const gridEnd = Math.min(gridStart + SEGMENT_MS, session.coverEnd);
  if (seq === session.anchorSeq && session.anchorMs > gridStart) {
    // The anchored slot runs from the anchor to the next grid line, measured
    // along the plan (it can wrap).
    const total = session.total;
    const span = gridEnd - gridStart;
    const into = session.anchorMs - gridStart;
    return Math.max(500, span - into);
  }
  return Math.max(500, gridEnd - gridStart);
}

/**
 * The plan tracks a slice of the timeline passes through.
 *
 * Both the cache pin and the route's "re-ensure the sources of an empty
 * window" need this, and both are 1 s-granular: a track shorter than that
 * cannot be played anyway (probeDuration drops anything under 1 s).
 */
export function tracksForRange(tracks, fromMs, toMs) {
  const list = Array.isArray(tracks) ? tracks : [];
  const lengths = list.map((t) => Math.max(0, Number(t.durationMs) || 0));
  const total = lengths.reduce((a, b) => a + b, 0);
  if (!(total > 0)) return [];
  const norm = (ms) => ((Math.round(Number(ms) || 0) % total) + total) % total;
  const from = norm(fromMs);
  const to = toMs == null ? from : norm(toMs);
  const span = toMs == null ? total : ((((to - from) % total) + total) % total || total);
  const ids = new Set();
  for (let off = 0; off <= span; off += 1000) {
    let pos = (from + off) % total;
    for (let i = 0; i < list.length; i += 1) {
      if (pos < lengths[i] || i === list.length - 1) { ids.add(list[i].videoId); break; }
      pos -= lengths[i];
    }
  }
  return [...ids];
}

/** The plan tracks a playlist window covers (see tracksForRange). */
export function tracksForWindow(session, seqs) {
  const list = (Array.isArray(seqs) ? seqs : []).filter((seq) => Number.isInteger(seq) && seq >= 0);
  if (!list.length) return [];
  const from = Math.min(...list) * SEGMENT_MS;
  const to = Math.min((Math.max(...list) + 1) * SEGMENT_MS, session.coverEnd);
  return tracksForRange(session.tracks, from, to);
}

/**
 * Pin a slice's source files against the audio cache's own eviction.
 *
 * `pruneTo` evicts by **atime** with a ten-minute grace, and an ffmpeg read
 * under `relatime` does not refresh atime — so once the cache is over budget a
 * track inside a live plan could be deleted while the listener is hearing it,
 * and every cut spanning it then fails into an empty window (the recovery
 * plan's A6 → A4). Touching the files from here closes that hole.
 *
 * The touch sets atime to now and *preserves* mtime on purpose: mtime is what
 * the cache's identity check compares, so rewriting it (as `cachedAudio`'s own
 * LRU touch does) would invalidate the identity and cost a header re-read for a
 * file whose bytes nobody changed. Best effort throughout — a file that has
 * already gone is a cut that will fail and be retried by the route.
 */
async function pinSourceFiles(session, startMs, endMs) {
  const ids = tracksForRange(session.tracks, startMs, endMs);
  await Promise.all(ids.map(async (videoId) => {
    const file = audioPath(videoId);
    try {
      const st = await fsp.stat(file);
      await fsp.utimes(file, new Date(), st.mtime);
    } catch { /* gone, or not ours to touch */ }
  }));
}

/** Global bound on concurrent segment cuts: a scrubber must not fork a farm. */
const MAX_CONCURRENT_CUTS = 6;
let cutsInFlight = 0;
const cutQueue = [];
function takeCutSlot() {
  if (cutsInFlight < MAX_CONCURRENT_CUTS) { cutsInFlight += 1; return Promise.resolve(); }
  return new Promise((resolve) => cutQueue.push(resolve));
}
function freeCutSlot() {
  cutsInFlight -= 1;
  const next = cutQueue.shift();
  if (next) { cutsInFlight += 1; next(); }
}

/**
 * A counting gate: at most `limit` holders at once, FIFO.
 *
 * The six global cut permits are a host-wide resource; without a per-session
 * ceiling one client seeking across a long plan could hold all six and starve
 * every other listener, so each session gets its own smaller gate in front.
 */
function createGate(limit) {
  let active = 0;
  const waiting = [];
  return {
    take() {
      if (active < limit) { active += 1; return Promise.resolve(); }
      return new Promise((resolve) => waiting.push(resolve));
    },
    release() {
      active = Math.max(0, active - 1);
      const next = waiting.shift();
      if (next) { active += 1; next(); }
    },
  };
}

/**
 * Produce one segment if it is not on disk already, and return its metadata.
 *
 * Independent ffmpeg runs, one per segment, each with `-output_ts_offset` at
 * its slice start: the MPEG-TS timestamps line up across files even though no
 * single process cut them, which is what lets the playlist omit discontinuity
 * tags entirely.
 */
function probeFileDuration(file) {
  return runChild('ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file,
  ]).then((result) => Math.round((Number.parseFloat(result?.out?.trim()) || 0) * 1000));
}

/** The serving name of one session segment. */
function segFile(session, seq) {
  return path.join(session.dir, `seg${String(seq).padStart(6, '0')}.ts`);
}

export async function ensureSegment(session, seq) {
  const known = session.segMeta.get(seq);
  const file = segFile(session, seq);
  if (known) {
    try {
      await fsp.access(file);
      return known;
    } catch { /* evicted: fall through and cut it again */ }
  }
  // In-flight work is keyed by generation as well as seq: a cut started under
  // the previous anchor carries PTS relative to *that* anchor, so letting a
  // fresh ask share it would hand the media process a segment from the wrong
  // place (a hole in the window, or worse, a timeline discontinuity). A
  // mismatch starts a new cut instead.
  const pending = session.producing.get(seq);
  if (pending && pending.gen === session.gen) return pending.job;
  const job = (async () => {
    const gen = session.gen;
    const { start, end } = segRange(session, seq);
    if (!(end > start)) return null;
    // Torn down while this cut was still queued behind a permit: produce
    // nothing. The temp dir is gone, so writing into it would only recreate it.
    if (session.closed) return null;
    // The slice's own length along the plan, which is what the segmenter must
    // be told to cut: at a track seam the grid length and the audio length
    // disagree by the seam's packet overshoot, and trusting the grid produces
    // sliver segments (see slotAudioMs).
    const sliceMs = slotAudioMs(session, seq);
    // Pin this slice's source files against the cache's atime prune *before*
    // ffmpeg opens them (see pinSourceFiles): a pruned source is the main way a
    // cut fails, and a failed cut is how a live window empties.
    await pinSourceFiles(session, start, end);
    const listFile = path.join(session.dir, `cut${String(seq).padStart(6, '0')}.txt`);
    const tmpFile = path.join(session.dir, `cut${String(seq).padStart(6, '0')}.ts`);
    await fsp.writeFile(listFile, concatSlice(session.tracks, start, end), { mode: 0o600 });
    let ok = false;
    let failure = null;
    // Two permits per session, then one of the six host-wide ones: a client
    // seeking across a long plan can only ever hold its own share of the farm.
    await session.cutGate.take();
    try {
      await takeCutSlot();
      try {
        const result = await runChild('ffmpeg', [
          '-hide_banner', '-loglevel', 'error', '-y',
          '-f', 'concat', '-safe', '0', '-i', listFile,
          '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2',
          // Relative to this load's anchor, NOT the absolute plan position:
          // the media timeline must start at 0 for every element load,
          // because WebKit reports `currentTime` from the segment PTS while
          // Chromium normalises to zero — with absolute stamps the two
          // engines disagreed by the whole anchor and the client's
          // `startMs + currentTime` mapping double-counted on the phone
          // (lock-screen positions of 16–89 minutes in a 15-minute plan).
          '-output_ts_offset', ((start - session.anchorMs) / 1000).toFixed(3),
          // Zero the muxer's own initial PTS so the timeline starts at exactly
          // 0 for every load. Without this each segment carries a ~1.4 s base,
          // which WebKit reports through `currentTime` and the client's
          // `startMs + currentTime` mapping re-adds on every interruption —
          // a slow drift that eventually walks the playhead off the track.
          '-muxdelay', '0', '-muxpreload', '0',
          '-t', (sliceMs / 1000).toFixed(3),
          // One cut is exactly one segment, so a single-file `-f mpegts`
          // output — NOT the segment muxer. The segmenter splits on absolute
          // PTS, so under a non-zero `-output_ts_offset` it writes a few
          // hundred bytes of sliver into the `seq`-numbered file and the real
          // audio into `seq+1`; the sliver then fails the sub-second guard and
          // the playlist comes back empty (measured on the device).
          '-f', 'mpegts', tmpFile,
        ], { stream: 'stderr' });
        // A killed or failed child is a missing segment, never a wedged slot:
        // runChild's deadline has already SIGKILLed the process group, and the
        // permit is released below either way.
        ok = result?.code === 0;
        failure = result;
      } finally {
        freeCutSlot();
      }
    } finally {
      session.cutGate.release();
      void fsp.rm(listFile, { force: true }).catch(() => {});
    }
    if (!ok) {
      // The one line that answers "why did the window go empty": ffmpeg's own
      // reason, tail-bounded so a concat list of paths cannot flood the log.
      if (failure == null) emit('warn', { bin: 'ffmpeg' }, 'queue-stream child deadline kill');
      else {
        emit('warn', {
          token: session.token, seq, stderr: String(failure.out ?? '').slice(-500),
        }, 'queue-stream cut failed');
      }
      void fsp.rm(tmpFile, { force: true }).catch(() => {});
      return null;
    }
    const durationMs = await probeFileDuration(tmpFile);
    // A sub-second result is an ffmpeg artifact, not audio anyone should play.
    if (!durationMs || durationMs < 1000) {
      void fsp.rm(tmpFile, { force: true }).catch(() => {});
      return null;
    }
    // A reposition while this cut was in flight invalidates it: its PTS is
    // relative to the *old* anchor, and serving it would restart the media
    // timeline at the wrong place. Checked once here (cheap early out) and once
    // more after the rename, which is the only place the answer cannot go stale.
    // A session torn down in the meantime must not be revived either: its temp
    // dir has been removed, and a rename here would recreate it.
    if (session.closed || gen !== session.gen) {
      void fsp.rm(tmpFile, { force: true }).catch(() => {});
      return null;
    }
    // Rename into place last: a concurrent playlist build must never see a
    // half-written segment under its serving name.
    await fsp.rename(tmpFile, file);
    // The rename is the moment the file becomes servable, so it is the moment a
    // re-anchor (maybeReposition bumps `gen` and deletes the cache) must be
    // honoured: a cut that finished during the seek used to be renamed in
    // afterwards, reviving a stale segment the seek had just deleted — with PTS
    // relative to the old anchor — after the playlist had already listed it.
    if (session.closed || gen !== session.gen) {
      await fsp.rm(file, { force: true }).catch(() => {});
      return null;
    }
    const meta = { startMs: start, endMs: start + durationMs };
    session.segMeta.set(seq, meta);
    // Keep the session's disk bounded as segments are produced, not only when
    // the 30 s sweeper happens to run: a far seek used to leave both windows on
    // disk until then.
    evictSegments(session);
    evictExcessSegments(session);
    return meta;
  })();
  session.producing.set(seq, { gen: session.gen, job });
  try {
    return await job;
  } finally {
    // Only clear our own entry: a newer generation may already have replaced it.
    if (session.producing.get(seq)?.job === job) session.producing.delete(seq);
  }
}

/** Produce every segment a window needs, concurrently but bounded. */
export async function ensureSegments(session, seqs) {
  await mapBounded(seqs, 4, (seq) => ensureSegment(session, seq));
}

/**
 * The seqs a playlist should list for a playhead.
 *
 * From the load anchor (a slow client joining mid-buffer still sees its own
 * segment) or four segments behind the playhead, whichever is later, to the
 * lead ahead — bounded by the covered timeline.
 */
export function windowSeqs(session, nowMs) {
  const first = Math.max(seqAt(session.anchorMs), seqAt(nowMs - 4 * SEGMENT_MS));
  const last = Math.min(seqAt(session.coverEnd - 1), seqAt(nowMs + LEAD_MS));
  const out = [];
  for (let seq = first; seq <= last; seq += 1) out.push(seq);
  return out;
}

/**
 * Register a live session under its token and return the one that is live.
 *
 * Two first playlist requests race on a cold open (the media process retries a
 * playlist it has not got yet, and an app can issue two loads), and the map
 * used to be overwritten: the loser's session was never closed, so its
 * `activeStreams`/`streamsByUser` counters leaked until four of them had made
 * the account permanently BUSY (the recovery plan's A6 double-open leak).
 * Now the loser is torn down here — its cleanup is the one path that releases
 * the counters — and the caller carries on with the session that owns the token.
 */
export async function attachSession(token, session) {
  const existing = sessions.get(token);
  if (existing && !existing.closed) {
    emit('info', { token, reason: 'superseded' }, 'queue-stream session closed');
    await session.cleanup?.().catch(() => {});
    return existing;
  }
  session.token = token;
  sessions.set(token, session);
  emit('info', {
    token, userId: session.userId, tracks: session.tracks.length, at: session.anchorMs,
  }, 'queue-stream session opened');
  return session;
}

/**
 * Where a re-opened session should start.
 *
 * The idle sweeper closes a session after two quiet minutes while the plan
 * outlives it, so the poll that follows a long teardown used to anchor at the
 * query's `at` — the position the element *loaded* at, which for a locked phone
 * is hours behind the playhead. The window then jumped backwards (the device
 * log's `seg/0` refetch), the media process stalled, and iOS closed the audio
 * session. The position the listener actually reached is remembered on the plan
 * (`lastConsumedMs`), so a re-poll of the *same load* (`k` unchanged) resumes
 * there instead, forward-only. A different `k` is a fresh client load whose `at`
 * is the truth, and it wins unchanged.
 */
export function resumeAnchor(plan, k, atMs) {
  const at = Number(atMs) || 0;
  if (!plan || k == null || plan.lastK == null || k !== plan.lastK) return at;
  const consumed = Number(plan.lastConsumedMs) || 0;
  if (!(consumed > 0)) return at;
  return Math.max(at, consumed);
}

/** Look up a live session, touching its idle clock. */
export function getSession(token, userId) {
  const session = sessions.get(token);
  if (!session || session.closed) return null;
  if (session.userId !== userId) return null;
  session.lastFetch = Date.now();
  return session;
}

/**
 * Tear a session down. With a `userId`, only that listener's session of this
 * token dies — a token is per-user anyway, but the check keeps the DELETE
 * route honest. `reason` is for the log line only.
 */
export function closeSession(token, userId = null, reason = 'request') {
  const session = sessions.get(token);
  if (!session) return;
  if (userId != null && session.userId !== userId) return;
  sessions.delete(token);
  emit('info', { token, reason }, 'queue-stream session closed');
  void session.cleanup?.();
}

/**
 * The listener's estimated position in the plan timeline.
 *
 * Between segment fetches the playhead moves in real time (that is what
 * playing is), so the estimate advances by the elapsed gap — but only while
 * the client is actually consuming. A gap longer than a few segments means the
 * page is suspended or the listener paused, and the playhead is frozen: the
 * window must stay where it was, or resuming would find its segments gone.
 *
 * The gap is only *projected* here; noteSegmentFetch *commits* it, folding
 * the same gap into `nowMs` on the next fetch and resetting `lastSegAt`. Both
 * functions apply the same four-segment threshold, so a gap is counted exactly
 * once and a suspended client freezes identically whether the estimate or a
 * fetch is what observes it.
 */
export function sessionNow(session) {
  const gap = Date.now() - session.lastSegAt;
  if (session.lastSegAt && gap > 0 && gap < 4 * SEGMENT_MS) return session.nowMs + gap;
  return session.nowMs;
}

/**
 * Record that the client fetched a segment, and move the session clock.
 *
 * The clock estimates the listener's *playhead*, and a fetch is the buffer
 * edge, not the playhead: the client fetches every segment the playlist lists
 * (up to LEAD_MS ahead of the clock, see windowSeqs), so setting the clock to
 * the fetched segment's start ran the window away from the listener at ~3.5x
 * real time — production fetched 564 s of audio in 190 s, filled the buffer,
 * and then stalled with nothing left to fetch. Instead:
 *
 *   1. The clock advances by elapsed wall time. While the client consumes,
 *      the playhead moves in real time whether or not it fetched in between,
 *      so each fetch folds the gap since the previous one into `nowMs`. The
 *      fold uses the same threshold as sessionNow: a gap of four segments or
 *      more means the client is suspended or paused, and the clock stays
 *      frozen exactly as it does between fetches — folding the whole gap
 *      would teleport the window ahead of a listener who never moved.
 *   2. A fetch may never push the clock to the buffer edge. It moves the
 *      clock forward only when the fetched segment starts more than LEAD_MS
 *      ahead of it — the client is genuinely further along than we think (a
 *      seek the re-anchor did not see, a resume after a freeze) — and then
 *      only to one lead behind that segment, so the clock stays behind the
 *      buffer edge by construction. (It can still run ahead of the true
 *      playhead by any pause shorter than four segments, which the fold
 *      counts as listening; that offset is bounded per pause, unlike the
 *      buffer-edge runaway this replaced.)
 *
 * Forward-only: a backward fetch is a revalidation or the refetch after a
 * backward seek, and the seek itself has already moved the clock through
 * `maybeReposition`; letting the refetch drag it back would undo the seek.
 */
export function noteSegmentFetch(session, seq) {
  const meta = session.segMeta.get(seq);
  if (!meta) return;
  const at = Date.now();
  const gap = session.lastSegAt ? at - session.lastSegAt : 0;
  if (gap > 0 && gap < 4 * SEGMENT_MS) session.nowMs += gap;
  if (meta.startMs - LEAD_MS > session.nowMs) session.nowMs = meta.startMs - LEAD_MS;
  session.lastSegAt = at;
  // Remember the position on the plan too: the session dies after two quiet
  // minutes, the plan does not, and this is what lets the poll that follows a
  // teardown resume where the listener was (see resumeAnchor).
  rememberConsumed(session);
}

/**
 * Persist a session's position/k on its plan.
 *
 * Silent when the session has no plan behind it (a module-level test, or a
 * token whose plan was pruned): the session is self-sufficient without it.
 */
function rememberConsumed(session) {
  if (!session.token) return;
  const plan = plans.get(session.token);
  if (!plan) return;
  if (plan.lastConsumedMs === session.nowMs && plan.lastK === session.lastK) return;
  plan.lastConsumedMs = session.nowMs;
  plan.lastK = session.lastK;
  schedulePersist();
}

/**
 * Reposition the window: a playlist request whose `k` differs from the one the
 * session was opened (or last repositioned) with is a new `src` on the client
 * — a seek, or a fresh entry — and its `at` is the truth.
 */
export function maybeReposition(session, atMs, k) {
  if (k == null) return false;
  if (session.lastK === k) return false;
  session.lastK = k;
  const total = session.total;
  const at = ((Math.round(Number(atMs) || 0) % total) + total) % total;
  session.nowMs = at;
  session.lastSegAt = Date.now();
  // A new load moves the remembered position with it — including *backwards*,
  // because a backward seek is a deliberate "play from here" (see resumeAnchor
  // for why only an unchanged `k` resumes instead of obeying `at`).
  rememberConsumed(session);
  // Same anchor (the first playlist request of a load, or a re-entry at the
  // position the listener is already at): every cached segment's PTS is still
  // relative to it, so the cache stays — dropping it here would throw away the
  // eager pre-cut and make every cold open pay for its window twice.
  if (at === session.anchorMs) {
    session.anchorSeq = seqAt(at);
    return false;
  }
  emit('info', { token: session.token, at, k }, 'queue-stream re-anchor');
  session.anchorMs = at;
  session.anchorSeq = seqAt(at);
  // Every cached segment carries PTS relative to the *previous* anchor, so a
  // new load (a seek, or a re-entry after an interruption) invalidates the
  // whole cache: the window's segments are re-cut on demand at ~300 ms each,
  // and a stale file would restart the media timeline at the wrong place.
  // Bumping the generation also drops in-flight cuts from the old anchor.
  session.gen += 1;
  session.evictedThrough = -1;
  for (const seq of session.segMeta.keys()) {
    void fsp.rm(path.join(session.dir, `seg${String(seq).padStart(6, '0')}.ts`), { force: true }).catch(() => {});
  }
  session.segMeta.clear();
  return true;
}

/**
 * The playlist body for a session, once `seqs` have been produced.
 *
 * Live (no ENDLIST) until the playhead reaches the covered timeline's end;
 * segments are named relative to the playlist's own directory.
 */
export function playlistFor(session, seqs) {
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3'];
  const metas = (Array.isArray(seqs) ? seqs : [])
    .map((seq) => ({ seq, meta: session.segMeta.get(seq) }))
    .filter((x) => x.meta);
  if (!metas.length) return '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:7\n#EXT-X-ENDLIST\n';
  const target = Math.max(1, ...metas.map(({ meta }) => Math.ceil((meta.endMs - meta.startMs) / 1000)));
  lines.push(`#EXT-X-TARGETDURATION:${target}`);
  lines.push(`#EXT-X-MEDIA-SEQUENCE:${metas[0].seq}`);
  for (const { seq, meta } of metas) {
    lines.push(`#EXTINF:${((meta.endMs - meta.startMs) / 1000).toFixed(6)},`);
    lines.push(`seg/${seq}.ts`);
  }
  const lastSeq = seqAt(session.coverEnd - 1);
  if (metas[metas.length - 1].seq >= lastSeq) lines.push('#EXT-X-ENDLIST');
  return `${lines.join('\n')}\n`;
}

/**
 * Read one produced segment, or null when it does not exist (yet).
 *
 * Asynchronous on purpose (3.1 in the recovery plan): a night of listening is a
 * segment read every six seconds per listener, and a synchronous read of a
 * ~120 KB file is event-loop time taken from every other request on the host.
 */
export async function readSegment(session, seq) {
  if (!Number.isInteger(seq) || seq < 0) return null;
  const file = path.join(session.dir, `seg${String(seq).padStart(6, '0')}.ts`);
  try {
    return await fsp.readFile(file);
  } catch {
    return null;
  }
}

/**
 * Drop segment files far behind the playhead. They are regenerable (the cut is
 * a pure function of the plan and the slice), so this is cache eviction, not
 * loss — it only keeps a night of listening from filling the temp dir.
 */
const EVICT_BEHIND = 300;
function evictSegments(session) {
  const floor = seqAt(session.nowMs) - EVICT_BEHIND;
  for (let seq = session.evictedThrough + 1; seq < floor; seq += 1) {
    if (seq === session.anchorSeq) continue;
    void fsp.rm(segFile(session, seq), { force: true }).catch(() => {});
    session.segMeta.delete(seq);
  }
  if (floor > session.evictedThrough) session.evictedThrough = floor - 1;
}

/**
 * Hard per-session ceiling on segment files.
 *
 * A plan covers a day, so a client that seeks all over it can name a segment in
 * every part of the timeline: without a count limit the session's temp dir grows
 * with how far it has scrubbed, not with how long it listens. The victims are
 * the segments farthest from the playhead, and the anchor's own segment is never
 * one of them (it is what the next playlist starts from).
 */
function evictExcessSegments(session) {
  const excess = session.segMeta.size - MAX_SESSION_SEGMENTS;
  if (excess <= 0) return;
  const now = seqAt(session.nowMs);
  const victims = [...session.segMeta.keys()]
    .filter((seq) => seq !== session.anchorSeq)
    .sort((a, b) => Math.abs(b - now) - Math.abs(a - now));
  let removed = 0;
  for (const seq of victims) {
    if (removed >= excess) break;
    session.segMeta.delete(seq);
    void fsp.rm(segFile(session, seq), { force: true }).catch(() => {});
    removed += 1;
  }
}

// A listener that never comes back (phone unlocked elsewhere, tab closed) must
// not leave a temp dir behind. One sweeper for everything.
let sweeper = setInterval(() => {
  const now = Date.now();
  for (const [token, session] of sessions) {
    const quietMs = now - (session.lastFetch ?? session.createdAt);
    if (quietMs > SESSION_IDLE_MS) {
      // A greppable line for the case that used to be invisible: the session
      // behind a locked phone's playlist is gone, so the next poll re-opens one
      // (and, with resumeAnchor, does so where the listener actually was).
      emit('info', { token, quietMs }, 'queue-stream idle teardown');
      closeSession(token, null, 'idle');
    } else evictSegments(session);
  }
  let expiredPlans = 0;
  for (const [token, plan] of plans) {
    if (now - plan.at > PLAN_TTL_MS && !sessions.has(token)) {
      plans.delete(token);
      expiredPlans += 1;
    }
  }
  if (expiredPlans) schedulePersist();
}, 30_000);
sweeper.unref?.();

/** The temp-dir prefix this module owns (see openQueueStream). */
const QUEUE_DIR_PREFIX = 'sonora-queue-';

/**
 * Shut the queue-stream subsystem down: stop the sweeper, kill every live
 * ffmpeg/ffprobe child, tear every session down and remove its temp dir, then
 * sweep any `sonora-queue-*` directory a previous process left behind.
 *
 * This is the process shutdown seam (tests and a clean restart). Without it a
 * server exit leaves muxers and a `/tmp` full of segments behind, and the six
 * cut permits die with the process while the children do not.
 */
export async function closeQueueStreams() {
  clearInterval(sweeper);
  sweeper = null;
  for (const child of [...children]) killTree(child);
  children.clear();
  for (const token of [...sessions.keys()]) {
    const session = sessions.get(token);
    if (!session) continue;
    emit('info', { token, reason: 'shutdown' }, 'queue-stream session closed');
    // Awaited rather than fire-and-forget: this is an exit path, and the rm has
    // to have happened before the caller believes the temp dirs are gone.
    await session.cleanup().catch(() => {});
  }
  sessions.clear();
  // Flush the plans before the map is cleared: this is the exit path, and the
  // whole point of the file is that the NEXT process finds them. Awaited, and
  // flushPlansNow never throws — a failed write is logged inside it.
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  await flushPlansNow();
  plans.clear();
  // Disarm: a module reused after shutdown (a test process) must not write.
  plansFile = null;
  persistDirty = false;
  let names = [];
  try {
    names = await fsp.readdir(os.tmpdir());
  } catch {
    return;
  }
  await Promise.all(names
    .filter((name) => name.startsWith(QUEUE_DIR_PREFIX))
    .map((name) => fsp.rm(path.join(os.tmpdir(), name), { recursive: true, force: true }).catch(() => {})));
}

/** Test seam: forget every plan and tear every session down. */
export function forgetPlans() {
  for (const token of [...sessions.keys()]) closeSession(token, null, 'forget');
  plans.clear();
  schedulePersist();
}

/**
 * Test seam: the module's live counters.
 *
 * The leak these exist for (A6's double-open) is invisible from the outside
 * until the fourth one has made an account permanently BUSY, so an assertion
 * has to read `activeStreams` and the per-user map directly.
 */
export function queueStreamCounters() {
  return {
    activeStreams,
    sessions: sessions.size,
    plans: plans.size,
    streamsByUser: Object.fromEntries(streamsByUser),
  };
}

// Re-exported for the route: the caller must know whether the id is even a
// candidate before asking the plan builder about it.
export { VIDEO_ID };
