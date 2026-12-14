import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launch, freePort, CHROME } from './helpers/cdp.js';
import { writeSilentM4a } from './helpers/audio-fixture.js';

// The listener page, driven in a real browser.
//
// `test/rooms.test.js` proves the page arrives with its running order in the
// HTML. Only a browser can prove the rest of the promise this surface makes: a
// guest with no account can see what is playing, what follows, what already
// played and what the room is — and all of it stays true while the host moves
// the playhead under them, on a desktop and on a phone.
//
// The suite is deliberately about *information* rather than sync (that is
// rooms-browser.test.js): the failure this guards against is a page that is
// technically in sync but reads as a bare player.

// A fresh directory per run, outside the repo: this suite writes audio
// fixtures and screenshots, and must not be able to collide with (or clean up
// after) any other suite's scratch space.
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sonora-listen-page-'));
// A free port rather than a fixed one: a crashed run must not be able to squat
// the suite's port and turn a green build red.
let BASE = '';

// Silent fixtures. 4 minutes each so a full queue is measured in hours and no
// assertion races the room's (correct) auto-advance.
const SECONDS = 240;
const NAMES = ['Alpha Song', 'Beta Song', 'Gamma Song', 'Delta Song', 'Epsilon Song',
  'Zeta Song', 'Eta Song', 'Theta Song'];
const IDS = ['dQw4w9WgXcQ', '9bZkp7q19f0', 'kJQP7kiw5Fk', 'fAuT8_dboWo',
  'OPf0YbXqDm0', 'CevxZvSJLk8', 'RgKAFK5djSk', 'JGwWNGJdvx8'];
const TRACKS = NAMES.map((title, i) => ({
  videoId: IDS[i], title, channel: `Artist ${i + 1}`, durationS: SECONDS,
}));
const queueOf = (n) => TRACKS.slice(0, n).map(({ videoId, title, channel, durationS }) => ({
  videoId, title, channel, durationS,
}));

let server;
let browser;
let PORT = 0;

const startServer = async () => {
  const proc = spawn(process.execPath, ['--no-warnings', 'src/server.js'], {
    cwd: new URL('..', import.meta.url).pathname,
    env: {
      ...process.env, PORT: String(PORT), HOST: '127.0.0.1',
      SONORA_DB: path.join(DIR, 'sonora.db'),
      SONORA_AUDIO_DIR: path.join(DIR, 'audio'),
      SONORA_SECRET: 'listen-page-secret', SONORA_PASSPHRASE: 'hunter2hunter2',
      SONORA_LOG_LEVEL: 'warn', SONORA_POT_PROVIDER: '', SONORA_JS_RUNTIME: '',
      // The add-song tests below each need their own room and none of them end
      // theirs; the production ceiling of five would answer TOO_MANY_ROOMS half
      // way through the file. The ceiling has its own test in rooms.test.js.
      SONORA_ROOM_MAX_PER_HOST: '40',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stderr.on('data', (d) => process.stderr.write(`[listen-page] ${d}`));
  for (let i = 0; i < 200; i += 1) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      const health = r.ok ? await r.json() : null;
      if (health?.pid === proc.pid) return proc;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  proc.kill('SIGKILL');
  throw new Error('the server did not come up');
};

before(async () => {
  if (!CHROME) return;
  PORT = await freePort();
  BASE = `http://127.0.0.1:${PORT}`;
  for (const t of TRACKS) writeSilentM4a(path.join(DIR, 'audio', `${t.videoId}.m4a`), { seconds: SECONDS });
  server = await startServer();
  browser = await launch(await freePort());
  await browser.addInitScript(`
    window.__errors = [];
    addEventListener('error', (e) => window.__errors.push(String(e.message ?? e.target?.src ?? 'error')));
    addEventListener('unhandledrejection', (e) => window.__errors.push('rejection: ' + String(e.reason?.message ?? e.reason)));
    // Clipboard writes are recorded rather than granted: the assertion is that
    // the page offers the shareable landing link, not that Chromium can paste.
    window.__copied = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text) => { window.__copied.push(text); } },
    });
  `);
});

after(() => {
  browser?.close();
  try { server?.kill('SIGKILL'); } catch {}
  try { fs.rmSync(DIR, { recursive: true, force: true }); } catch {}
});

/** A host session, over plain HTTP: the listener page never needs one. */
const hostCookie = async () => {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'admin', passphrase: 'hunter2hunter2', deviceId: 'listen-page', deviceName: 'Chromium' }),
  });
  assert.equal(res.status, 200, 'the host signs in');
  return (res.headers.getSetCookie?.()[0] ?? res.headers.get('set-cookie')).split(';')[0];
};

