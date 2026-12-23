import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The server owns the room's playhead clock, so it must also carry a room
// across a track boundary that nobody commands. `ended` is derived, not stored:
// when the end timer fires on a playing room that really reached the end, the
// room advances to the next track (modulo the queue) exactly as a `next`
// command would — persist, bump rev, broadcast, re-arm the timer.
//
// In-process against its own database, like rooms-idle.test.js, so the timer
// can be fired deterministically without waiting out a real track.

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sonora-rooms-advance-'));
process.env.SONORA_DB = path.join(dir, 'advance.db');
process.env.SONORA_AUDIO_DIR = path.join(dir, 'audio');
process.env.SONORA_SECRET = 'rooms-advance-test';
process.env.SONORA_PASSPHRASE = 'hunter2hunter2';

const db = await import('../src/db.js');
const rooms = await import('../src/rooms.js');

const TRACK_A = { videoId: 'dQw4w9WgXcQ', title: 'First', channel: '', thumb: null, durationS: 10 };
const TRACK_B = { videoId: '9bZkp7q19f0', title: 'Second', channel: '', thumb: null, durationS: 20 };
const TRACK_C = { videoId: 'kJQP7kiw5Fk', title: 'Third', channel: '', thumb: null, durationS: 30 };

let host;

before(() => {
  host = db.createUser('host', 'host-passphrase', 'user');
});

after(() => {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
});

const responseStub = () => ({
  writes: [],
  ended: false,
  write(chunk) { this.writes.push(chunk); return true; },
  end() { this.ended = true; },
  on() {},
});

function makeRoom(code, {
  queue = [TRACK_A, TRACK_B], index = 0, positionMs = 0, playing = true,
  anchorAt = Date.now(), control = 'everyone',
} = {}) {
  db.createRoomRow({
    code,
    hostId: host.id,
    visibility: 'public',
    control,
    state: { queue, index, positionMs, anchorAt, playing },
  });
  db.addRoomMember(code, host.id, 'host');
}

/** Move the stored anchor into the past so the derived playhead is at a chosen point. */
function backdate(code, ms) {
  const row = db.getRoomRow(code);
  const state = db.parseRoomState(row);
  db.updateRoomState(code, {
    state: { ...state, anchorAt: state.anchorAt - ms },
    rev: row.rev,
    updatedAt: row.updatedAt,
  });
}

const statesOf = (res) => res.writes
  .filter((chunk) => chunk.startsWith('event: state\n'))
  .map((chunk) => JSON.parse(chunk.slice('event: state\ndata: '.length).trim()));

function captureEndTimers(fn) {
  const original = globalThis.setTimeout;
  const timers = [];
  globalThis.setTimeout = (callback, delay) => {
    const timer = { fn: callback, delay, unref() { return this; } };
    timers.push(timer);
    return timer;
  };
  try {
    return fn(timers);
  } finally {
    globalThis.setTimeout = original;
  }
}

test('a room whose track ends advances to the next track without a client command', () => {
  const code = '23456789ab';
  makeRoom(code, { queue: [TRACK_A, TRACK_B], index: 0, playing: true });
  const res = responseStub();
  const oldRev = db.getRoomRow(code).rev;

  captureEndTimers((timers) => {
    assert.ok(rooms.openStream(code, host, res));
    assert.equal(timers.length, 1, 'a playing room arms one end timer');
    res.writes.length = 0;

    backdate(code, 11_000);
    timers[0].fn();

    const fresh = db.getRoomRow(code);
    const stored = db.parseRoomState(fresh);
    assert.equal(fresh.rev, oldRev + 1, 'the automatic advance bumps the revision');
    assert.equal(stored.index, 1, 'the room moved on to the next track');
    assert.equal(stored.playing, true, 'and is playing it from the start');
    assert.equal(stored.positionMs, 0);

    const states = statesOf(res);
    assert.equal(states.length, 1, 'the new state is broadcast');
    assert.equal(states[0].index, 1);
    assert.equal(states[0].track.videoId, TRACK_B.videoId);
    assert.equal(states[0].playing, true);
    assert.equal(states[0].rev, oldRev + 1);
    assert.ok(states[0].positionMs < 1000, `starts near zero (${states[0].positionMs})`);

    assert.equal(timers.length, 2, 'the end timer is re-armed for the new track');
    assert.ok(timers[1].delay > 19_000 && timers[1].delay <= 20_100,
      `waits out the new track, not the old one (${timers[1].delay})`);

    // A client auto-next that raced the server is now stale, so it cannot skip
    // a second track.
    assert.throws(
      () => rooms.applyCommand(code, host, { type: 'next', auto: true, rev: oldRev }),
      (err) => err.status === 409 && err.code === 'STALE',
      'a late client auto-next is STALE, not a second advance',
    );
  });

  try { rooms.leaveRoom(code, host); } catch {}
});

test('the automatic advance wraps from the last track back to the first', () => {
  const code = '3456789abc';
  makeRoom(code, { queue: [TRACK_A, TRACK_B, TRACK_C], index: 2, playing: true });
  const res = responseStub();
  const oldRev = db.getRoomRow(code).rev;

  captureEndTimers((timers) => {
    assert.ok(rooms.openStream(code, host, res));
    res.writes.length = 0;
    backdate(code, 31_000);
    timers[0].fn();

    const fresh = db.getRoomRow(code);
    const stored = db.parseRoomState(fresh);
    assert.equal(fresh.rev, oldRev + 1);
    assert.equal(stored.index, 0, 'the queue wraps like a next command');
    assert.equal(stored.playing, true);
    const [state] = statesOf(res);
    assert.equal(state.track.videoId, TRACK_A.videoId);
    assert.equal(timers.length, 2);
    assert.ok(timers[1].delay > 9_000 && timers[1].delay <= 10_100,
      `the timer follows the first track (${timers[1].delay})`);
  });

  try { rooms.leaveRoom(code, host); } catch {}
});

