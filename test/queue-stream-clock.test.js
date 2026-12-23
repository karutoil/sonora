import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The session clock must track the listener's playhead in real time.
//
// The bug this proves fixed: noteSegmentFetch used to set `nowMs` to the start
// of the segment just fetched. The client fetches every segment the playlist
// lists, and windowSeqs lists up to LEAD_MS ahead of the clock — so each fetch
// pushed the clock to the buffer edge, the next playlist offered LEAD_MS
// beyond that, and the window raced away from the listener at ~3.5x real time
// (production: 94 segments = 564 s of audio fetched in 190 s, then 21 s with
// no new segments, then a stall). The clock must advance by elapsed wall time
// while the client consumes, and a fetch may never push it to the buffer edge.
//
// These tests drive the module's pure clock functions directly with a fake
// Date.now, so no ffmpeg, server, or browser is involved.

// A temp DB and audio dir of its own, exactly like test/queue-stream-recovery
// .test.js: src/config.js reads the environment at import time, so it has to
// be set before src/queue-stream.js (and src/audio.js) is imported.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sonora-queue-clock-'));
process.env.SONORA_DB = path.join(home, 'clock.db');
process.env.SONORA_AUDIO_DIR = path.join(home, 'audio');
fs.mkdirSync(process.env.SONORA_AUDIO_DIR, { recursive: true });
process.env.SONORA_SECRET = 'queue-clock-test';

const { windowSeqs, noteSegmentFetch, sessionNow, SEGMENT_MS } = await import('../src/queue-stream.js');

// Mirrors the LEAD_MS constant in src/queue-stream.js (not exported).
const LEAD_MS = 3 * SEGMENT_MS;

// A fake wall clock: the module under test reads Date.now() directly.
const realDateNow = Date.now;
let fakeNow = 0;
Date.now = () => fakeNow;
const setNow = (ms) => { fakeNow = ms; };

after(() => {
  Date.now = realDateNow;
  fs.rmSync(home, { recursive: true, force: true });
});

/** The minimal session shape the clock functions read. */
const makeSession = (now) => ({
  segMeta: new Map(),
  nowMs: 0,
  lastSegAt: now,
  anchorMs: 0,
  anchorSeq: 0,
  coverEnd: 3600000,
  token: null,
});

/** Insert grid metadata for a seq the way a produced segment would carry it. */
const addMeta = (s, q) => {
  if (!s.segMeta.has(q)) {
    s.segMeta.set(q, { startMs: q * SEGMENT_MS, endMs: (q + 1) * SEGMENT_MS });
  }
};

test('the clock advances at real time, not to the buffer edge', () => {
  const T0 = 1_000_000;
  const POLL_MS = 7000;
  const POLLS = 30;
  setNow(T0);
  const s = makeSession(T0);
  const fetched = new Set();
  let highestStart = -Infinity;

  for (let poll = 0; poll < POLLS; poll += 1) {
    const wall = poll * POLL_MS; // elapsed wall time since the session opened
    setNow(T0 + wall);
    const seqs = windowSeqs(s, sessionNow(s));
    for (const q of seqs) addMeta(s, q);
    for (const q of seqs) {
      if (fetched.has(q)) continue;
      fetched.add(q);
      noteSegmentFetch(s, q);
      highestStart = Math.max(highestStart, q * SEGMENT_MS);
    }
    assert.ok(
      s.nowMs >= wall - SEGMENT_MS,
      `poll ${poll} (wall ${wall} ms): nowMs ${s.nowMs} lags real time by more than one segment`,
    );
    assert.ok(
      s.nowMs <= wall + LEAD_MS,
      `poll ${poll} (wall ${wall} ms): nowMs ${s.nowMs} runs ahead of real time + lead (${wall + LEAD_MS})`,
    );
    assert.ok(
      highestStart <= wall + LEAD_MS + SEGMENT_MS,
      `poll ${poll} (wall ${wall} ms): fetched segment start ${highestStart} beyond wall + lead + one segment (${wall + LEAD_MS + SEGMENT_MS})`,
    );
  }
});

test('a paused client freezes the clock (gap over 4 segments)', () => {
  const T0 = 5_000_000;
  setNow(T0);
  const s = makeSession(T0);
  for (let q = 0; q <= 10; q += 1) addMeta(s, q);

  // Consume two segments so the clock is somewhere non-zero.
  noteSegmentFetch(s, 0);
  setNow(T0 + 7000);
  noteSegmentFetch(s, 1);
  const frozen = s.nowMs;

  // The client stops fetching for 60 s (a pause). Once the gap passes four
  // segments the estimate must stop advancing and stay at the frozen clock;
  // before that it may project at most the gap rule allows.
  for (let step = 1; step <= 6; step += 1) {
    const gap = step * 10_000;
    setNow(T0 + 7000 + gap);
    const estimate = sessionNow(s);
    assert.ok(
      estimate <= frozen + 4 * SEGMENT_MS,
      `gap ${gap} ms: sessionNow ${estimate} advanced past the frozen clock ${frozen} + 4 segments`,
    );
    if (gap >= 4 * SEGMENT_MS) {
      assert.equal(
        estimate, frozen,
        `gap ${gap} ms (over 4 segments): sessionNow must stay frozen at ${frozen}, got ${estimate}`,
      );
    }
  }
});

test('a backward fetch never moves the clock back', () => {
  const T0 = 9_000_000;
  setNow(T0);
  const s = makeSession(T0);
  for (let q = 0; q <= 10; q += 1) addMeta(s, q);

  // The client is ahead of the clock (it fetched well past the open position).
  noteSegmentFetch(s, 5);
  setNow(T0 + 7000);
  noteSegmentFetch(s, 6);
  const before = s.nowMs;

  // A revalidation / refetch of an old segment (e.g. after a backward seek)
  // must not drag the clock back to that segment's start.
  setNow(T0 + 14_000);
  noteSegmentFetch(s, 2);
  assert.ok(
    s.nowMs >= before,
    `backward fetch moved the clock back: ${before} -> ${s.nowMs}`,
  );
  assert.notEqual(
    s.nowMs, 2 * SEGMENT_MS,
    'backward fetch snapped the clock to the old segment start',
  );
});

test('a fetch after a long pause does not fold the pause into the clock', () => {
  // The freeze side of noteSegmentFetch itself (the test above only drives
  // sessionNow): a suspended listener who resumes must not find the window
  // teleported ahead by the time they were away.
  const T0 = 13_000_000;
  setNow(T0);
  const s = makeSession(T0);
  for (let q = 0; q <= 10; q += 1) addMeta(s, q);
  noteSegmentFetch(s, 0);
  const frozen = s.nowMs;
  setNow(T0 + 60_000);
  noteSegmentFetch(s, 1);
  assert.equal(s.nowMs, frozen, `a 60 s pause moved the clock ${frozen} -> ${s.nowMs}`);
});

test('a fetch far ahead of the clock moves it to one lead behind, not to the segment', () => {
  // The repair path for a seek the re-anchor did not see: the client is
  // genuinely further along, but the clock still stays behind the buffer edge.
  const T0 = 17_000_000;
  setNow(T0);
  const s = makeSession(T0);
  addMeta(s, 10);
  noteSegmentFetch(s, 10);
  assert.equal(s.nowMs, 10 * SEGMENT_MS - LEAD_MS,
    `expected the clock at one lead behind seq 10's start, got ${s.nowMs}`);
});