const createRoom = async (cookie, body) => {
  const res = await fetch(`${BASE}/api/rooms`, {
    method: 'POST', headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, 200, `room create: ${res.status} ${await res.clone().text()}`);
  return res.json();
};

const command = async (cookie, code, body) => {
  // A relative command (next/prev) must carry the revision it was formed on, so
  // the helper reads the room as the commanding member — the public view has no
  // guest cookie here and answers 403.
  const state = await (await fetch(`${BASE}/api/rooms/${code}/state`, { headers: { cookie } })).json();
  const res = await fetch(`${BASE}/api/rooms/${code}/command`, {
    method: 'POST', headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ rev: state.rev, ...body }),
  });
  assert.ok(res.ok, `command ${body.type}: ${res.status}`);
  return res.json();
};

/** Everything a listener is supposed to be able to read off the page. */
const view = (b) => b.eval(`({
  now: document.querySelector('#listen-queue .q-row.is-now strong')?.textContent ?? null,
  nowSub: document.querySelector('#listen-queue .q-row.is-now .q-sub')?.textContent ?? null,
  rows: [...document.querySelectorAll('#listen-queue .q-row:not(.is-now) strong')].map((n) => n.textContent),
  played: [...document.querySelectorAll('#listen-played-list .q-row strong')].map((n) => n.textContent),
  playedOpen: document.getElementById('listen-played').open,
  playedHidden: document.getElementById('listen-played').hidden,
  meta: document.getElementById('listen-queue-meta').textContent,
  count: document.getElementById('listen-queue-count').textContent,
  index: document.getElementById('listen-now-index').textContent,
  title: document.getElementById('listen-title').textContent,
  nextTitle: document.getElementById('listen-next-title').textContent,
  nextHidden: document.getElementById('listen-next-up').hidden,
  host: document.getElementById('listen-room-host').textContent,
  control: document.getElementById('listen-room-control').textContent,
  opened: document.getElementById('listen-room-started').textContent,
  status: document.getElementById('listen-status').textContent.trim(),
  sync: document.getElementById('listen-sync').textContent,
  listeners: document.getElementById('listen-listeners').textContent,
  end: document.getElementById('listen-queue-end').hidden,
  overflowX: document.documentElement.scrollWidth - innerWidth,
  errors: window.__errors,
})`);

// ── the guest add-song panel ────────────────────────────────────────────
//
// `/api/public/rooms/:code/search` reaches YouTube, so it is stubbed *inside the
// page* with the pinned response shape (the same technique test/search-ui.test.js
// uses for `/api/search`). Every other request — the command POST, the room's
// own state and stream — still goes to the real server, so "the room's queue
// really grew" is measured against the server, not against a fixture.
//
// `window.__guestSearch` is the scriptable seam: a test sets the next answer (or
// the next failure) and the stub serves it, counting its own calls.

const ADD_STUB = `(() => {
  const pass = window.fetch.bind(window);
  const fx = window.__guestSearch = {
    calls: [],
    // { status, body, text, contentType } — served on the next search.
    next: null,
    tracks: [],
    // { status, body } — answered for the next queue-add POST instead of the
    // server, for the refusals a stale page cannot reach deterministically.
    command: null,
  };
  const answer = () => {
    fx.calls.push(location.search);
    if (fx.next) {
      const n = fx.next;
      fx.next = null;
      if (n.text != null) {
        return new Response(n.text, { status: n.status ?? 500, headers: { 'content-type': n.contentType ?? 'text/plain' } });
      }
      return new Response(JSON.stringify(n.body ?? {}), {
        status: n.status ?? 200, headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ tracks: fx.tracks, cached: false }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  };
  window.fetch = async (input, init) => {
    const raw = typeof input === 'string' ? input : (input?.url ?? String(input));
    let url;
    try { url = new URL(raw, location.href); } catch { return pass(input, init); }
    const guestRoom = url.pathname.includes('/api/public/rooms/');
    if (guestRoom && url.pathname.endsWith('/search')) {
      fx.lastQuery = url.searchParams.get('q');
      return answer();
    }
    if (guestRoom && url.pathname.endsWith('/command') && fx.command) {
      const c = fx.command;
      fx.command = null;
      return new Response(JSON.stringify(c.body ?? {}), {
        status: c.status ?? 200, headers: { 'content-type': 'application/json' },
      });
    }
    return pass(input, init);
  };
  return true;
})()`;

// Record every textContent write that lands on an add button, and whether the
// button it lands on is still in the document. `addTrack` used to write its
// success state to the element the click handed it — which a snapshot-driven
// repaint of the result list replaces while the POST is in flight — so the
// guest never saw "Added" at all.
const WRITE_WATCH = `(() => {
  window.__addWrites = [];
  const desc = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent');
  Object.defineProperty(Node.prototype, 'textContent', {
    configurable: true,
    get() { return desc.get.call(this); },
    set(v) {
      const btn = this.nodeType === 1
        ? (this.matches?.('button.add-btn') ? this : this.closest?.('button.add-btn'))
        : this.parentElement?.closest?.('button.add-btn');
      if (btn) window.__addWrites.push({ label: String(v), connected: btn.isConnected });
      desc.set.call(this, v);
    },
  });
  return true;
})()`;

/** Tracks the stub will return for a query. */
const RESULT = { videoId: 'fAuT8_dboWo', title: 'Guest Pick', channel: 'Artist Pick', thumb: null, durationS: 180 };

