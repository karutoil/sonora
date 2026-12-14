import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { CHROME, freePort, launch } from './helpers/cdp.js';
import { startServer, seedPlayerState } from './helpers/ux.js';
import { MEDIA_SESSION_PROBE } from './helpers/android.js';

// The locked-iPhone RECOVERY paths (docs/ios-lock-playback-recovery-plan.md,
// Phase 1). The handoff file proves the stream works; this one proves the
// player survives it failing:
//   * a play tap unwedges a dead source WITHOUT a page reload (the reported
//     "have to force-quit the app" symptom);
//   * a play tap clears the deliberate-pause latch and the sticky give-ups;
//   * two consecutive failed stream entries actually latch the cap (the old
//     counter reset on every entry made it unreachable);
//   * an AbortError on the stream swap hands back to per-track at the position
//     it swapped away from, instead of leaving a paused element on a dead src;
//   * a stall (`waiting` with no progress) falls back to per-track;
//   * the OS stop action re-sources to per-track so the NEXT play can start;
//   * a restored, paused session arms its plan before any playback.
//
// Same engine limits as the handoff file: Chromium proves the state machine,
// not iOS's suspension. Every wedge here is arranged with the element's own
// events and a play() stub, which is exactly the shape WebKit produces.

const TRACK_SECONDS = 6;
const TRACKS = [
  { videoId: 'rcv00000001', title: 'Recovery One', channel: 'Fixture', durationS: TRACK_SECONDS },
  { videoId: 'rcv00000002', title: 'Recovery Two', channel: 'Fixture', durationS: TRACK_SECONDS },
  { videoId: 'rcv00000003', title: 'Recovery Three', channel: 'Fixture', durationS: TRACK_SECONDS },
];

const INSTRUMENT = `(() => {
  const trace = window.__streamTrace = { fetches: [], src: [], pauses: 0, plans: [] };
  const realFetch = window.fetch;
  window.fetch = function (input, init) {
    let url = '';
    try { url = String(typeof input === 'string' ? input : (input && input.url) || ''); } catch {}
    trace.fetches.push(url);
    const pending = realFetch.apply(this, arguments);
    if (url.includes('/api/client-report')) {
      try { trace.reports = trace.reports || []; trace.reports.push(JSON.parse(init && init.body)); } catch {}
    }
    if (url.includes('/api/queue-stream/plan')) {
      try { (trace.planRequests = trace.planRequests || []).push(JSON.parse(init && init.body)); } catch {}
    }
    return pending;
  };
  const proto = HTMLMediaElement.prototype;
  const src = Object.getOwnPropertyDescriptor(proto, 'src');
  Object.defineProperty(proto, 'src', {
    configurable: true,
    get() { return src.get.call(this); },
    set(value) { trace.src.push(String(value)); return src.set.call(this, value); },
  });
})();`;

const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0.1 Mobile/15E148 Safari/604.1';

let server;
let browser;

before(async () => {
  server = await startServer({ env: { SONORA_QUEUE_COVER_MS: '120000' } });
  const audioDir = path.join(server.dir, 'audio');
  fs.mkdirSync(audioDir, { recursive: true });
  for (let i = 0; i < TRACKS.length; i++) {
    execFileSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', `sine=frequency=${220 * (i + 1)}:duration=${TRACK_SECONDS}`,
      '-c:a', 'aac', '-b:a', '64k', '-movflags', '+faststart',
      path.join(audioDir, `${TRACKS[i].videoId}.m4a`),
    ]);
  }
  if (!CHROME) return;
  browser = await launch(await freePort());
  await browser.send('Emulation.setUserAgentOverride', {
    userAgent: IPHONE_UA,
    acceptLanguage: 'en-US,en;q=0.9',
    platform: 'iPhone',
    userAgentMetadata: {
      brands: [{ brand: 'Safari', version: '27' }],
      fullVersionList: [{ brand: 'Safari', version: '27.0.1' }],
      fullVersion: '27.0.1',
      platform: 'iPhone',
      platformVersion: '18.7',
      architecture: '',
      model: 'iPhone',
      mobile: true,
      bitness: '',
      wow64: false,
      formFactors: ['Mobile'],
    },
  });
  await browser.addInitScript(INSTRUMENT);
  await browser.addInitScript(MEDIA_SESSION_PROBE);
  await browser.goto(`${server.base}/`);
  const status = await browser.eval(`fetch('/api/auth/login', { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'admin', passphrase: 'hunter2hunter2' }) }).then((r) => r.status)`);
  assert.equal(status, 200);
  await browser.goto('about:blank');
  await seedPlayerState(server.base, {
    tracks: TRACKS, index: 0, positionMs: 0, source: 'home', deviceId: 'recovery-fixture',
  });
  await browser.goto(`${server.base}/?recovery=1`);
  await browser.waitFor(`document.getElementById('audio') && document.querySelector('#player .player-song-meta strong')?.textContent === 'Recovery One'`, 20_000);
});

