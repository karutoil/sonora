import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { startServer, loginCookie } from './helpers/ux.js';

// Plans used to live only in the server process's memory (the `plans` Map in
// src/queue-stream.js). A container restart wiped the plan a locked iPhone was
// streaming from: the page is frozen while locked, so the client cannot re-plan,
// every later playlist poll got `404 NO_PLAN`, and iOS went silent until the
// user unlocked the phone. The server must still know the plan after a restart,
// so plans are persisted to `queue-plans.json` next to the DB and loaded at boot.
//
// What each test here proves:
//   (a) a plan created on one server process is still serveable after the
//       process is SIGTERMed and a new one boots on the same data dir — and the
//       poll resumes at the remembered position (resumeAnchor), not at the
//       query's load position;
//   (b) the loader drops entries past PLAN_TTL_MS and malformed entries, while
//       keeping a fresh one;
//   (c) a corrupt file means "no plans", never a failed boot.
//
// The restart is real: startServer's stop() SIGTERMs the child and waits for the
// exit, and it removes only its own scratch dir — so pointing SONORA_DB and
// SONORA_AUDIO_DIR at a caller-owned home lets the next server boot on exactly
// the data dir the first one persised to.

const HAS_FFMPEG = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

// A yt-dlp that always fails: nothing in these tests may reach the network.
// The prefix must NOT start with "sonora-queue-": closeQueueStreams sweeps every
// such directory out of os.tmpdir() on shutdown, and these dirs must survive a
// server restart.
const fixtures = fs.mkdtempSync(path.join(os.tmpdir(), 'sonora-persist-bins-'));
const failYtdlp = path.join(fixtures, 'fail-ytdlp.sh');
fs.writeFileSync(failYtdlp, '#!/bin/sh\nexit 1\n', { mode: 0o755 });

after(() => {
  try { fs.rmSync(fixtures, { recursive: true, force: true }); } catch {}
});

/** Env that pins one server to a caller-owned data dir (survives stop()). */
const serverEnv = (home) => ({
  SONORA_DB: path.join(home, 'persist.db'),
  SONORA_AUDIO_DIR: path.join(home, 'audio'),
  // A ten-minute cover, so a window is a real window.
  SONORA_QUEUE_COVER_MS: '600000',
  SONORA_YTDLP: failYtdlp,
});

/** Where src/queue-stream.js persists plans for a DB at `home/persist.db`. */
const plansFile = (home) => path.join(home, 'queue-plans.json');

const mseq = (text) => Number(/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(text)?.[1] ?? -1);
const segsOf = (text) => [...text.matchAll(/seg\/(\d+)\.ts$/gm)].map((m) => Number(m[1]));

const plan = (base, cookie, ids) => fetch(`${base}/api/queue-stream/plan`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', cookie },
  body: JSON.stringify({ ids }),
});

// HEAD answers from the plan alone (the route returns before any session or
// ffmpeg work), so it probes exactly what the loader kept, with no audio needed.
const head = (base, cookie, token) => fetch(`${base}/api/queue-stream/${token}/live.m3u8`, {
  method: 'HEAD',
  headers: { cookie },
});

const homeDir = () => {
  // Not "sonora-queue-*" (see the fixtures note above): the home must survive
  // the first server's shutdown sweep so the second can boot on it.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sonora-persist-home-'));
  fs.mkdirSync(path.join(home, 'audio'), { recursive: true });
  return home;
};