/** Type into the add field and wait until the search it debounces to has settled. */
const typeQuery = async (b, q) => {
  await b.eval(`(() => {
    const el = document.getElementById('listen-add-input');
    el.value = ${JSON.stringify(q)};
    el.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  // The search is debounced by 350 ms and marks the list busy while it runs, so
  // waiting for a *call* (not for a fixed delay) is what makes this deterministic.
  await b.waitFor(`(window.__guestSearch?.calls.length ?? 0) > (window.__guestSearch?.settled ?? 0)`, 10_000);
  await b.eval(`window.__guestSearch.settled = window.__guestSearch.calls.length`);
  await b.waitFor(`document.getElementById('listen-add-results').getAttribute('aria-busy') !== 'true'`, 10_000);
};

/** The add panel, as the guest sees it. */
const addView = (b) => b.eval(`({
  formHidden: document.getElementById('listen-add-form').hidden,
  hint: document.getElementById('listen-add-hint').textContent,
  error: document.getElementById('listen-add-error').hidden ? null : document.getElementById('listen-add-error').textContent,
  live: document.getElementById('listen-add-live').textContent,
  rows: [...document.querySelectorAll('#listen-add-results li.add-row')].map((li) => ({
    id: li.dataset.videoId,
    title: li.querySelector('strong').textContent,
    label: li.querySelector('button.add-btn').textContent,
    disabled: li.querySelector('button.add-btn').disabled,
  })),
  errors: window.__errors,
})`);

const serverQueue = async (cookie, code) => {
  const res = await fetch(`${BASE}/api/rooms/${code}/state`, { headers: { cookie } });
  return res.json();
};

test('the listener page reads as a room: current, up next, played and the facts',
  { skip: !CHROME && 'chromium not installed' }, async () => {
    const cookie = await hostCookie();
    // Mid-way through the fourth of eight tracks: a current, four ahead, three
    // behind, and an hour of queue.
    const room = await createRoom(cookie, {
      visibility: 'public', control: 'everyone', playing: true, positionMs: 60_000,
      index: 3, queue: queueOf(8),
    });

    await browser.viewport({ width: 1280, height: 900 });
    await browser.goto(`${BASE}/l/${room.code}/live`);
    await browser.waitFor(`!!document.querySelector('#listen-queue .q-row.is-now')`, 20_000);
    await browser.waitFor(`!document.getElementById('listen-audio').paused`, 30_000);
    await browser.waitFor(`/In sync|Sync \\d|Off by/.test(document.getElementById('listen-sync').textContent)`, 20_000);

    const v = await view(browser);
    assert.deepEqual(v.errors, [], `no page errors (${v.errors})`);
    assert.equal(v.overflowX, 0, 'nothing overflows sideways');
    assert.equal(v.title, 'Delta Song', 'the now-playing title is the room’s track');
    assert.equal(v.now, 'Delta Song', 'and the queue marks the same row');
    assert.equal(v.nowSub, 'Artist 4', 'with the artist');
    assert.deepEqual(v.rows, ['Epsilon Song', 'Zeta Song', 'Eta Song', 'Theta Song'],
      'the running order is the room’s order, not a guess');
    assert.deepEqual(v.played, ['Gamma Song', 'Beta Song', 'Alpha Song'],
      'and what already played is recoverable, most recent first');
    assert.equal(v.playedHidden, false, 'the played list is offered');
    assert.equal(v.playedOpen, false, 'but collapsed: it is history, not the point');
    assert.match(v.meta, /4 up next/, `the header counts the runway (${v.meta})`);
    assert.match(v.meta, /left/, 'and estimates the time remaining');
    assert.equal(v.count, '8', 'the badge is the whole queue');
    assert.equal(v.index, 'Track 4 of 8', 'the position in the set is stated');
    assert.equal(v.nextTitle, 'Epsilon Song', 'the player side names what follows');
    assert.equal(v.nextHidden, false, 'and shows it');
    assert.equal(v.host, 'admin', 'the room names its host');
    assert.equal(v.control, 'Everyone', 'and its control policy');
    assert.match(v.opened, /Just now|min ago/, 'and how long it has been open');
    assert.equal(v.end, true, 'no end-of-queue note while there is more');
    assert.ok(Number(v.listeners) >= 1, 'the listener count is a number');
    assert.equal(v.status, 'Live', 'the stream is live');

    // Opening the history is a disclosure, not a navigation.
    await browser.eval(`document.getElementById('listen-played').open = true`);
    assert.equal((await view(browser)).played.length, 3, 'the played rows are really there');

    // The share action offers the landing link (which carries the card), not
    // the /live URL this tab happens to be on.
    await browser.eval(`document.getElementById('listen-copy').click()`);
    await browser.waitFor(`document.getElementById('listen-copy').textContent.includes('Copied')`, 5_000);
    assert.deepEqual(await browser.eval(`window.__copied`), [`${BASE}/l/${room.code}`],
      'copying shares the invitation, not the guest view');

    // ── the host moves the room; the guest's page follows in place ────────
    await browser.eval(`window.__marker = 'still-here'`);
    await command(cookie, room.code, { type: 'next' });
    await browser.waitFor(`document.querySelector('#listen-queue .q-row.is-now strong')?.textContent === 'Epsilon Song'`, 20_000);
    const after = await view(browser);
    assert.equal(await browser.eval(`window.__marker`), 'still-here',
      'the queue updates in place; the page is not rebuilt under the listener');
    assert.equal(after.now, 'Epsilon Song', 'the new current track');
    assert.deepEqual(after.played, ['Delta Song', 'Gamma Song', 'Beta Song', 'Alpha Song'],
      'the old one moved into history');
    assert.equal(after.index, 'Track 5 of 8', 'and the position advanced');
    assert.equal(after.nextTitle, 'Zeta Song', 'the up-next card moved with it');
    assert.deepEqual(after.errors, [], `still no errors (${after.errors})`);
    await browser.screenshot(path.join(DIR, 'desktop.png'));

    // A queue that runs out says so, in the queue and on the player side.
    await command(cookie, room.code, { type: 'select', index: 7 });
    await browser.waitFor(`document.getElementById('listen-queue-end').hidden === false`, 20_000);
    const last = await view(browser);
    assert.equal(last.now, 'Theta Song', 'the last track is current');
    assert.deepEqual(last.rows, [], 'with nothing after it');
    assert.equal(last.nextHidden, true, 'so the up-next card is gone');
    assert.match(last.meta, /Last track/, `and the header says so (${last.meta})`);
    assert.match(await browser.eval(`document.getElementById('listen-queue-end').textContent`), /last track/i,
      'with a note that the host can add more');
  });

test('a phone gets the same room, stacked, with a strip that keeps the track in view',
  { skip: !CHROME && 'chromium not installed' }, async () => {
    const cookie = await hostCookie();
    const room = await createRoom(cookie, {
      visibility: 'public', control: 'host', playing: true, positionMs: 10_000,
      index: 1, queue: queueOf(8),
    });

    await browser.viewport({ width: 390, height: 844, mobile: true });
    await browser.goto(`${BASE}/l/${room.code}/live`);
    await browser.waitFor(`!!document.querySelector('#listen-queue .q-row.is-now')`, 20_000);
    await browser.waitFor(`!document.getElementById('listen-audio').paused`, 30_000);
    await new Promise((r) => setTimeout(r, 400));

    const stacked = await browser.eval(`(() => {
      const player = document.getElementById('listen-player').getBoundingClientRect();
      const queue = document.querySelector('.queue-panel').getBoundingClientRect();
      const room = document.querySelector('.room-panel').getBoundingClientRect();
      return { playerBottom: player.bottom, queueTop: queue.top, roomTop: room.top,
        mini: !document.getElementById('listen-mini').hidden,
        nextUp: getComputedStyle(document.getElementById('listen-next-up')).display,
        overflowX: document.documentElement.scrollWidth - innerWidth,
        control: document.getElementById('listen-room-control').textContent };
    })()`);
    assert.ok(stacked.queueTop >= stacked.playerBottom - 1, 'the queue sits under the player');
    assert.ok(stacked.roomTop > stacked.queueTop, 'and the room facts under the queue');
    assert.equal(stacked.mini, false, 'no strip while the player is on screen');
    assert.equal(stacked.nextUp, 'none', 'the duplicate up-next card is dropped on a phone');
    assert.equal(stacked.overflowX, 0, 'no horizontal scroll at 390px');
    assert.equal(stacked.control, 'Host only', 'the policy is stated on the phone too');
    await browser.screenshot(path.join(DIR, 'mobile-top.png'));

    // Scrolling into the queue brings up the persistent strip, so the track
    // does not disappear while the listener reads what is next.
    await browser.eval(`document.querySelector('#listen-queue').scrollIntoView({ block: 'start' })`);
    await browser.waitFor(`!document.getElementById('listen-mini').hidden`, 5_000);
    const strip = await browser.eval(`({
      title: document.getElementById('listen-mini-title').textContent,
      time: document.getElementById('listen-mini-time').textContent,
      bar: document.getElementById('listen-mini-bar').style.width,
    })`);
    assert.equal(strip.title, 'Beta Song', 'the strip names the track that is playing');
    assert.match(strip.time, /^\d+:\d\d \/ 4:00$/, `and its position (${strip.time})`);
    assert.match(strip.bar, /%$/, 'and how far through it is');
    await browser.screenshot(path.join(DIR, 'mobile-queue.png'));

    // Mute is one control, in two places, and they agree.
    await browser.eval(`document.getElementById('listen-mini-mute').click()`);
    const muted = await browser.eval(`({
      volume: document.getElementById('listen-audio').volume,
      mini: document.getElementById('listen-mini-mute').getAttribute('aria-pressed'),
      main: document.getElementById('listen-mute').getAttribute('aria-pressed'),
      label: document.getElementById('listen-vol-label').textContent,
    })`);
    assert.equal(muted.volume, 0, 'the strip mutes the real element');
    assert.equal(muted.mini, 'true');
    assert.equal(muted.main, 'true', 'and the main control agrees');
    assert.equal(muted.label, 'Muted');

    // Scrolling back to the player retires the strip.
    await browser.eval(`window.scrollTo(0, 0)`);
    await browser.waitFor(`document.getElementById('listen-mini').hidden`, 5_000);
  });

test('a room that ends leaves the set list readable and says why the sound stopped',
  { skip: !CHROME && 'chromium not installed' }, async () => {
    const cookie = await hostCookie();
    const room = await createRoom(cookie, {
      visibility: 'public', control: 'everyone', playing: true, positionMs: 5_000,
      index: 0, queue: queueOf(4),
    });

    await browser.viewport({ width: 1280, height: 900 });
    await browser.goto(`${BASE}/l/${room.code}/live`);
    await browser.waitFor(`!document.getElementById('listen-audio').paused`, 30_000);

    await fetch(`${BASE}/api/rooms/${room.code}`, { method: 'DELETE', headers: { cookie } });
    await browser.waitFor(`document.getElementById('listen-status').textContent.trim() === 'Ended'`, 20_000);
    await browser.waitFor(`document.getElementById('listen-audio').paused`, 10_000);

    const ended = await browser.eval(`({
      status: document.getElementById('listen-status').textContent.trim(),
      sync: document.getElementById('listen-sync').textContent,
      start: document.getElementById('listen-start').textContent,
      disabled: document.getElementById('listen-start').disabled,
      overlay: !document.getElementById('listen-overlay').hidden,
      error: document.getElementById('listen-error').hidden ? null : document.getElementById('listen-error').textContent,
      rows: document.querySelectorAll('#listen-queue .q-row').length,
      stage: document.getElementById('listen-stage-label').textContent,
    })`);
    assert.equal(ended.status, 'Ended');
    assert.equal(ended.stage, 'Ended', 'the stage says so too, not just the badge');
    assert.equal(ended.sync, '—', 'a badge that cannot measure stops claiming a number');
    assert.match(ended.start, /ended/i, 'the button cannot restart a dead room');
    assert.equal(ended.disabled, true);
    assert.equal(ended.overlay, true);
    assert.match(ended.error ?? '', /ended/i, `the listener is told why (${ended.error})`);
    assert.equal(ended.rows, 4, 'the set list is still there to read');
    await browser.screenshot(path.join(DIR, 'desktop-ended.png'));
  });

// ── adding a song as a guest ────────────────────────────────────────────
// The one thing a guest can do to change the room. What is asserted here is the
// promise the panel makes to someone who has never seen this page: it is there
// without hunting for it, it says in words what happened, it never interrupts
// the music, and it never claims more than the server did.

/** A fresh page with the search stub installed, on a room that is playing. */
const openAddPage = async (room, { width = 390, height = 844, mobile = true } = {}) => {
  await browser.viewport({ width, height, mobile });
  const disposeSearch = await browser.addInitScript(ADD_STUB);
  const disposeWatch = await browser.addInitScript(WRITE_WATCH);
  await browser.goto(`${BASE}/l/${room.code}/live`);
  await browser.waitFor(`!!document.querySelector('#listen-queue .q-row.is-now')`, 20_000);
  await browser.waitFor(`!document.getElementById('listen-audio').paused`, 30_000);
  return async () => { await disposeSearch(); await disposeWatch(); };
};

test('the add panel is on the phone screen without scrolling, and reachable by keyboard',
  { skip: !CHROME && 'chromium not installed' }, async () => {
    const cookie = await hostCookie();
    const room = await createRoom(cookie, {
      visibility: 'public', control: 'everyone', playing: true, positionMs: 10_000,
      index: 0, queue: queueOf(3),
    });
    const dispose = await openAddPage(room);
    try {
      const panel = await browser.eval(`(() => {
        const box = document.getElementById('listen-add-panel').getBoundingClientRect();
        const input = document.getElementById('listen-add-input').getBoundingClientRect();
        const submit = document.getElementById('listen-add-submit').getBoundingClientRect();
        return {
          top: box.top, bottom: box.bottom, inputTop: input.top, inputBottom: input.bottom,
          inputHeight: input.height, submitHeight: submit.height,
          viewportHeight: innerHeight, scrollY: window.scrollY,
          placeholder: document.getElementById('listen-add-input').placeholder,
          labelled: !!document.querySelector('label[for="listen-add-input"]'),
          live: document.getElementById('listen-add-live').getAttribute('aria-live'),
          hint: document.getElementById('listen-add-hint').textContent,
          overflowX: document.documentElement.scrollWidth - innerWidth,
        };
      })()`);
      assert.equal(panel.scrollY, 0, 'measured at the top of the page');
      assert.ok(panel.top >= 0 && panel.inputBottom <= panel.viewportHeight,
        `the field is on screen without scrolling (top ${panel.top}, bottom ${panel.inputBottom}, viewport ${panel.viewportHeight})`);
      assert.ok(panel.inputHeight >= 44 && panel.submitHeight >= 44,
        `a thumb can hit it (${panel.inputHeight}px / ${panel.submitHeight}px)`);
      assert.equal(panel.labelled, true, 'the field has a label, not just a placeholder');
      assert.equal(panel.live, 'polite', 'and a live region to announce what happened');
      assert.match(panel.hint, /add/i, 'the idle state says what the field is for');
      assert.equal(panel.overflowX, 0, 'no horizontal scroll at 390px');

      // Keyboard: the field is in the tab order and takes focus, and Enter runs
      // the search without navigating (a form submit would reload the page).
      const focusable = await browser.eval(`(() => {
        const el = document.getElementById('listen-add-input');
        el.focus();
        return { active: document.activeElement === el, tabIndex: el.tabIndex, type: el.type };
      })()`);
      assert.equal(focusable.active, true, 'the field takes focus');
      assert.ok(focusable.tabIndex >= 0, 'and is in the tab order');
      assert.equal(focusable.type, 'search', 'a search field, so Escape is the browser’s own clear');
      await browser.screenshot(path.join(DIR, 'mobile-add-panel.png'));
    } finally {
      await dispose();
    }
  });

test('a guest search renders rows, and Add really adds to the room without stopping the music',
  { skip: !CHROME && 'chromium not installed' }, async () => {
    const cookie = await hostCookie();
    const room = await createRoom(cookie, {
      visibility: 'public', control: 'everyone', playing: true, positionMs: 10_000,
      index: 0, queue: queueOf(3),
    });
    const dispose = await openAddPage(room, { width: 1280, height: 900, mobile: false });
    try {
      const before = await serverQueue(cookie, room.code);
      assert.equal(before.queue.length, 3, 'the room starts with three tracks');
      await browser.eval(`window.__marker = 'still-here'`);
      await browser.eval(`window.__guestSearch.tracks = [${JSON.stringify(RESULT)}]`);

      await typeQuery(browser, 'guest pick');
      const found = await addView(browser);
      assert.deepEqual(found.rows, [{
        id: RESULT.videoId, title: RESULT.title, label: 'Add', disabled: false,
      }], 'the result is offered with an Add button');
      assert.match(found.hint, /1 song found/, `the hint counts the results (${found.hint})`);
      assert.equal(await browser.eval(`window.__guestSearch.lastQuery`), 'guest pick',
        'the query actually reached the search route');

      const audioBefore = await browser.eval(`document.getElementById('listen-audio').currentTime`);
      await browser.eval(`window.__addWrites = []`);
      await browser.eval(`document.querySelector('#listen-add-results button.add-btn').click()`);
      await browser.waitFor(`window.__addWrites.some((w) => w.label === 'Added')`, 10_000);

      // The success state must be written to a button that is still on screen.
      // Writing it to the element the click captured loses it: the room's live
      // snapshot repaints the result list while the POST is in flight, so that
      // element is detached by the time the answer arrives and the guest never
      // sees the confirmation at all.
      const writes = await browser.eval(`window.__addWrites`);
      assert.ok(writes.some((w) => w.label === 'Adding…'), `the in-flight state is shown (${JSON.stringify(writes)})`);
      const addedWrite = writes.find((w) => w.label === 'Added');
      assert.ok(addedWrite, `the button says what happened (${JSON.stringify(writes)})`);
      assert.equal(addedWrite.connected, true,
        'and it says it on a button the guest can actually see');

      const added = await addView(browser);
      assert.equal(added.rows[0].disabled, true, 'the row cannot be pressed twice');
      assert.match(added.live, /Added Guest Pick/, `which is announced (${added.live})`);
      assert.equal(added.error, null, 'with no error');

      // Once the room's own snapshot confirms the track, the row settles on the
      // queue's wording — one source of truth, not two.
      await browser.waitFor(`document.querySelector('#listen-add-results button.add-btn')?.textContent === 'In queue'`, 10_000);

      // The room's real queue, read from the server, grew by exactly one.
      const after = await serverQueue(cookie, room.code);
      assert.equal(after.queue.length, before.queue.length + 1, 'the server queue grew by one');
      assert.equal(after.queue.at(-1).videoId, RESULT.videoId, 'with the track the guest picked');

      // The page did not reload, and playback was not interrupted.
      assert.equal(await browser.eval(`window.__marker`), 'still-here', 'the page was not rebuilt');
      const audio = await browser.eval(`({
        paused: document.getElementById('listen-audio').paused,
        time: document.getElementById('listen-audio').currentTime,
        now: document.querySelector('#listen-queue .q-row.is-now strong').textContent,
      })`);
      assert.equal(audio.paused, false, 'the music never stopped');
      assert.ok(audio.time > audioBefore, `and kept advancing (${audioBefore} → ${audio.time})`);
      assert.equal(audio.now, 'Alpha Song', 'the current track did not change');

      // The queue panel follows the room, so the guest sees their own song.
      await browser.waitFor(`[...document.querySelectorAll('#listen-queue .q-row strong')]
        .some((n) => n.textContent === 'Guest Pick')`, 10_000);
      assert.deepEqual((await view(browser)).errors, [], 'no page errors');
    } finally {
      await dispose();
    }
  });

test('a result already in the room’s queue reads “In queue” and cannot be added again',
  { skip: !CHROME && 'chromium not installed' }, async () => {
    const cookie = await hostCookie();
    const room = await createRoom(cookie, {
      visibility: 'public', control: 'everyone', playing: true, positionMs: 10_000,
      index: 0, queue: queueOf(3),
    });
    const dispose = await openAddPage(room, { width: 1280, height: 900, mobile: false });
    try {
      // The stub answers with one track the room already has and one it does not.
      const [queued, fresh] = [TRACKS[1], RESULT];
      await browser.eval(`window.__guestSearch.tracks = [
        { videoId: ${JSON.stringify(queued.videoId)}, title: ${JSON.stringify(queued.title)},
          channel: ${JSON.stringify(queued.channel)}, thumb: null, durationS: ${queued.durationS} },
        ${JSON.stringify(fresh)},
      ]`);
      await typeQuery(browser, 'beta');

      const rows = (await addView(browser)).rows;
      assert.deepEqual(rows.map((r) => [r.id, r.label, r.disabled]), [
        [queued.videoId, 'In queue', true],
        [fresh.videoId, 'Add', false],
      ], 'the queued song is marked from the room’s own snapshot, and stays usable for the other');

      const before = await serverQueue(cookie, room.code);
      await browser.eval(`document.querySelector('#listen-add-results button.add-btn[disabled]').click()`);
      const after = await serverQueue(cookie, room.code);
      assert.equal(after.rev, before.rev, 'pressing a disabled row sends nothing');
      assert.deepEqual((await addView(browser)).errors, []);
    } finally {
      await dispose();
    }
  });

test('every failure the panel can meet is written in words, and Escape clears it',
  { skip: !CHROME && 'chromium not installed' }, async () => {
    const cookie = await hostCookie();
    const room = await createRoom(cookie, {
      visibility: 'public', control: 'everyone', playing: true, positionMs: 10_000,
      index: 0, queue: queueOf(3),
    });
    const dispose = await openAddPage(room, { width: 1280, height: 900, mobile: false });
    try {
      // No matches.
      await browser.eval(`window.__guestSearch.tracks = []`);
      await typeQuery(browser, 'nothing at all');
      let v = await addView(browser);
      assert.match(v.hint, /No songs found for “nothing at all”/, `no matches says so (${v.hint})`);
      assert.deepEqual(v.rows, [], 'and offers nothing to press');

      // A rate limit is its own sentence: waiting is the fix, so say so.
      await browser.eval(`window.__guestSearch.next = { status: 429, body: { error: 'Too many searches.', code: 'SEARCH_RATE_LIMITED' } }`);
      await typeQuery(browser, 'slow down');
      v = await addView(browser);
      assert.match(v.hint, /Too many searches/, `429 is written out (${v.hint})`);

      // A non-JSON 500 must not throw: the page falls back to plain words.
      await browser.eval(`window.__guestSearch.next = { status: 500, text: '<html>upstream exploded</html>' }`);
      await typeQuery(browser, 'broken');
      v = await addView(browser);
      assert.match(v.hint, /Could not search right now/, `a non-JSON 500 is handled (${v.hint})`);
      assert.deepEqual(v.errors, [], 'and raised no page error');

      // Escape clears the field and the results, and puts the hint back.
      await browser.eval(`window.__guestSearch.tracks = [${JSON.stringify(RESULT)}]`);
      await typeQuery(browser, 'guest pick');
      assert.equal((await addView(browser)).rows.length, 1);
      await browser.eval(`(() => {
        const el = document.getElementById('listen-add-input');
        el.focus();
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      })()`);
      v = await addView(browser);
      assert.equal(await browser.eval(`document.getElementById('listen-add-input').value`), '', 'Escape empties the field');
      assert.deepEqual(v.rows, [], 'and clears the results');
      assert.match(v.hint, /Type a song or artist/, `back to the idle hint (${v.hint})`);

      // An add that is refused. IN_QUEUE is answered by the command stub: on a
      // live page the row for a queued song is already disabled, so the only way
      // a real client meets this is a race with someone else's add.
      await browser.eval(`(() => {
        window.__guestSearch.tracks = [${JSON.stringify(RESULT)}];
        window.__guestSearch.command = { status: 409, body: { error: 'That track is already in the queue.', code: 'IN_QUEUE' } };
      })()`);
      await typeQuery(browser, 'guest pick');
      await browser.eval(`document.querySelector('#listen-add-results button.add-btn').click()`);
      await browser.waitFor(`!document.getElementById('listen-add-error').hidden`, 10_000);
      v = await addView(browser);
      assert.match(v.error ?? '', /already in the queue/i, `409 IN_QUEUE is written out (${v.error})`);
      assert.equal(v.rows[0].label, 'In queue', 'and the row now says why it cannot be pressed');
      assert.equal(v.rows[0].disabled, true, 'and is disabled');

      // QUEUE_FULL comes from the real server, so build a room that is full.
      const fullRoom = await createRoom(cookie, {
        visibility: 'public', control: 'everyone', playing: true, positionMs: 0,
        index: 0,
        queue: Array.from({ length: 60 }, (_, i) => ({
          videoId: `${'abcdefghij'[i % 10]}${String(i).padStart(10, '0')}`,
          title: `Filler ${i}`, channel: 'Filler', durationS: 200,
        })),
      });
      await browser.goto(`${BASE}/l/${fullRoom.code}/live`);
      await browser.waitFor(`!!document.querySelector('#listen-queue .q-row.is-now')`, 20_000);
      await browser.eval(`window.__guestSearch.tracks = [${JSON.stringify(RESULT)}]`);
      await typeQuery(browser, 'one more');
      await browser.eval(`document.querySelector('#listen-add-results button.add-btn').click()`);
      await browser.waitFor(`!document.getElementById('listen-add-error').hidden`, 10_000);
      v = await addView(browser);
      assert.match(v.error ?? '', /queue is full/i, `409 QUEUE_FULL is written out (${v.error})`);
      assert.equal(v.rows[0].label, 'Add', 'and the button is usable again — the room, not the song, was the problem');
      const fullState = await serverQueue(cookie, fullRoom.code);
      assert.equal(fullState.queue.length, 60, 'the full room stayed full');

      assert.deepEqual(v.errors, [], 'no page errors in any of the states above');
    } finally {
      await dispose();
    }
  });

test('a room that ends takes the form away and says why',
  { skip: !CHROME && 'chromium not installed' }, async () => {
    const cookie = await hostCookie();
    const room = await createRoom(cookie, {
      visibility: 'public', control: 'everyone', playing: true, positionMs: 5_000,
      index: 0, queue: queueOf(3),
    });
    const dispose = await openAddPage(room, { width: 1280, height: 900, mobile: false });
    try {
      await browser.eval(`window.__guestSearch.tracks = [${JSON.stringify(RESULT)}]`);
      await typeQuery(browser, 'guest pick');
      assert.equal((await addView(browser)).rows.length, 1, 'the panel works while the room is live');

      await fetch(`${BASE}/api/rooms/${room.code}`, { method: 'DELETE', headers: { cookie } });
      await browser.waitFor(`document.getElementById('listen-add-form').hidden === true`, 20_000);

      const v = await addView(browser);
      assert.equal(v.formHidden, true, 'the form is withdrawn');
      assert.deepEqual(v.rows, [], 'and its results with it');
      assert.match(v.hint, /ended/i, `with the reason in words (${v.hint})`);
      assert.equal(v.error, null, 'and no error banner: this is not a failure the guest caused');
      assert.deepEqual(v.errors, []);
    } finally {
      await dispose();
    }
  });

test('the add panel does not overflow a 320px phone',
  { skip: !CHROME && 'chromium not installed' }, async () => {
    const cookie = await hostCookie();
    const room = await createRoom(cookie, {
      visibility: 'public', control: 'everyone', playing: true, positionMs: 10_000,
      index: 0, queue: queueOf(3),
    });
    const dispose = await openAddPage(room, { width: 320, height: 568 });
    try {
      await browser.eval(`window.__guestSearch.tracks = [${JSON.stringify({
        ...RESULT, title: 'A Really Quite Long Song Title That Should Not Push The Button Off Screen',
        channel: 'An Equally Long Channel Name',
      })}]`);
      await typeQuery(browser, 'long');
      const narrow = await browser.eval(`(() => {
        const row = document.querySelector('#listen-add-results li.add-row');
        const btn = row?.querySelector('button.add-btn');
        const box = btn?.getBoundingClientRect();
        return {
          overflowX: document.documentElement.scrollWidth - innerWidth,
          rowRight: row?.getBoundingClientRect().right ?? null,
          buttonRight: box?.right ?? null,
          buttonLeft: box?.left ?? null,
          buttonHeight: box?.height ?? null,
          width: innerWidth,
        };
      })()`);
      assert.equal(narrow.overflowX, 0, 'the page does not scroll sideways');
      assert.ok(narrow.rowRight <= narrow.width + 0.5, `the row fits (${narrow.rowRight} of ${narrow.width})`);
      assert.ok(narrow.buttonRight <= narrow.width + 0.5 && narrow.buttonLeft >= 0,
        'and so does its button, however long the title is');
      assert.ok(narrow.buttonHeight >= 44, 'which is still a thumb-sized target');
      await browser.screenshot(path.join(DIR, 'narrow-add-panel.png'));
      assert.deepEqual((await addView(browser)).errors, []);
    } finally {
      await dispose();
    }
  });
