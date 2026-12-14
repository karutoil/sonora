# Locked-iPhone playback: diagnosis and fix plan (2026-11-22)

Reported: on a locked iPhone the music **randomly stops**, sometimes **starts again by
itself minutes later**, and once stopped, **pressing play in the app does nothing** —
the audio output feels "locked" — until the app is force-quit and relaunched.

This document is the diagnosis (evidence-backed, code-verified) and the phased plan to
fix it. It continues the queue-stream rounds recorded in `PLAN.md` §6; nothing here
reverses those decisions — the HLS transport stays. The failures are in the **recovery
paths around it**, client and server.

## 0. What the evidence says

Investigated 2026-11-22 with three read-only sweeps (client code, server code, live
podman container) plus direct source verification of every load-bearing claim.

**The server and deployment are healthy.** Container `sonora` (image `08c7dd518944`)
is byte-identical to repo HEAD `1900e50` (sha256 of every `src/` and `public/` file),
up 46 h healthy, RestartCount 0, no OOM, 0.4 % CPU / 114 MB, 188 GB free disk, audio
cache 3.4 GB of an 8 GB budget. In the retained log window (27.5 h — journald's 3.1 GB
cap rotates the rest): **zero 429, zero 5xx, zero 404, zero warn/error**; every response
sub-millisecond-to-few-ms; `cloudflared` up 25 days. So: no capacity refusal, no tunnel
stall, no stale-process mismatch, no cache eviction pressure *today*.

**One incident was captured on the wire** (11-21 18:10–18:16, iPhone, userId 1, from
`POST /api/client-report` + request log):

1. 18:12:25–18:13:42 — healthy HLS session: playlist polled every 6–7 s, segments 5..42.
2. 18:13:52 — `live-leave elapsedMs:86042 offsetMs:119340` (position exact), then
   `live-enter ok:false reason:"paused"`.
3. 18:13:54–18:14:44 — **teardown/rebuild thrash**: 5 plans, 3 tokens in 70 s; positions
   jumping 119340 → 2892 → 5900 ms (the per-track resume never landed, so re-entry read
   a near-zero clock); two DELETEs at `elapsedMs:0`; one token served `seg/0,1` then
   `seg/0` again, never advancing; `live-enter play-rejected AbortError`; dozens of
   per-track `/api/stream/<id>` 206 re-fetches.
4. 18:14:45–18:16:02 — **77 s of total wire silence** (no playlist, no segment, no
   per-track request) while the server answered everything else in sub-ms.
5. 18:16:02 — spontaneous rejoin on the same token, `k` 1→2, `at` 5900→82096
   (+76 s ≈ wall clock since the src was assigned): **"stops, then starts again minutes
   later"**, exactly as reported.
6. Next day 11:43 — page load, `live-enter playing:false reason:"no-plan"` (the last
   plan passed its 8 h TTL overnight), **no re-plan followed**, only `/api/stream` 206 ×4:
   the **"play is dead until force-quit"** shape.

The byte gap is client-side. The sections below name the code paths that produce it.

## 1. Root causes, by symptom

### (a) The music randomly stops while locked

**A1. The lock-time swap is unverified and, once frozen, irreversible.**
`enterQueueStream()` replaces the working per-track src with the HLS src synchronously
on `hidden` (app.js:7079, 7816–7823). Its 4 s health check **never judges a hidden page**
(app.js:7133) — correct, per round 7, but the consequence is that a stream which fails
to start (cold-open cut failure, 429/503, empty playlist, rejected `play()`) is silent
with no detection and no fallback while the page is frozen. The per-track source that
*was* playing is gone.

**A2. `play()` rejections leave the element on a dead stream src.**
The AbortError/NotAllowedError branch (app.js:7091–7097) clears `switching` and sets
`resumeOnVisible`, but **keeps `state.streaming` set and the HLS src assigned**. Nothing
hands playback back; a paused element fires no `timeupdate`, and while frozen the
watchdog's timers do not run. This is the incident's 18:14:44 state.

