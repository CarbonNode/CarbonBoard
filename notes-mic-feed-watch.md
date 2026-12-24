# The mic feed watch: how a dead or chopped feed is judged and healed

Everything below this note was moved here word for word from the root `CLAUDE.md` (beside this file) on 2026-12-24. It spans `electron/chain-watch.ts` and the gate in `src/lib/store.tsx`, which is why it is a notes file and not one folder's `CLAUDE.md`. Paths in it are written from the repo root. In the root these were sub-sections of "The microphone chain", and "above" in them means the order they have here. The paragraph that closed the gate section ("Diagnosing this by hand", with the rule against playing clips as a test) stayed in the root, as did the 2026-09-19 and 2026-09-28 incidents (endpoint volumes, the output mute bit) and the watchdog scripts.

### The feed can die below JavaScript, and nothing above it can tell ??? 2026-09-15

For 75 minutes the passthrough was "healthy" by every check that existed: the right mic
captured, the AudioContext running, the `<audio>` element playing, CarbonBoard listed in the
Windows session list rendering into CABLE Input, `micwatch.log` saying `ok` every five
minutes. Peak meters on the CABLE Input endpoint read exact digital silence the whole time ???
for clips as well as the mic ??? and Rober had to point Discord at the headset directly.

Chromium shares **one physical output stream per device** across every element routed to it
(the mixer behind `setSinkId`). That stream died when the 08:52 profile switch restarted the
Windows audio engine, and it stayed dead: "playing" is a property of the element, not of the
audio, so every element routed to the cable ??? the passthrough and every clip ??? played into
nothing. Re-applying the same profile does not restart the passthrough (same label, nothing
to change), so the key press at 10:06 changed nothing either. Stopping the passthrough,
waiting, and starting it again rebuilt the sink and everything flowed.

The cure is now automatic, and it works by **signal, not state** (`electron/chain-watch.ts`):

- A resident PowerShell meter reads `IAudioMeterInformation` on the CABLE Input endpoint five
  times a second (re-opened every minute, because a meter on a re-enumerated endpoint reads
  0 forever). The renderer reports every 500 ms whether anything *should* be on the cable:
  gate open (someone speaking) or a clip playing.
- Signal expected for 3 s with nothing on the cable = dead. Heal = `mic:restart` to the
  renderer, which stops every clip, stops the passthrough, waits 800 ms and starts it. Clips
  are stopped on purpose: anything still routed to the cable keeps the dead stream referenced.
- One heal per 20 s; three failed heals inside ten minutes relaunch the app (a fresh audio
  service is all that is left to try), with a 30-minute cooldown stamp (`chain.relaunch`) so
  it cannot loop. It never acts without a live meter reading.
- Trail: `carbonboard-data/chain.log` (events only), and **`renderer.log`** ??? the renderer
  console (warnings, errors, anything mentioning the audio path) is now on disk, so the next
  silent failure comes with its own story instead of a CDP relaunch after the fact.
- `GET /api/audio/status` carries a `chain` block (`meterAlive`, `cablePeak`,
  `cableSignalAgoMs`, `expecting`, `gateOpen`, `level`, `stuckForMs`, `deadEvents`,
  `relaunches`) and `POST /api/audio/passthrough/restart` is the manual handle. `micwatch.ps1`
  logs the chain summary on every run, re-opens the passthrough as part of its heal, and
  escalates to an app restart when `stuckForMs` passes 90 s.

### The gate chopped words, and called it a dropout -- 2026-09-15 (later the same day)

The chain watch above answers "is the cable dead"; it says nothing about a cable that is
alive and carrying half of every sentence. The noise gate (`updateLevel` in `src/lib/store.tsx`)
closed the instant the level fell below `threshold - 15` and re-opened only once the next word
was already above `threshold`. Speech is full of 100-300 ms holes below any sane threshold,
so each one cut the cable and cost the first consonant of the next word -- which on the far
end of a Discord call is "the mic keeps dropping out". Discord then ran its own VAD on top of
the chopped signal.

- The gate now HOLDS 400 ms before closing (any sample back above the close threshold resets
  the clock), opens in 5 ms and releases over 60 ms, with every ramp scheduled from the current
  gain so an open cannot fight a half-finished close.
- The noise floor is sampled only once the gate has been closed for 600 ms; before, the tail
  of the last word went into the floor and dragged the threshold up mid-conversation.
- The floor is capped at 25 (threshold at 50). A gate that can no longer open is the worse
  failure: noise that gets through meets Discord's Krisp, speech that does not is simply gone.