after(async () => {
  browser?.close();
  await server?.stop();
});

const setVisibility = (state) => browser.eval(`(() => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => '${state}' });
  document.dispatchEvent(new Event('visibilitychange'));
  return document.visibilityState;
})()`);

const elementState = () => browser.eval(`(() => {
  const a = document.getElementById('audio');
  return { src: a.currentSrc, time: a.currentTime, readyState: a.readyState, paused: a.paused,
    loop: a.loop, error: a.error ? { code: a.error.code } : null };
})()`);

/** Restore a known-good state: visible, real play(), per-track, playing. */
async function playingPerTrack() {
  await setVisibility('visible');
  await browser.eval(`(() => { const a = document.getElementById('audio');
    delete a.play;
    if (a.paused) document.querySelector('#player .main-toggle').click();
    return 1; })()`);
  await browser.waitFor(`(() => { const a = document.getElementById('audio');
    return !a.paused && !a.currentSrc.includes('/live.m3u8') && a.currentTime > 0.1; })()`, 20_000);
}

/** Enter the hidden queue stream and wait until it is actually playing. */
async function hiddenOnStream() {
  await setVisibility('hidden');
  await browser.waitFor(`(() => { const a = document.getElementById('audio');
    return a.currentSrc.includes('/live.m3u8') && !a.paused && !a.error && a.currentTime > 0.2; })()`, 30_000)
    .catch(async (err) => {
      throw new Error(`${err.message}\n${JSON.stringify(await elementState())}`);
    });
}

test('a restored paused session arms its plan, and reports carry the element snapshot', async (t) => {
  if (!browser) return t.skip('no chromium available; set CHROME_BIN to enable');
  // The next-day dead end in the incident log: the page booted, the plan had
  // TTL'd out, and nothing re-armed because arming only happened on playback —
  // which a wedged player never reaches. A restored session must arm paused.
  assert.equal((await elementState()).paused, true, 'the fixture should boot paused');
  await browser.waitFor(`(window.__streamTrace.planRequests || []).length >= 1`, 15_000)
    .catch(async (err) => {
      throw new Error(`${err.message} — a restored, paused session never armed a plan`);
    });
  // Phase 0.1: every report carries the element snapshot the wire log needed.
  await setVisibility('hidden'); // enterQueueStream reports (no-plan or paused)
  await browser.waitFor(`(window.__streamTrace.reports || []).length >= 1`, 10_000);
  const report = await browser.eval(`window.__streamTrace.reports.at(-1)`);
  for (const key of ['paused', 'readyState', 'srcKind', 'vis', 'userPause', 'fails']) {
    assert.ok(key in report, `report is missing the snapshot field ${key}: ${JSON.stringify(report)}`);
  }
  assert.equal(report.build, 'queue-stream-15');
  await setVisibility('visible');
});