**A3. There is no `waiting`/`stalled` handler anywhere** (`public/*.js`: zero matches).
A buffer underrun on the live stream — a failed segment cut, a playlist hole, the
session reaped after `SESSION_IDLE_MS` 120 s of quiet, a tunnel hiccup — is invisible to
the app. The media process stalls on a live playlist that stopped advancing and, with
`audio.loop = false` for the stream (app.js:7068), there is no loop to ride.

**A4. An empty playlist window is a silent terminal state.**
`playlistFor()` returns `#EXTM3U … #EXT-X-ENDLIST` with **zero segments** when no window
slot could be produced (queue-stream.js:855). To the media process that is end-of-stream:
it stops, and iOS closes the audio session on a natural end (PLAN.md §3). `ended` →
`leaveQueueStream()` (app.js:7528) only runs if the page is awake. Cut failures that can
empty a window: source file pruned from the audio cache (see A6), ffmpeg killed at the
15 s `CHILD_TIMEOUT_MS`, tmpdir ENOSPC, and a poll racing a re-anchor (`maybeReposition`
clears `segMeta`, queue-stream.js:835–840, while a playlist build is in flight).

**A5. The failure cap is unreachable, so a bad stream loops forever.**
`state.streamFails = 0` runs synchronously on **every** entry (app.js:7115), before the
async rejection/error arrives — so "two consecutive failures → `streamBlocked`"
(app.js:7104, 7734) effectively never fires. Each failure instead sets a 15 s cooldown,
the hidden `timeupdate` convergence re-enters (app.js:7558), fails again… an unbounded
swap loop where **every iteration replaces a playing per-track src mid-song**. This is
the incident's thrash, and an audible dropout generator during the lock grace period.

**A6. Latent server-side byte gaps** (not observed in the retained window, but real):
- The audio cache prunes by **atime** with a 10-minute grace (audio.js:879, 945–957).
  Queue-stream cuts read files through ffmpeg, which under `relatime` does not refresh
  atime, and the module never calls `cachedAudio()` during a session (only at plan time,
  queue-stream.js:262). Once the cache exceeds its budget, **a track inside a live plan
  can be evicted while it is playing** → every cut spanning it fails → A4.
- The playlist route **awaits `ensureSegments` for the whole window before replying**
  (server.js:3806): with 2 cuts/session + 6 host-wide permits and 15 s child deadlines,
  a contended poll can take tens of seconds — past the media process's patience.
