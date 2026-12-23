import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { startServer, loginCookie } from './helpers/ux.js';

// The lock-time recovery paths (docs/ios-lock-playback-recovery-plan.md §2).
//
// What the device showed, and what each test here proves is fixed:
//
//   2.1  an empty playlist window used to be served as `#EXTM3U … #EXT-X-ENDLIST`
//        with no segments — end-of-stream to the media process, which makes iOS
//        close the audio session. It must be a `503` + `retry-after` instead.
//   2.2  a track in a live plan could be pruned from the audio cache while it
//        was playing (pruneTo evicts by atime; ffmpeg under relatime does not
//        move atime), which then made every cut spanning it fail into 2.1.
//   2.3  two concurrent first playlist requests leaked one set of session
//        counters each; four of them made the account permanently BUSY.
//   2.4  the poll after the idle sweeper tore the session down re-anchored at
//        the query's *load* position, so the window jumped backwards (the
//        device log's `seg/0` refetch).
//   2.5  `session.closed` and the generation were not checked where a cut
//        becomes servable, and `producing` was keyed by seq alone.

const HAS_FFMPEG = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// ── the module, driven directly ─────────────────────────────────────────
// A temp DB and audio dir of its own, exactly like test/audio.test.js: the
// cache's eviction is a property of its directory, so it has to be set before
// src/audio.js is imported.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sonora-queue-recovery-'));
const audioDir = path.join(home, 'audio');
fs.mkdirSync(audioDir, { recursive: true });
process.env.SONORA_DB = path.join(home, 'recovery.db');
process.env.SONORA_AUDIO_DIR = audioDir;
process.env.SONORA_SECRET = 'queue-recovery-test';

const audio = await import('../src/audio.js');
const qs = await import('../src/queue-stream.js');

// Fake binaries, so the module-level tests below do not depend on a real decode:
// the cut writes a token file to its last argument, the probe calls it 5 s.
const fixtures = fs.mkdtempSync(path.join(os.tmpdir(), 'sonora-queue-recovery-bins-'));
const fakeFfmpeg = path.join(fixtures, 'fake-ffmpeg.sh');
const slowFfmpeg = path.join(fixtures, 'slow-ffmpeg.sh');
const failFfmpeg = path.join(fixtures, 'fail-ffmpeg.sh');
const fakeFfprobe = path.join(fixtures, 'fake-ffprobe.sh');
const failYtdlp = path.join(fixtures, 'fail-ytdlp.sh');
fs.writeFileSync(fakeFfmpeg, '#!/bin/sh\nfor last; do :; done\nprintf "fake-ts" > "$last"\n', { mode: 0o755 });
fs.writeFileSync(slowFfmpeg, '#!/bin/sh\nsleep 0.4\nfor last; do :; done\nprintf "fake-ts" > "$last"\n', { mode: 0o755 });
fs.writeFileSync(failFfmpeg, '#!/bin/sh\necho "boom: no such input file" >&2\nexit 1\n', { mode: 0o755 });
fs.writeFileSync(fakeFfprobe, '#!/bin/sh\necho 5.0\n', { mode: 0o755 });
fs.writeFileSync(failYtdlp, '#!/bin/sh\nexit 1\n', { mode: 0o755 });