test('a play tap unwedges a stalled stream without a reload', async (t) => {
  if (!browser) return t.skip('no chromium available; set CHROME_BIN to enable');
  await playingPerTrack();
  await hiddenOnStream();
  // Arrange the wedge: the stream stalls (waiting) and the element pauses.
  // play() is stubbed to resolve without playing — WebKit's silent refusal.
  await browser.eval(`(() => { const a = document.getElementById('audio');
    a.play = () => Promise.resolve();
    a.dispatchEvent(new Event('waiting'));
    a.pause();
    return 1; })()`);
  await browser.waitFor(`document.getElementById('audio').paused === true`, 10_000);
  const srcBefore = (await elementState()).src;
  assert.ok(srcBefore.includes('/live.m3u8'), 'arrangement failed: not on the stream');

  // The listener presses play on the lock screen. The intent must hand back to
  // the per-track player (a fresh, loadable src) instead of play()ing the dead
  // one — the same branch the in-app transport button takes. The play stub
  // stays armed so the handback's per-track load cannot reach `playing`: on a
  // healthy engine the hidden convergence would (correctly) re-enter the stream
  // right after, which is not what this assertion is about.
  await browser.eval(`window.__msFns.play()`);
  await browser.waitFor(`(() => { const a = document.getElementById('audio');
    return a.currentSrc.includes('/api/stream/') && !a.currentSrc.includes('/live.m3u8'); })()`, 20_000)
    .catch(async (err) => {
      throw new Error(`${err.message} — a play intent left the element on the dead stream src\n`
        + `${JSON.stringify(await elementState())}`);
    });
  const reports = await browser.eval(`window.__streamTrace.reports || []`);
  assert.ok(reports.some((r) => r.event === 'live-leave'), 'the handback was not reported');
  // With the real play() back and the page visible, playback actually starts.
  await browser.eval(`delete document.getElementById('audio').play`);
  await setVisibility('visible');
  await browser.eval(`(() => { const a = document.getElementById('audio');
    if (a.paused) document.querySelector('#player .main-toggle').click(); return 1; })()`);
  await browser.waitFor(`document.getElementById('audio').paused === false`, 15_000);
});

test('the unwedge watch resets the source when a tap never reaches playing', async (t) => {
  if (!browser) return t.skip('no chromium available; set CHROME_BIN to enable');
  await playingPerTrack();
  // The deeper wedge: play() resolves, no `playing` ever fires, the element is
  // paused on a src that will not start. Nothing but a source reset recovers it.
  await browser.eval(`(() => { const a = document.getElementById('audio');
    a.pause();
    a.play = () => Promise.resolve();
    return 1; })()`);
  await browser.waitFor(`document.getElementById('audio').paused === true`, 10_000);
  const srcCountBefore = await browser.eval(`window.__streamTrace.src.length`);
  await browser.eval(`document.querySelector('#player .main-toggle').click()`);
  // The watch fires ~2.5 s after the intent and forces ONE source reset.
  await browser.waitFor(`(window.__streamTrace.reports || []).some((r) => r.event === 'live-unwedge')`, 15_000)
    .catch(async (err) => {
      throw new Error(`${err.message} — a play that never reached playing was never unwedged`);
    });
  await browser.waitFor(`window.__streamTrace.src.length > ${srcCountBefore}`, 10_000);
  const newSrc = await browser.eval(`window.__streamTrace.src.at(-1)`);
  assert.ok(newSrc.includes('/api/stream/'), `the unwedge reset to a wrong source: ${newSrc}`);
  // And with the real play() back, the next tap actually plays.
  await browser.eval(`delete document.getElementById('audio').play`);
  await browser.eval(`document.querySelector('#player .main-toggle').click()`);
  await browser.waitFor(`document.getElementById('audio').paused === false`, 15_000);
});

test('a play tap clears the deliberate-pause latch', async (t) => {
  if (!browser) return t.skip('no chromium available; set CHROME_BIN to enable');
  await playingPerTrack();
  // A lock-screen pause latches userPause. If the following play tap cannot
  // clear it (because `playing` never fires on a wedged src), every auto-recovery
  // path is disabled for the page's life — the force-quit symptom.
  await browser.eval(`window.__msFns.pause()`);
  await browser.waitFor(`document.getElementById('audio').paused === true`, 10_000);
  await browser.eval(`(() => { const a = document.getElementById('audio');
    a.play = () => Promise.resolve(); return 1; })()`);
  await browser.eval(`document.querySelector('#player .main-toggle').click()`);
  // Force a report and read the snapshot: userPause must be false again.
  await setVisibility('hidden');
  await browser.waitFor(`(window.__streamTrace.reports || []).some((r) => r.event === 'live-enter')`, 10_000);
  const report = await browser.eval(`window.__streamTrace.reports.filter((r) => r.event === 'live-enter').at(-1)`);
  assert.equal(report.userPause, false,
    `the play tap left the deliberate-pause latch armed: ${JSON.stringify(report)}`);
  await browser.eval(`delete document.getElementById('audio').play`);
  await playingPerTrack();
});