- Every open and close is logged to `renderer.log` (`gate open lvl=.. thr=.. quiet-for=..ms`,
  `gate closed after ..ms open`). Read that first on the next "dropping out" report: many
  short opens with sub-second `quiet-for` gaps means the gate is still chopping; no lines at
  all while he is talking means the level never reaches the threshold (floor too high, or the
  wrong microphone); a healthy conversation is opens of seconds separated by gaps of seconds.
- The rest of the chain is unchanged: `micNoiseSuppression` (Chromium NS) stays on, Discord
  keeps its own sensitivity. If the gate still gets in the way, the honest next step is to turn
  it OFF (manual mode, threshold 0) and let Discord be the only gate -- but `expects()` in
  `chain-watch.ts` uses `gateOpen`, so an always-open gate must be paired with a level-based
  "expecting" or the watch will judge every quiet moment a dead feed and re-open the mic every
  20 s.

### The capture side can die too, and nothing judged it (2026-09-17)

The mic sat dead from 2026-09-16 12:47 to 2026-09-17 13:18 ??? no gate open in `renderer.log`
for 24 hours, `micwatch` "ok" every five minutes, `chain.log` empty ??? because the chain watch
only judged the OUTPUT: signal expected (gate open or a clip) and none on the cable. A capture
stream that delivers exactly zero never opens the gate, so nothing was ever "expected" and the
feed read healthy. A profile flip (which re-opens the passthrough) fixed it by hand.

`judgeCapture()` in `chain-watch.ts` closes that: with the passthrough on, the renderer's own
level meter reading **exactly 0 for 45 s** is a capture carrying nothing (a live mic on this rig
never reads below 5 even between words). It re-opens the passthrough at most every 2 min,
and **never counts towards a relaunch**. As of 2026-09-19, this fallback only re-opens
when the Windows mic meter is blind; a metered, quiet microphone is left alone. As of
2026-09-23, silence and its recovery are log-only: no "Mic is silent" / "Mic is live again"
popups, since not talking is normal. Automatic refresh timing, tray status, and proven
dead-feed/recovery alerts remain unchanged. `chain.log` lines: `SILENT  capture reads 0 for Ns ???`, `capture signal
back after Ns`. `/api/audio/status` ??? `chain.captureSilentForMs` / `captureHeals`; `micwatch`
logs `capture=signal|SILENT-Ns` on every run.

### The capture side, judged by signal too (2026-09-17, later the same day)

The exact-zero rule above did not catch the next one. 13:47: `_who3` showed the Insta360
endpoint peaking at -17 dBFS with CarbonBoard its only session, while CarbonBoard's analyser
read 0-3 of 100 and CABLE Input carried nothing. A dead Chromium capture stream still has a
little dither, so it never reads exactly 0. `mic:restart` (a re-open) did not fix it; killing
and relaunching the app did ??? same class as the 09-15 output death, one layer over.

So the capture side is now judged the way the output side is, by **signal against signal**:

- The resident meter reads TWO endpoints: CABLE Input (render) and the profile's capture mic
  (capture, by label from `carbonboard-data/chain.mic`, which `syncMicFile()` rewrites when the
  profile's mic changes; the meter re-opens on a change and every 60 s).
- `judgeCapture()`: on ticks where the mic endpoint is loud (> -30 dBFS) and the app's `peak`
  (max analyser level since its last report ??? `store.tsx` telemetry) is under 10, that tick is
  "unheard". Four loud ticks in six seconds, all unheard = **dead capture**. Any heard tick =
  alive. Quiet mic = unknown, so silence and a mic that is off never count.
- Output-dead and capture-dead share ONE escalation: re-open (20 s cooldown), three strikes in
  ten minutes ??? `app.relaunch` (30 min cooldown). `chain.log` says which: `DEAD    capture --
  mic endpoint peak=0.141 while the app's stream reads 3`. Status carries `micPeak`,
  `micMeterAlive`, `deadWhy`; the tray header reads "Mic DEAD - app hears nothing".
- The exact-zero rule stays as `judgeSilence()` (re-open only, never a relaunch).

Ground truth for the next one is still `_who3.ps1` from the desktop session: the Insta360
row with a peak and the CABLE Input row at 0.0000 is the whole diagnosis. Discord itself was
fine that afternoon once its Input Device was put back on CABLE Output ??? it had been moved
to the lapel directly as a workaround, which is why "the virtual mic isn't showing" looked
like a Discord problem first.