test('a plan survives a server restart and the poll resumes where the listener was', async (t) => {
  if (!HAS_FFMPEG) return t.skip('no ffmpeg available');
  const home = homeDir();
  for (const id of ['ppp00000001', 'ppp00000002']) {
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=45', '-c:a', 'aac', '-b:a', '64k',
      '-movflags', '+faststart', path.join(home, 'audio', `${id}.m4a`)]);
  }
  const env = serverEnv(home);
  let server = await startServer({ env });
  try {
    const cookie = await loginCookie(server.base);
    const created = await plan(server.base, cookie, ['ppp00000001', 'ppp00000002']);
    const createdBody = await created.text();
    assert.equal(created.status, 200, `plan creation failed: ${createdBody}`);
    const { token } = JSON.parse(createdBody);
    assert.ok(token, 'the plan returned a token');

    // Load at 12 s with k=1 and consume the window, so the position remembered
    // on the plan (lastConsumedMs/lastK) is past the load position.
    const url = (q) => `${server.base}/api/queue-stream/${token}/live.m3u8${q}`;
    const first = await (await fetch(url('?at=12000&k=1'), { headers: { cookie } })).text();
    const listed = segsOf(first);
    assert.ok(listed.length >= 3, `a live playlist needs segments: ${first}`);
    for (const seq of listed) {
      const res = await fetch(`${server.base}/api/queue-stream/${token}/seg/${seq}.ts`, { headers: { cookie } });
      assert.equal(res.status, 200, `segment ${seq} answered ${res.status}`);
      await res.arrayBuffer();
    }

    // The restart: SIGTERM, wait for the exit, then boot again on the same dir.
    await server.stop();
    server = null;
    const file = plansFile(home);
    assert.ok(fs.existsSync(file), 'the plan was persisted next to the DB on shutdown');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    const entry = (saved.plans ?? []).find((p) => p.token === token);
    assert.ok(entry, `the token is in the persisted file: ${JSON.stringify(saved)}`);
    assert.ok(entry.userId != null, 'the owning account was persisted');
    assert.deepEqual(entry.tracks.map((x) => x.videoId).sort(), ['ppp00000001', 'ppp00000002']);
    assert.equal(entry.lastK, '1', 'the load key was persisted');
    assert.ok(entry.lastConsumedMs >= 12_000,
      `the consumed position was persisted: ${entry.lastConsumedMs}`);

    server = await startServer({ env });
    const cookie2 = await loginCookie(server.base);
    // The same element load polls again with the position it *loaded* at.
    // Before persistence this was 404 NO_PLAN and the locked phone went silent.
    const resumed = await fetch(url('?at=0&k=1'), { headers: { cookie: cookie2 } });
    const body = await resumed.text();
    assert.equal(resumed.status, 200, `expected 200 after the restart, got ${resumed.status}: ${body}`);
    assert.match(body, /^#EXTM3U/);
    // Anchored via resumeAnchor at the remembered position (>= 12 s in), not at
    // the query's at=0 — a rewind to segment 0 is the stall this feature fixes.
    assert.ok(mseq(body) >= 2,
      `the window rewound instead of resuming (media-sequence ${mseq(body)}): ${body}`);
  } finally {
    if (server) await server.stop().catch(() => {});
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('the loader drops entries past PLAN_TTL_MS and malformed ones, and keeps a fresh one', async () => {
  const home = homeDir();
  const env = serverEnv(home);
  // Phase 1: boot once on a fresh dir to learn the account id the file must
  // name (getPlan refuses a plan whose userId does not match the caller).
  let server = await startServer({ env });
  let userId;
  try {
    const cookie = await loginCookie(server.base);
    const me = await (await fetch(`${server.base}/api/me`, { headers: { cookie } })).json();
    userId = me.user.id;
    assert.ok(userId != null, 'the account id is knowable before writing the file');
  } finally {
    await server.stop();
    server = null;
  }

  // Write the file directly. PLAN_TTL_MS is 8 h in src/queue-stream.js; the
  // stale entry is 9 h old. The malformed entry has no usable tracks.
  const now = Date.now();
  const tracks = [{ videoId: 'ppp00000001', durationMs: 45_000 }];
  fs.writeFileSync(plansFile(home), JSON.stringify({
    version: 1,
    plans: [
      { token: 'fresh-token-0001', userId, tracks, at: now, lastConsumedMs: 0, lastK: null },
      { token: 'stale-token-0001', userId, tracks, at: now - 9 * 60 * 60 * 1000, lastConsumedMs: 0, lastK: null },
      { token: 'broken-token-001', userId, tracks: 'not-an-array', at: now, lastConsumedMs: 0, lastK: null },
    ],
  }));

  server = await startServer({ env });
  try {
    const cookie = await loginCookie(server.base);
    const fresh = await head(server.base, cookie, 'fresh-token-0001');
    assert.equal(fresh.status, 200, 'the fresh entry was loaded');
    const stale = await head(server.base, cookie, 'stale-token-0001');
    assert.equal(stale.status, 404, 'the entry past PLAN_TTL_MS was dropped at load');
    const broken = await head(server.base, cookie, 'broken-token-001');
    assert.equal(broken.status, 404, 'the malformed entry was dropped at load');
  } finally {
    await server.stop().catch(() => {});
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a corrupt plan file does not prevent startup', async () => {
  const home = homeDir();
  fs.writeFileSync(plansFile(home), '{"version": 1, "plans": [this is not json');
  const server = await startServer({ env: serverEnv(home) });
  try {
    // startServer only returns once /api/health answers, so a boot crash would
    // already have failed here; prove the app is fully usable regardless.
    const cookie = await loginCookie(server.base);
    const me = await fetch(`${server.base}/api/me`, { headers: { cookie } });
    assert.equal(me.status, 200, 'the server is fully up with a corrupt plan file');
    const unknown = await head(server.base, cookie, 'anything-at-all');
    assert.equal(unknown.status, 404, 'a corrupt file means no plans, not a crash');
    assert.match(server.logs.join(''), /corrupt/i,
      'the unreadable file was logged rather than swallowed silently');
  } finally {
    await server.stop().catch(() => {});
    fs.rmSync(home, { recursive: true, force: true });
  }
});