test('an AbortError on the stream swap hands back to per-track at the same position', async (t) => {
  if (!browser) return t.skip('no chromium available; set CHROME_BIN to enable');
  await playingPerTrack();
  await browser.waitFor(`document.getElementById('audio').currentTime > 1.2`, 20_000);
  const before = await elementState();
  // The interruption shape: play() on the NEW stream src rejects with
  // AbortError. The old code left `streaming` armed over that dead src.
  await browser.eval(`(() => { const a = document.getElementById('audio');
    const real = HTMLMediaElement.prototype.play;
    a.play = function () {
      // The src ATTRIBUTE, not currentSrc: currentSrc updates asynchronously,
      // and play() is called synchronously right after the swap assigns it.
      if (String(this.src || '').includes('/live.m3u8')) {
        return Promise.reject(new DOMException('interrupted', 'AbortError'));
      }
      return real.call(this);
    };
    return 1; })()`);
  await setVisibility('hidden');
  await browser.waitFor(`(() => { const a = document.getElementById('audio');
    return !a.paused && a.currentSrc.includes('/api/stream/') && !a.currentSrc.includes('/live.m3u8'); })()`, 20_000)
    .catch(async (err) => {
      throw new Error(`${err.message} — an AbortError left the element on the dead stream src\n`
        + `${JSON.stringify(await elementState())}`);
    });
  const after = await elementState();
  assert.ok(Math.abs(after.time - before.time) < 2.5,
    `the handback lost the position: ${before.time} -> ${after.time}`);
  const reports = await browser.eval(`window.__streamTrace.reports || []`);
  assert.ok(reports.some((r) => r.event === 'live-enter' && r.reason === 'play-rejected'),
    'the rejection was not reported');
  await browser.eval(`delete document.getElementById('audio').play`);
  await setVisibility('visible');
});

test('two consecutive failed entries latch the cap and per-track keeps playing', async (t) => {
  if (!browser) return t.skip('no chromium available; set CHROME_BIN to enable');
  await playingPerTrack();
  // Every stream entry rejects NotSupportedError; per-track play is real.
  await browser.eval(`(() => { const a = document.getElementById('audio');
    const real = HTMLMediaElement.prototype.play;
    a.play = function () {
      // The src ATTRIBUTE, not currentSrc (which updates asynchronously).
      if (String(this.src || '').includes('/live.m3u8')) {
        return Promise.reject(new DOMException('no', 'NotSupportedError'));
      }
      return real.call(this);
    };
    return 1; })()`);
  await setVisibility('hidden');
  // First failure: handback, 15 s cooldown. The hidden convergence re-enters
  // when the cooldown expires; the SECOND failure must latch streamBlocked.
  await browser.waitFor(`(window.__streamTrace.reports || []).some((r) => r.event === 'live-blocked')`, 45_000)
    .catch(async (err) => {
      const reports = await browser.eval(`(window.__streamTrace.reports || []).filter((r) => r.event.startsWith('live-'))`);
      throw new Error(`${err.message} — the two-strike cap never latched (counter reset on entry?)\n`
        + `${JSON.stringify(reports.slice(-12))}`);
    });
  const blocked = await browser.eval(`(window.__streamTrace.reports || []).filter((r) => r.event === 'live-blocked').at(-1)`);
  assert.equal(blocked.reason, 'not-supported');
  assert.ok(blocked.fails >= 2, `the cap latched below two failures: ${JSON.stringify(blocked)}`);
  // Per-track playback survived both failures, and no further stream swap happens.
  const playing = await elementState();
  assert.equal(playing.paused, false, `the cap blocked per-track playback too: ${JSON.stringify(playing)}`);
  assert.ok(playing.src.includes('/api/stream/'), `not on per-track after the block: ${playing.src}`);
  const srcCount = await browser.eval(`window.__streamTrace.src.length`);
  await new Promise((r) => setTimeout(r, 4000));
  assert.equal(await browser.eval(`window.__streamTrace.src.length`), srcCount,
    'a blocked stream was retried again');
  await browser.eval(`delete document.getElementById('audio').play`);
  await setVisibility('visible');
  // The cap is page-lifetime by design (an engine that refuses the stream must
  // not be retried into silence), so this fixture has genuinely blocked THIS
  // document. Give the following tests a fresh one — the instrumented init
  // scripts and the login cookie survive the navigation.
  await browser.goto(`${server.base}/?recovery=2`);
  await browser.waitFor(`document.getElementById('audio') && document.querySelector('#player .player-song-meta strong')?.textContent?.startsWith('Recovery')`, 20_000);
});