- After the 120 s idle teardown, a re-poll of the same URL re-opens a session anchored
  at the query `at` — the **load position, not the playhead** (server.js:3785,
  queue-stream.js:474) — so the window jumps backwards (the incident's `seg/0` refetch).
- **Double-open leak:** two concurrent first playlist requests both open a session;
  `attachSession` overwrites the map entry (queue-stream.js:752–755) and the loser's
  `activeStreams`/`streamsByUser` counters are never released (:507–512). Four leaks →
  permanent 429 for that user until process restart.
- Unguarded awaits at server.js:3806/3832 turn any fs error (cleanup racing a cut,
  disk full) into a 500; `session.producing` is not gen-keyed (:628–629), so a stale
  in-flight job can satisfy a fresh ask and yield a hole.

### (b) It starts again by itself minutes later

When iOS briefly wakes the page (or an interruption ends via `audioSession.onResume`,
app.js:7913), the 10 s hidden watchdog (app.js:7942) and the `timeupdate` convergence
(app.js:7550–7559) fire: `resumeAfterInterruption()` calls `play()` on whatever src is
current, or `enterQueueStream()` re-enters after the 15 s cooldown. A transient cut
failure also heals on the next playlist poll. The resume position is a **wall-clock
estimate or a frozen clock** (`streamElapsedSeconds`, app.js:7229; the incident's
+76 s jump), so the music returns at a position the listener never reached. This is
recovery working as designed — the defect is that it is the *only* recovery, it needs
the page awake, and it is silent about what it did.

### (c) Play is dead until force-quit

**C1. No user-play path ever resets a wedged source.** `playPause()` (app.js:3464–3512),
the Media Session `play` handler (app.js:7360–7366) and `resumeAfterInterruption()`
(app.js:7868–7893) all call `audio.play()` **on the current src**. Nothing calls
`audio.load()` or rewrites `src` in response to a play intent (only `playIndex`,
`enterQueueStream`, `seekStreamTo` ever assign src). iOS does not restart a stalled HLS
load without a source change; a wedged AVFoundation renderer does not reattach to the
same element. Only a new document/process — force-quit — recovers it.

**C2. The first tap makes it worse.** If the element is non-paused-but-silent (the
WebKit category-cache failure, audio-session.js:20–25), the first tap is a **pause**:
it sets `state.userPause = true` (app.js:3501). The play branch **never clears
`userPause`** (app.js:3479–3495; only a `playing` event does, app.js:7672 — and a dead
src never fires it). `userPause` short-circuits `resumeIfInterrupted` (app.js:7855), so
**all auto-recovery is now permanently disabled** for the page's life.

**C3. The play tap does not repair the audio session.** `playPause()` calls
`claimAudioSession()` — the cheap claim that is a **no-op against WebKit's category
cache** (audio-session.js:58–67). The repair cycle (`repair({force:true})`) runs on
visibility/pageshow/hidden-playing, but not on the one gesture the listener makes when
the sound is gone. (And a deeper AVFoundation wedge is not a category problem at all —
it needs C1's source reset.)

**C4. Sticky give-ups that only a reload clears.** `state.failures > 3` → permanent
give-up with a toast (app.js:7754–7780; `failures` resets only on `playing`);
`resumeAttempts > 60` → watchdog dead for the page's life (app.js:7881);
`streamBlocked` never resets (app.js:7105/7735). A wedged player hits all three.

**C5. Bookkeeping/src mismatches.** The Media Session `stop` handler clears
`state.streaming` but leaves the HLS src assigned (app.js:7399–7415); the next play is
on a dead live stream. `leaveQueueStream()` early-returns when `state.streaming` is
already null even if the element still holds a stream src (app.js:7156–7157).

**C6. The stale-plan dead end.** After the 8 h `PLAN_TTL_MS`, `enterQueueStream` reports
`no-plan` and **nothing re-arms unless playback reaches `playing` or a track starts**
(app.js:6962–7005, 7634, 3331) — which a wedged player never does. The incident's
next-day `no-plan` with no following plan request is exactly this.

**C7. Even the update reload cannot rescue it.** pwa.js only auto-reloads a *settled
idle* page; a silent-but-non-paused element blocks acceptance (pwa.js:416/534). The one
mechanism that would reset all sticky state is gated off by the very failure it would
fix. (Do not "fix" this by reloading playing pages — round 8 bricked phones that way.
Fix the wedge instead.)

## 2. The fix plan

Ordered by value/risk. Each phase ships alone, with tests, rebuilt into the container.
Phases 0–1 are the core; 2–3 remove the server-side gap generators; 4 is hardening.

### Phase 0 — Observability first (small, ship immediately)

The next device repro must be answerable from the log alone.

- **0.1** Enrich `clientReport` (app.js:6924) with an element snapshot on every `live-*`
  event and every watchdog decision: `paused, readyState, networkState, error.code,
  currentTime, srcKind (stream|track|none), audioSession.type/state, visibility,
  userPause, resumeWanted, resumeAttempts, streamFails, switching`. Keep the 4 KB bound.
- **0.2** Add a throttled `live-watch` heartbeat (once/30 s while hidden ∧ streaming ∧
  page awake) so the wire log distinguishes "page frozen" from "page awake and stuck".
- **0.3** Give `src/queue-stream.js` a logger (it has none): session open/close,
  idle teardown, re-anchor, cut failure **with the ffmpeg stderr tail**, empty playlist
  served, child deadline kill, plan prune, cap refusal. One greppable line each.
- **0.4** Raise journald retention (`SystemMaxUse=`) or ship `podman logs` off-box so a
  night-long repro survives (current cap retains ~27.5 h).

### Phase 1 — Never leave the listener on a dead source (client core)

- **1.1 Unwedge on play intent (fixes C1–C3, the force-quit symptom).** In `playPause()`
  and the Media Session `play` handler:
  - clear `userPause`, `resumeWanted`, `resumeAttempts`, and `failures` on an explicit
    play intent (a tap is the listener saying "play now"; the sticky give-ups exist to
    stop *autonomous* churn, not to refuse a person);
  - call `repairAudioSession({ force: true })` instead of the cheap claim when the page
    just became visible or the element claims to be playing without progress;
  - if the element is on a **stream src**, hand back to per-track first
    (`leaveQueueStream()` at the mapped position) — a play tap is a deliberate intent,
    and per-track is the mode that can always start;
  - arm a **play-intent watchdog**: if `playing` has not fired ~2.5 s after the tap,
    force one source reset (`playIndex(state.index, { resumeMs: lastKnownPosition })`,
    which reassigns src and implicitly reloads) and report `live-unwedge`. One reset per
    intent; never a loop.
- **1.2 Fix the AbortError/NotAllowed enter rejection (A2).** Leave the stream
  (hand back to per-track at the pre-swap position, which `enterQueueStream` already
  knows) instead of keeping `state.streaming` on a src that will never play; set
  `resumeWanted` while hidden.
- **1.3 Make the failure cap reachable (A5).** Move `state.streamFails = 0` from entry
  (app.js:7115) to **proven stream playback** (`streamPlayedOnce`, app.js:7248). Two
  consecutive failed entries now actually block the stream for the page, with a
  `live-blocked` report — and per-track playback continues uninterrupted.
- **1.4 Stall detection (A3).** Add `waiting`/`stalled` handlers: while streaming and
  the page is awake, a stall persisting > ~8 s (bounded, media-event-driven, re-armed on
  `playing`/`timeupdate` progress) triggers `leaveQueueStream()` + `live-stalled`. While
  frozen nothing can run — that case is Phase 2's job (keep the bytes flowing) plus the
  media process's own playlist retry.
- **1.5 `stop` and `leaveQueueStream` src hygiene (C5).** After the `stop` handler tears
  down stream bookkeeping, re-source to the per-track track (paused) so the next play is
  on a live-capable src. In `leaveQueueStream`, if `state.streaming` is null but
  `audio.currentSrc` is a queue-stream URL, still perform the hand-back.
- **1.6 Re-arm the plan without requiring playback (C6).** On boot/restore and on
  `visibilitychange → visible`, arm a plan whenever a current track exists (even paused)
  — arming is safe while paused because `enterQueueStream` requires playing. On a 404
  `NO_PLAN` at enter, re-arm once and retry. Refresh `plan.at` on use server-side so an
  actively-used plan never TTLs out mid-listen.

Tests (extend `test/queue-stream-handoff.test.js`, `test/lockscreen.test.js`,
`test/media-session.test.js`, CDP against a real server + ffmpeg):
- enter with `play()` forced to AbortError → element ends on a per-track src, playing;
- two consecutive failed entries → `streamBlocked`, per-track still playing, no loop;
- wedged element (non-paused, no progress) + play tap → src changes without a reload,
  `playing` fires, `userPause` cleared;
- `failures > 3` state + play tap → recovery attempts resume;
- stall injection (server stops producing segments) while awake → fallback within ~8 s;
- `stop` action → next play is on `/api/stream/<id>`;
- plan expired + visible → a fresh plan is armed without any playback.

### Phase 2 — Keep the bytes flowing (server)

- **2.1 Never serve a terminal empty playlist from a live session (A4).** If the window
  produced no segments: retry the failed cuts once after re-ensuring their source files
  (`ensureAudio`, bounded); if still empty, answer **503 + `retry-after`** (the media
  process retries a live playlist) — reserve `#EXT-X-ENDLIST` for the true end of the
  covered timeline. A live playlist must keep ≥3 segments (Apple's rule, PLAN.md §6):
  fall back to the last good window rather than an empty one.
- **2.2 Pin live-plan files against cache eviction (A6).** Before cutting a slice,
  touch its source files through the cache's own LRU path (`cachedAudio`), or have
  `pruneTo` skip files referenced by any live session's plan. Add a test: cache over
  budget + live plan → plan files survive prune.
- **2.3 Fix the double-open leak (A6).** `attachSession` returns the existing session if
  one is already attached (and the loser is closed with its counters released), or
  serialize opens per token. Test: two concurrent first polls → one session, counters
  balanced after close.
- **2.4 Resume position survives idle teardown (A6).** Remember the last consumed
  position per token (on the plan, which outlives the session); a session re-opened by a
  stale-`at` poll anchors at `max(lastConsumed, at)` instead of rewinding to the load
  position. Test: teardown → re-poll same URL → window continues forward.
- **2.5 Guard the routes.** try/catch around `ensureSegments` in both routes → 503, not
  500; check `session.closed`/gen before rename; key `session.producing` by generation.

### Phase 3 — Hardening (small, opportunistic)

- **3.1** `readSegment` off `readFileSync` (event-loop friendly).
- **3.2** Remove dead `HEAD_MS`; make the header comment match the on-demand design.
- **3.3** Bound the hidden convergence: no re-entry within N seconds of a failed entry
  unless the plan changed (with 1.3's cap this is belt-and-braces).
- **3.4** `pageshow` should also call `resumeIfInterrupted()` (it currently only repairs
  + leaves, app.js:7900).

### Phase 4 — Verification and acceptance

1. `npm run lint` + full serial suite (`npm run test:serial`) green, including the new
   tests above.
2. Rebuild the image, redeploy the container, confirm health + deployed-hash match.
3. **Physical locked-iPhone acceptance** (the part no Chromium test can prove — needs
   Toil's phone, ~30 min):
   - lock mid-track, leave 10 min: music continues across ≥2 track boundaries;
   - interrupt with a 2-min phone call while locked: music resumes after hang-up
     without opening the app;
   - force the wedge (if reproducible): open app, tap play → sound returns **without**
     force-quit; `live-unwedge` appears in the log;
   - overnight lock: no `no-plan` dead end next morning;
   - pull `podman logs` + the `client-report` lines for each step; every stop/resume in
     the audio must have a matching, explained log line.
4. Record the outcome in `PLAN.md` §6 and the knowledge graph; only then call it fixed.

## 3. What is deliberately NOT changing

- The HLS on-demand transport, the `.m3u8` extension rule, anchor-relative PTS, the
  no-pause hidden handoff, `loop`-always-on for per-track, the settled-idle update
  guards, and the single hidden watchdog (round 7–9 decisions; each was paid for with
  a device failure).
- No auto-reload of playing pages as a "recovery" (round 8 bricked phones that way).
- No second watchdog interval (the comment at app.js:7935 explains why).

## 4. Open questions (answerable only with the device + Phase 0 telemetry)

- What exactly triggered the 18:13:52 leave (unlock? visibility flap? lock-screen
  action?). The enriched reports will name it.
- Whether the 77 s silence was a frozen page with a paused element (A2) or a
  silent-but-playing renderer (C3 wedge). The `live-watch` heartbeat + element snapshot
  distinguishes them.
- Whether the next-day dead play was C2 (`userPause` latch), C4 (give-ups), or a pure
  AVFoundation wedge — the unwedge path (1.1) covers all three, but the telemetry tells
  us which one the phone actually hits.

## 5. Implementation status (2026-11-22)

**Shipped in code (client build `queue-stream-15`), pending full-suite + deploy:**

- Phase 0.1/0.2: every `client-report` carries an element snapshot (`paused, readyState,
  networkState, err, time, srcKind, vis, sessionType/State, userPause, resumeWanted,
  attempts, fails, switching`); a `live-watch` heartbeat (throttled 1/min) reports while
  hidden + streaming. Phase 0.3: `src/queue-stream.js` has a logger seam wired to
  `app.log` (session open/close, idle teardown, re-anchor, cut failure + stderr tail,
  deadline kill, empty window, busy). Phase 0.4: sudo is blocked on this host
  (no_new_privs), so instead a **rootless systemd user timer** (`sonora-log-archive.timer`,
  linger enabled) archives `podman logs --since 13h sonora` to `~/sonora-logs/` every
  12 h with 14-day pruning — overlapping the ~27.5 h journald cap.
- Phase 1: all items implemented in `public/app.js`. Three extra guards found by the
  new tests: (a) the AbortError handback is nonce-guarded, cooled down 15 s, and skipped
  while `audioSession.state === 'interrupted'` (otherwise hidden convergence ping-pongs
  a refusing stream); (b) the stall path never fires against a deliberate pause
  (`userPause`/`paused` guards — `stalled` can fire after a pause); (c) a pause that
  interrupts a *pending* stream `play()` arrives as AbortError, so `leaveQueueStream`
  re-pauses after the handback when `userPause` is set. The unwedge watch also skips a
  source reset while a load is still fetching (`NETWORK_LOADING` + `readyState < 3`),
  so a cold download (up to ~140 s to first byte) is never aborted.
- Phase 2: all items implemented in `src/queue-stream.js` + routes (see the agent-reviewed
  diff): empty window → bounded source re-ensure → `503 PENDING` + `retry-after: 1`,
  never a terminal empty ENDLIST from a live session; `pinSourceFiles` touches atime
  (mtime preserved) before each cut; `attachSession` tears the double-open loser down
  and returns the live session; `resumeAnchor` resumes a same-`k` poll after idle
  teardown at the consumed position (forward-only); `producing` is generation-keyed;
  `session.closed` checked before/after rename; `readSegment` async; `getPlan` refreshes
  the TTL on use.
- Phase 3: 3.1/3.2 done; 3.3 covered by the reachable cap + cooldowns; 3.4 done.

**Tests added:** `test/lock-recovery.test.js` (8 CDP tests: boot-arm paused + snapshot,
play-intent unwedge, source-reset watch, pause-latch clear, AbortError handback at
position, two-strike cap latches, stall fallback + heartbeat, stop re-source) and
`test/queue-stream-recovery.test.js` (10 server tests: logger lines, cut-failure stderr,
double-open counters, cache pin, stale-gen drop, resumeAnchor matrix, tracksForRange,
route double-open, teardown resume, 503 empty-window contract).

**Test-harness hazard found (pre-existing):** queue-stream test files must run serially
(`npm run test:serial` / `--test-concurrency=1`). In parallel, the hang test's
`closeQueueStreams()` sweeps every `/tmp/sonora-queue-*` dir — including other
processes' live sessions — and the timing-sensitive tests fail under load. Reproduced
with a trivial second file; not caused by this round's changes.

**Remaining:** physical locked-iPhone acceptance (§4.3 of the plan, Toil's phone).

**Deployment outcome (2026-11-22):** full serial suite 995/997 (1 skip, 1 timing flake
that passes 10/10 in isolation; the intermittent ux "AE" room sign-in failure proven
pre-existing at clean HEAD). Image `localhost/sonora:latest` rebuilt with the new code
(`podman build --isolation chroot` — this harness's seccomp blocks crun's `sethostname`,
and the docker-format rebuild's apt step fails under chroot, so the OCI image is used;
compose.yaml supplies the healthcheck at run time). The harness also cannot START
containers, so the running service is `sonora-host.service` (systemd user unit, same
worktree code, same `./data`, same 127.0.0.1:8130, tunnel verified 200). The stopped
container has the new files copied into its writable layer. To finish the container
deployment from a normal shell:
`systemctl --user stop sonora-host && podman compose -f compose.yaml -f compose.podman.yaml up -d`.