test('a host-only room also advances itself at the track boundary', () => {
  const code = '456789abcd';
  makeRoom(code, { control: 'host', queue: [TRACK_A, TRACK_B], index: 0, playing: true });
  const res = responseStub();
  const oldRev = db.getRoomRow(code).rev;

  captureEndTimers((timers) => {
    assert.ok(rooms.openStream(code, host, res));
    res.writes.length = 0;
    backdate(code, 11_000);
    timers[0].fn();

    const fresh = db.getRoomRow(code);
    const stored = db.parseRoomState(fresh);
    assert.equal(fresh.rev, oldRev + 1);
    assert.equal(stored.index, 1, 'the clock is not a member, so the policy cannot stall it');
    assert.equal(stored.playing, true);
    assert.equal(statesOf(res).at(-1).index, 1);
  });

  try { rooms.leaveRoom(code, host); } catch {}
});

test('a paused room is never advanced by its end timer', () => {
  const code = '56789abcde';
  makeRoom(code, { queue: [TRACK_A, TRACK_B], playing: false, positionMs: 10_000 });
  const res = responseStub();

  captureEndTimers((timers) => {
    assert.ok(rooms.openStream(code, host, res));
    assert.equal(timers.length, 0, 'a paused room arms no end timer');
    res.writes.length = 0;
    backdate(code, 11_000);
    assert.equal(statesOf(res).length, 0, 'and nothing is broadcast');
  });
  const row = db.getRoomRow(code);
  const stored = db.parseRoomState(row);
  assert.equal(row.rev, 1);
  assert.equal(stored.index, 0);
  assert.equal(stored.playing, false);

  try { rooms.leaveRoom(code, host); } catch {}
});

test('a timer that fires after the room was paused does not advance it', () => {
  const code = '6789abcdef';
  makeRoom(code, { queue: [TRACK_A, TRACK_B], playing: true });
  const res = responseStub();

  captureEndTimers((timers) => {
    assert.ok(rooms.openStream(code, host, res));
    const row = db.getRoomRow(code);
    const stored = db.parseRoomState(row);
    db.updateRoomState(code, {
      state: { ...stored, playing: false, positionMs: 10_000 },
      rev: row.rev,
      updatedAt: row.updatedAt,
    });
    res.writes.length = 0;
    timers[0].fn();

    const fresh = db.getRoomRow(code);
    assert.equal(fresh.rev, row.rev, 'the revision is untouched');
    assert.equal(db.parseRoomState(fresh).index, 0, 'still on the ended track');
    assert.equal(db.parseRoomState(fresh).playing, false);
  });

  try { rooms.leaveRoom(code, host); } catch {}
});

test('an ended room is never advanced by a stale end timer', () => {
  const code = '789abcdefg';
  makeRoom(code, { queue: [TRACK_A, TRACK_B], playing: true });
  const res = responseStub();

  captureEndTimers((timers) => {
    assert.ok(rooms.openStream(code, host, res));
    const oldRev = db.getRoomRow(code).rev;
    db.endRoomRow(code);
    res.writes.length = 0;
    backdate(code, 11_000);
    timers[0].fn();

    const fresh = db.getRoomRow(code);
    assert.equal(fresh.rev, oldRev);
    assert.equal(db.parseRoomState(fresh).index, 0);
    assert.equal(statesOf(res).length, 0, 'an ended room broadcasts nothing new');
  });

  try { rooms.leaveRoom(code, host); } catch {}
});

test('an empty queue is left alone', () => {
  const code = '89abcdefgh';
  makeRoom(code, { queue: [], playing: true, positionMs: 0, anchorAt: Date.now() - 16 * 60_000 });
  const res = responseStub();

  captureEndTimers((timers) => {
    assert.ok(rooms.openStream(code, host, res));
    assert.equal(timers.length, 0, 'an empty queue has no track end to wait for');
    res.writes.length = 0;
    const row = db.getRoomRow(code);
    assert.equal(row.rev, 1);
    assert.equal(statesOf(res).length, 0);
  });

  try { rooms.leaveRoom(code, host); } catch {}
});

test('a timer whose queue was emptied in the meantime does not advance', () => {
  const code = '9abcdefghj';
  makeRoom(code, { queue: [TRACK_A, TRACK_B], playing: true });
  const res = responseStub();

  captureEndTimers((timers) => {
    assert.ok(rooms.openStream(code, host, res));
    const row = db.getRoomRow(code);
    const stored = db.parseRoomState(row);
    db.updateRoomState(code, {
      state: { ...stored, queue: [], index: 0, positionMs: 0, anchorAt: Date.now() },
      rev: row.rev,
      updatedAt: row.updatedAt,
    });
    res.writes.length = 0;
    timers[0].fn();

    const fresh = db.getRoomRow(code);
    assert.equal(fresh.rev, row.rev);
    assert.deepEqual(db.parseRoomState(fresh).queue, []);
    assert.equal(statesOf(res).length, 0);
  });

  try { rooms.leaveRoom(code, host); } catch {}
});