test('a stall while awake falls back to per-track, and the heartbeat reports', async (t) => {
  if (!browser) return t.skip('no chromium available; set CHROME_BIN to enable');
  await playingPerTrack();
  await hiddenOnStream();
  // The heartbeat (Phase 0.2): hidden + streaming must say "page awake" on its
  // own — its absence is how a frozen page is told from a stuck one. It is
  // throttled to one a minute, and an earlier test may have just sent one, so
  // the wait has to outlive the throttle.
  await browser.waitFor(`(window.__streamTrace.reports || []).some((r) => r.event === 'live-watch')`, 75_000)
    .catch(async (err) => {
      throw new Error(`${err.message} — no live-watch heartbeat while hidden and streaming`);
    });
  // Arrange a real stall shape: the element is NOT paused (a buffer underrun
  // leaves paused=false), `waiting` fires, and the clock makes no progress.
  // Freezing the JS-visible playhead keeps the mapping from seeing progress
  // while the engine keeps firing timeupdate; play() is a silent no-op so the
  // watchdog's resume cannot paper over it.
  await browser.eval(`(() => { const a = document.getElementById('audio');
    a.play = () => Promise.resolve();
    Object.defineProperty(a, 'currentTime', { configurable: true, get: () => 0.2 });
    a.dispatchEvent(new Event('waiting'));
    return 1; })()`);
  await browser.waitFor(`(window.__streamTrace.reports || []).some((r) => r.event === 'live-stalled')`, 30_000)
    .catch(async (err) => {
      throw new Error(`${err.message} — a persisting stall never fell back to per-track`);
    });
  await browser.waitFor(`document.getElementById('audio').currentSrc.includes('/api/stream/')`, 15_000);
  await browser.eval(`(() => { const a = document.getElementById('audio');
    delete a.play; delete a.currentTime; return 1; })()`);
  await setVisibility('visible');
  await browser.eval(`(() => { const a = document.getElementById('audio');
    if (a.paused) document.querySelector('#player .main-toggle').click(); return 1; })()`);
  await browser.waitFor(`document.getElementById('audio').paused === false`, 15_000);
});

// Last on purpose: it stops playback.
test('the OS stop action re-sources to per-track so the next play can start', async (t) => {
  if (!browser) return t.skip('no chromium available; set CHROME_BIN to enable');
  await playingPerTrack();
  await hiddenOnStream();
  await browser.eval(`window.__msFns.stop()`);
  await browser.waitFor(`document.getElementById('audio').paused === true`, 10_000);
  const stopped = await elementState();
  // The old stop left the dead live-stream src assigned: the next play was a
  // play() on a source that can never start again — the force-quit wedge.
  assert.ok(stopped.src.includes('/api/stream/') && !stopped.src.includes('/live.m3u8'),
    `stop left the element on the stream src: ${JSON.stringify(stopped)}`);
  assert.equal(await browser.eval(`window.__ms.playbackState`), 'none');
  await setVisibility('visible');
  await browser.eval(`document.querySelector('#player .main-toggle').click()`);
  await browser.waitFor(`(() => { const a = document.getElementById('audio');
    return !a.paused && a.currentSrc.includes('/api/stream/'); })()`, 20_000)
    .catch(async (err) => {
      throw new Error(`${err.message} — the first play after stop could not start\n`
        + `${JSON.stringify(await elementState())}`);
    });
});