const withBins = async (bins, fn) => {
  const previous = { FFMPEG_BIN: process.env.FFMPEG_BIN, FFPROBE_BIN: process.env.FFPROBE_BIN };
  Object.assign(process.env, bins);
  try {
    return await fn();
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
};

const oneTrack = [{ videoId: 'aaaaaaaaaaa', durationMs: 120_000 }];
const counters = () => qs.queueStreamCounters();

after(async () => {
  await server?.stop();
  qs.forgetPlans();
  const dirs = [home, fixtures];
  for (const dir of dirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

// ── 0.3 the logger seam ─────────────────────────────────────────────────

test('the module reports session life cycle through its logger seam', async () => {
  const lines = [];
  const sink = (level) => (obj, msg) => lines.push({ level, msg, obj });
  qs.setQueueStreamLogger({ info: sink('info'), warn: sink('warn') });
  try {
    await withBins({ FFMPEG_BIN: fakeFfmpeg, FFPROBE_BIN: fakeFfprobe }, async () => {
      const { session, cleanup } = await qs.openQueueStream(oneTrack, 0, 801);
      const kept = await qs.attachSession('tok-log', session);
      assert.equal(kept, session);
      qs.closeSession('tok-log', null, 'test');
      await delay(20);
      await cleanup();
    });
  } finally {
    qs.setQueueStreamLogger(null);
  }
  const opened = lines.find((l) => l.msg === 'queue-stream session opened');
  assert.ok(opened, `no session-open line: ${JSON.stringify(lines)}`);
  assert.equal(opened.obj.token, 'tok-log');
  assert.equal(opened.obj.userId, 801);
  assert.equal(opened.obj.tracks, 1);
  assert.equal(opened.obj.at, 0, 'the anchor the element will load at');
  const closed = lines.find((l) => l.msg === 'queue-stream session closed');
  assert.ok(closed, 'no session-close line');
  assert.deepEqual(
    { token: closed.obj.token, reason: closed.obj.reason },
    { token: 'tok-log', reason: 'test' },
  );
  // Low volume by design: no per-segment success noise.
  assert.equal(lines.filter((l) => l.level === 'warn').length, 0, 'a healthy session warns about nothing');
});

test('a cut that fails says so once, with ffmpeg’s own reason', async () => {
  const lines = [];
  const sink = (level) => (obj, msg) => lines.push({ level, msg, obj });
  qs.setQueueStreamLogger({ info: sink('info'), warn: sink('warn') });
  try {
    await withBins({ FFMPEG_BIN: failFfmpeg, FFPROBE_BIN: fakeFfprobe }, async () => {
      const { session, cleanup } = await qs.openQueueStream(oneTrack, 0, 802);
      const kept = await qs.attachSession('tok-fail', session);
      assert.equal(kept, session);
      const meta = await qs.ensureSegment(session, 40);
      assert.equal(meta, null, 'the failed cut is a missing segment');
      qs.closeSession('tok-fail');
      await cleanup();
    });
  } finally {
    qs.setQueueStreamLogger(null);
  }
  const failed = lines.filter((l) => l.msg === 'queue-stream cut failed');
  assert.ok(failed.length > 0, `no cut-failure line: ${JSON.stringify(lines)}`);
  // One line per failed cut — the eager opening window's cuts and this one — and
  // no line for a cut that succeeded.
  const mine = failed.filter((l) => l.obj.seq === 40);
  assert.equal(mine.length, 1, 'the failed cut is reported exactly once');
  assert.equal(mine[0].obj.token, 'tok-fail');
  assert.match(mine[0].obj.stderr, /no such input file/);
  assert.ok(mine[0].obj.stderr.length <= 500, 'the stderr tail is bounded');
  // The eager opening window is cut *before* the session has a token (the route
  // attaches it afterwards), so those lines carry no token — the one cut this
  // test asked for does.
});

// ── 2.3 the double-open leak ────────────────────────────────────────────

test('a second open for one token is torn down, not leaked', async () => {
  await withBins({ FFMPEG_BIN: fakeFfmpeg, FFPROBE_BIN: fakeFfprobe }, async () => {
    const baseline = counters();
    // Two concurrent first polls: openQueueStream runs twice, as the route does.
    const [first, second] = await Promise.all([
      qs.openQueueStream(oneTrack, 0, 811),
      qs.openQueueStream(oneTrack, 0, 811),
    ]);
    try {
      assert.notEqual(first.session, second.session, 'both opens really ran');
      const winner = await qs.attachSession('tok-double', first.session);
      const again = await qs.attachSession('tok-double', second.session);
      // Whichever lost is closed, and the route carries on with the winner.
      assert.equal(winner, first.session);
      assert.equal(again, first.session, 'the token keeps the session that was already attached');
      assert.equal(second.session.closed, true, 'the loser was torn down');
      assert.equal(fs.existsSync(second.dir), false, 'and its temp dir went with it');
      const held = counters();
      assert.equal(held.activeStreams, baseline.activeStreams + 1, 'exactly one stream is counted');
      assert.equal(held.streamsByUser['811'], 1, 'and one slot against the account');
      assert.equal(held.sessions, baseline.sessions + 1);
    } finally {
      qs.closeSession('tok-double');
      // The loser's own cleanup is the only path that releases its counters; a
      // leak here is what made the fourth double-open permanent BUSY.
      await delay(20);
      assert.deepEqual(counters().activeStreams, baseline.activeStreams, 'the counters balanced');
      assert.equal(counters().streamsByUser['811'], undefined, 'and the account has its slot back');
      await first.cleanup();
      await second.cleanup();
    }
  });
});

// ── 2.2 a live plan's files are pinned against the cache prune ──────────

test('a plan file the session is cutting from survives a prune that evicts its neighbour', async (t) => {
  if (!HAS_FFMPEG) return t.skip('no ffmpeg available');
  const pinned = audio.audioPath('pppppppppp1');
  const victim = audio.audioPath('pppppppppp2');
  for (const file of [pinned, victim]) fs.writeFileSync(file, Buffer.alloc(8192));
  // Both are long past the cache's ten-minute grace — which is exactly the state
  // ffmpeg leaves a file in, because a read under relatime does not move atime.
  const old = new Date(Date.now() - 2 * 3_600_000);
  for (const file of [pinned, victim]) fs.utimesSync(file, old, old);
  const before = fs.statSync(pinned);

  await withBins({ FFMPEG_BIN: fakeFfmpeg, FFPROBE_BIN: fakeFfprobe }, async () => {
    const { session, cleanup } = await qs.openQueueStream(
      [{ videoId: 'pppppppppp1', durationMs: 120_000 }], 0, 812,
    );
    try {
      const touched = fs.statSync(pinned);
      assert.ok(Date.now() - touched.atimeMs < 60_000, 'the cut refreshed the source file’s atime');
      assert.ok(Math.abs(touched.mtimeMs - before.mtimeMs) < 5,
        'mtime is preserved, so the cache’s identity check still matches');
      // A budget of zero: every file outside the grace is a victim.
      const result = await audio.pruneCacheTo(0);
      assert.ok(result.removed >= 1, 'the prune really evicted something');
      assert.ok(fs.existsSync(pinned), 'the live plan’s source file survived');
      assert.equal(fs.existsSync(victim), false, 'an untouched file of the same age was evicted');
    } finally {
      await cleanup();
    }
  });
});

// ── 2.5 a cut from a stale anchor cannot answer a fresh ask ─────────────

test('an in-flight cut from the old anchor cannot satisfy a fresh ask', async () => {
  await withBins({ FFMPEG_BIN: slowFfmpeg, FFPROBE_BIN: fakeFfprobe }, async () => {
    const { session, cleanup } = await qs.openQueueStream(oneTrack, 0, 813);
    try {
      const stale = qs.ensureSegment(session, 5);
      await delay(30); // the cut is in flight, behind its anchor
      assert.equal(qs.maybeReposition(session, 30_000, 'k-after-cut'), true, 'the session re-anchored');
      const fresh = qs.ensureSegment(session, 5);
      const [old, now] = await Promise.all([stale, fresh]);
      assert.equal(old, null, 'the cut from the previous anchor is dropped, not shared');
      assert.ok(now, 'the fresh ask was cut');
      assert.equal(now.startMs, 30_000, 'at the new anchor, not the old one');
    } finally {
      await cleanup();
    }
  });
});

// ── 2.4 the resume position survives the idle teardown ──────────────────

test('resumeAnchor continues forward for the same load and obeys a new one', () => {
  const plan = { lastK: '1', lastConsumedMs: 18_000 };
  // The same element load, re-polled with the position it loaded at: the
  // listener is at 18 s, not at 0.
  assert.equal(qs.resumeAnchor(plan, '1', 0), 18_000);
  // Forward-only, even if a stale `at` claims more.
  assert.equal(qs.resumeAnchor(plan, '1', 999_000), 999_000);
  // A new `k` is a fresh client load: its `at` wins, backwards included.
  assert.equal(qs.resumeAnchor(plan, '2', 0), 0);
  // Nothing remembered (a fresh plan, or a poll without `k`): unchanged.
  assert.equal(qs.resumeAnchor({ lastK: null, lastConsumedMs: 0 }, '1', 3_000), 3_000);
  assert.equal(qs.resumeAnchor(plan, null, 3_000), 3_000);
  assert.equal(qs.resumeAnchor(null, '1', 3_000), 3_000);
});

test('tracksForRange names every source file a slice reads', () => {
  const tracks = [
    { videoId: 'aaaaaaaaaaa', durationMs: 10_000 },
    { videoId: 'bbbbbbbbbbb', durationMs: 20_000 },
  ];
  assert.deepEqual(qs.tracksForRange(tracks, 0, 6_000), ['aaaaaaaaaaa']);
  assert.deepEqual(qs.tracksForRange(tracks, 8_000, 12_000), ['aaaaaaaaaaa', 'bbbbbbbbbbb']);
  // A slice that wraps the end of the plan reads both ends of the list.
  assert.deepEqual(qs.tracksForRange(tracks, 28_000, 2_000), ['bbbbbbbbbbb', 'aaaaaaaaaaa']);
  assert.deepEqual(qs.tracksForRange([], 0, 1_000), []);
});

// ── the routes, against a real server ───────────────────────────────────

let server;
let cookie;

before(async () => {
  server = await startServer({
    env: {
      // A ten-minute cover, so a window is a real window.
      SONORA_QUEUE_COVER_MS: '600000',
      // The empty-window retry re-ensures source files; nothing here may reach
      // the network, and a skipped track is not what these tests are about.
      SONORA_YTDLP: failYtdlp,
    },
  });
  cookie = await loginCookie(server.base);
  if (!HAS_FFMPEG) return;
  const dir = path.join(server.dir, 'audio');
  fs.mkdirSync(dir, { recursive: true });
  for (const id of ['qqq00000005', 'qqq00000006']) {
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=45', '-c:a', 'aac', '-b:a', '64k',
      '-movflags', '+faststart', path.join(dir, `${id}.m4a`)]);
  }
});

const plan = (ids, base = null, cookieHeader = null) => fetch(`${base ?? server.base}/api/queue-stream/plan`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', cookie: cookieHeader ?? cookie },
  body: JSON.stringify({ ids }),
});

const mseq = (text) => Number(/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(text)?.[1] ?? -1);
const segsOf = (text) => [...text.matchAll(/seg\/(\d+)\.ts$/gm)].map((m) => Number(m[1]));

test('two concurrent first polls leave one session and no leaked slot', async (t) => {
  if (!HAS_FFMPEG) return t.skip('no ffmpeg available');
  // Each round is a cold open raced by two playlist requests, then closed. With
  // the leak, every round strands one of the four per-user slots, so a 429
  // appears long before the last round.
  for (let round = 0; round < 5; round += 1) {
    const { token } = await (await plan(['qqq00000005', 'qqq00000006'])).json();
    const url = `${server.base}/api/queue-stream/${token}/live.m3u8?at=0&k=1`;
    const [a, b] = await Promise.all([
      fetch(url, { headers: { cookie } }),
      fetch(url, { headers: { cookie } }),
    ]);
    assert.equal(a.status, 200, `round ${round}: first poll answered ${a.status}`);
    assert.equal(b.status, 200, `round ${round}: the racing poll answered ${b.status}`);
    const [first, second] = await Promise.all([a.text(), b.text()]);
    assert.match(first, /^#EXTM3U/);
    assert.match(second, /^#EXTM3U/);
    await fetch(`${server.base}/api/queue-stream/${token}/live.m3u8`, { method: 'DELETE', headers: { cookie } });
  }
  // If any round had leaked, the account would be at its cap by now.
  const { token } = await (await plan(['qqq00000005'])).json();
  const after = await fetch(`${server.base}/api/queue-stream/${token}/live.m3u8?at=0`, { headers: { cookie } });
  assert.equal(after.status, 200, 'five double-opens later the account still has its slots');
  await after.text();
  await fetch(`${server.base}/api/queue-stream/${token}/live.m3u8`, { method: 'DELETE', headers: { cookie } });
});

test('a poll after the idle teardown resumes where the listener was', async (t) => {
  if (!HAS_FFMPEG) return t.skip('no ffmpeg available');
  const { token } = await (await plan(['qqq00000005', 'qqq00000006'])).json();
  const url = (q) => `${server.base}/api/queue-stream/${token}/live.m3u8${q}`;

  // Load at 12 s with k=1 and consume the window. The load position is where
  // the listener is; the segments fetched after it are the *buffer*, not the
  // playhead (fetching 18 s of lead in a few hundred ms does not mean 18 s were
  // heard — conflating the two ran the server window away at ~3.5x real time,
  // see noteSegmentFetch).
  const LOAD_AT_MS = 12_000;
  const first = await (await fetch(url(`?at=${LOAD_AT_MS}&k=1`), { headers: { cookie } })).text();
  const listed = segsOf(first);
  assert.ok(listed.length >= 3, `a live playlist needs three segments: ${first}`);
  for (const seq of listed) {
    const res = await fetch(`${server.base}/api/queue-stream/${token}/seg/${seq}.ts`, { headers: { cookie } });
    assert.equal(res.status, 200);
    await res.arrayBuffer();
  }
  const played = Math.floor(LOAD_AT_MS / 6000);
  // Under a real-time clock the playhead here *is* the load position, so this
  // guards against a rewind to the query's `at=0`, not against the old
  // buffer-edge runaway (test/queue-stream-clock.test.js covers that).
  assert.ok(played >= 1, 'the load position is past the start of the plan');

  // The teardown a locked phone hits when it stays quiet past SESSION_IDLE_MS:
  // the session goes, the plan (and its remembered position) stays.
  await fetch(url(''), { method: 'DELETE', headers: { cookie } });

  // The same element load polls again with the position it *loaded* at. Before
  // 2.4 that rewound the window to segment 0 and the phone stalled.
  const resumed = await fetch(url('?at=0&k=1'), { headers: { cookie } });
  assert.equal(resumed.status, 200);
  const resumedList = await resumed.text();
  assert.ok(mseq(resumedList) >= played,
    `the window rewound to ${mseq(resumedList)} (the listener was at ${played}): ${resumedList}`);

  // A new `k` is a fresh client load, and its `at` is the truth — including a
  // deliberate backward seek.
  const seek = await (await fetch(url('?at=0&k=2'), { headers: { cookie } })).text();
  assert.equal(mseq(seek), 0, `a new load did not obey its own at: ${seek}`);
  await fetch(url(''), { method: 'DELETE', headers: { cookie } });
});

test('an unfillable window answers 503 + retry-after, never an empty ENDLIST', async (t) => {
  if (!HAS_FFMPEG) return t.skip('no ffmpeg available');
  // A server whose cuts all fail: the source file is gone from the cache, which
  // is the failure mode a prune under a live plan produces.
  const broken = await startServer({
    env: {
      SONORA_QUEUE_COVER_MS: '600000',
      SONORA_YTDLP: failYtdlp,
      FFMPEG_BIN: failFfmpeg,
      FFPROBE_BIN: fakeFfprobe,
    },
  });
  try {
    const brokenCookie = await loginCookie(broken.base);
    const dir = path.join(broken.dir, 'audio');
    fs.mkdirSync(dir, { recursive: true });
    // A real MP4 first (the plan builder only offers what the cache has and
    // validates), then gone by the time the playlist asks for a cut.
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=20', '-c:a', 'aac', '-b:a', '64k',
      '-movflags', '+faststart', path.join(dir, 'qqq00000007.m4a')]);
    const planned = await plan(['qqq00000007'], broken.base, brokenCookie);
    assert.equal(planned.status, 200);
    const { token } = await planned.json();
    fs.unlinkSync(path.join(dir, 'qqq00000007.m4a'));

    const started = Date.now();
    const res = await fetch(`${broken.base}/api/queue-stream/${token}/live.m3u8?at=0&k=1`, {
      headers: { cookie: brokenCookie },
    });
    const body = await res.text();
    assert.equal(res.status, 503, `expected 503, got ${res.status}: ${body}`);
    assert.equal(res.headers.get('retry-after'), '1', 'the media process is told to retry');
    assert.equal(JSON.parse(body).code, 'PENDING');
    assert.ok(!body.includes('#EXTM3U'), 'a live session never answers with a playlist body it cannot fill');
    assert.ok(!body.includes('#EXT-X-ENDLIST'), 'and never with ENDLIST');
    // Bounded: the retry re-ensures the source files, it does not wait for a
    // download the media process would have given up on.
    assert.ok(Date.now() - started < 15_000, `the poll blocked for ${Date.now() - started} ms`);

    // The session survives its own failure: the next poll gets the same answer
    // rather than a dead one, and a segment fetch is a retryable 404/PENDING.
    const again = await fetch(`${broken.base}/api/queue-stream/${token}/live.m3u8?at=0&k=1`, {
      headers: { cookie: brokenCookie },
    });
    assert.equal(again.status, 503);
    await again.text();
    const seg = await fetch(`${broken.base}/api/queue-stream/${token}/seg/0.ts`, { headers: { cookie: brokenCookie } });
    assert.equal(seg.status, 404, 'a segment that cannot be produced is retryable, not a 500');
    assert.equal((await seg.json()).code, 'PENDING');
    await fetch(`${broken.base}/api/queue-stream/${token}/live.m3u8`, { method: 'DELETE', headers: { cookie: brokenCookie } });
  } finally {
    await broken.stop();
  }
});