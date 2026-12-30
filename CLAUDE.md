# CarbonBoard

**This file is a router.** Every session and sub-agent loads it whole and reads it again on every step, so it keeps only how to build and deploy, and what holds whatever you touch: the microphone chain, the watchdog scripts that sit beside this file, how to diagnose the rig, and mute. On 2026-12-24 the text about one area moved, word for word, into the files listed under **Where the rest lives**: open the one that covers your work before the first edit. New area rules go in those files, not here. This file was 36.5 KB; keep it under 24,000 bytes.

## Build & Release

- Build installer: `npm run build && npx electron-builder --win`
- Installer output: `dist/CarbonBoard Setup 1.0.0.exe`
- When rebuilding the installer, always upload it to the GitHub release (`gh release`)
- **Deploying to MAINGAMINGRIG: commit, push, then Conduit `deploy { project: "cortex-console", env: "prod-carbonboard", ref: <full sha> }`**
  (Carbon Cortex `deploy.conduit.json` env `prod-carbonboard` -> `scripts/deploy-entry.ps1` -> `scripts/deploy.ps1`, 2026-11-13; the project is `cortex-console`, the ref a full CarbonBoard sha). It fast-forwards
  `C:\Programming\CarbonBoard` to the ref, builds, keeps `resources\app.asar.previous`, swaps
  `app.asar` + `app.asar.unpacked` into the installed app, starts it in the desktop session and
  passes only when `main.log` says `ready` and `:9502` answers; otherwise it restores the previous
  build. Never hand-run a build or installer on the box: Conduit's deploy guard refuses it.

## Where the rest lives (read the file before you touch its area)

Claude Code loads a folder's `CLAUDE.md` by itself when a session opens a file in that folder. A GPT session, a sub-agent, or work done on the rig through a shell, the HTTP API or a Cortex tool without opening a repo file must open it by hand. The `notes-*.md` files never load by themselves. Paths in the moved text are still written from the repo root.

<!-- icm:routes:begin -->
- `electron/CLAUDE.md` -- the main process's HTTP API and the tray: playback transport (`GET /api/playing`, `POST /api/pause` and `POST /api/stop` with a body for one clip), loudness past 100% (each clip through its own `AudioContext` + `GainNode`; close the context when the clip ends or is stopped, or the chain-watch heal cannot release the cable), the tray menu in `electron/tray.ts` (verdict header and dot, Restart mic feed, Profile / Microphone / Headphones lists, Mute mic, Reconnect Stream Decks and the stuck-deck watch in `electron/streamdeck-health.ts`) and the device picker API (`GET /api/audio/pick`; `POST /api/audio/input` sets the mic CarbonBoard CAPTURES, never the Windows default recording device, which stays CABLE Output). Read before editing anything under `electron/`, calling those routes, or reviving a Stream Deck that Windows shows and the Stream Deck app dropped (the tray's Reconnect Stream Decks, or `pnputil /restart-device` from the agent shell).
- `streamdeck/CLAUDE.md` -- the Stream Deck plugin (`streamdeck/dev.carbon.carbonboard.sdPlugin`): the Mic Mute and Mic Boost keys, the Discord Call keys (`bin/discord.js`, the StreamKit sign-in, no Discord application and no secret; `/api/discord/*` in the app is still broken), and installing the plugin or placing a key by hand. A key polls `GET /api/audio/mic`, never `/api/audio/status` (a PowerShell per call); a face drawn at runtime goes out through `encodeURIComponent`, or a `%` or `#` silently keeps the old picture; stop Stream Deck with `Stop-Process`, not `taskkill /F /T /IM StreamDeck.exe`, and check it is gone before editing a profile. Its doc is `streamdeck/README.md` (key faces, install steps). Read before touching `streamdeck/`, a Stream Deck profile on the rig, or the Discord mixer.
- `notes-mic-feed-watch.md` -- how the app judges the feed by signal and heals it (`electron/chain-watch.ts`: the meters on CABLE Input and on the mic endpoint, `judgeCapture()`, `judgeSilence()`, one re-open per 20 s, three strikes in ten minutes then a relaunch) and the noise gate (`updateLevel` in `src/lib/store.tsx`: 400 ms hold, floor capped at 25), with the incidents of 2026-09-15 and 2026-09-17 behind each. A heal stops every clip on purpose; the watch never acts without a live meter reading; an always-open gate must be paired with a level-based "expecting", or the watch re-opens the mic every 20 s. It names the trail: `chain.log`, the `gate open lvl=` lines in `renderer.log`, the `chain` block of `GET /api/audio/status`, and `POST /api/audio/passthrough/restart` as the manual handle. Read before editing `chain-watch.ts` or the gate, and on a "mic dead", "dropping out" or "silent" report before changing anything.
- `notes-groups.md` -- Groups (2026-09-18): one tile that flies out (`src/components/GroupStack.tsx`, `SoundGrid.tsx`, the phone remote `electron/web-remote.html`), the clip server owning groups (`server/server.js`, `clip-sync.ts`), drag to combine, tile size, seek on `POST /api/pause` as `action: "seek:<seconds>"`, and `imagePos`. The renderer must reload the LIBRARY on `settings:updated`, not just settings; sync writes `subCategoryId` only when the server names a group; a group that came from the server is renamed from the console, not on the desktop. Read before touching groups, the board grid, clip sync or the phone remote.
- `README.md` -- the readme from the initial commit, when the app was named Squeetboard: features, development install, and usage for a person at the window. It does not cover the microphone passthrough, the rig or the deploy; this file and the ones above are the authority on those.
<!-- icm:routes:end -->

## The microphone chain (read before touching anything in `src/lib/store.tsx`)

The app is the only thing between the physical microphone and Discord: it captures one
mic and renders it into CABLE Input, which every other app listens to. So **the app must
hold exactly one capture stream at a time**, and that stream must always be reachable
from `micStreamRef` G?????? a stream nothing holds a reference to can never be stopped again,
and it keeps the device open for the life of the process.

Two things used to break that invariant, and both are fixed (2026-09-11):

- `startMicPassthrough` stops the existing stream *before* it awaits `getUserMedia`, so
  two overlapping calls each opened a stream and only the last one was stored. Many
  things can overlap it: two `devicechange` listeners, the 30 s health check, the
  retry timers, the track-ended recovery, and the profile-switch effects. It is now
  serialised by `micStartGenRef` G?????? a start that has been superseded closes the stream it
  just opened, and `stopMicPassthrough` invalidates anything still in flight. **Keep the
  generation check immediately after every `getUserMedia` await.**
- `refreshAudioDevices` opened a real (arbitrary, non-cable) microphone on *every*
  `devicechange` and every 30 s health check, purely to unlock the device labels that
  `enumerateDevices()` hides until the page has held a mic once. That permission is
  granted once and stays granted, so it now probes only while the labels are still
  hidden. **Do not make that probe unconditional again.**

The symptom when it goes wrong is not subtle in the logs and invisible in the UI: the app
reports a healthy mic while the audio-session list shows CarbonBoard holding two capture
devices. On 2026-09-11 it held the Astro A50 headset mic for half an hour after the
profile had moved to the Insta360.

Diagnosing this by hand: `_who3.ps1` (interactive session only) lists every audio session
with its volume, mute and a peak meter, plus the endpoint meters and the default device per
role. **Do not play clips as a test** ??? the cable is Discord's microphone, everyone on the
call hears it. Let his own speech be the signal: a peak on the headset capture session with
nothing on CABLE Input is the proof.

### `micwatch.ps1` G?????? the watchdog

Runs every 5 minutes from a scheduled task, in the **interactive session** (session 0 sees
no audio sessions at all). It does not ask the app how it is doing: it reads the Windows
audio sessions via `_who2.ps1` and compares them with the profile the app says is active.
On a mismatch it re-applies the profile; if that does not clear it, it **restarts
CarbonBoard**, because re-applying a profile cannot close an orphaned stream G?????? only
ending the process can. A 30-minute cooldown (`micwatch.restart`) keeps a genuinely
broken machine from restart-looping; past that it falls back to a `msg.exe` box.
Log: `micwatch.log`.

### `micguard.ps1` ??? keeping the Cetra's own mic disabled

The ROG Cetra True Wireless SpeedNova carries playback and microphone over one 2.4 GHz
link, and the buds drop that link to a mono narrowband telephony profile the moment
**anything** opens their microphone ??? playback immediately goes tinny and robotic.
Muting does not help: a muted stream is still an open stream. That mic is never wanted
here, because the "In Ear" profile pairs the Cetras with the Insta360 lapel. So the cure
is to keep the Cetra **capture** endpoint disabled and let nothing open it.

Disabling it by hand does not stick, which is the whole reason this script exists.
Windows stores the disabled flag per **device instance**, and the instance path contains
the USB port the dongle is in ??? so moving the dongle to another port enumerates a
brand-new, *enabled* endpoint and the tinny audio is back. `micguard.ps1` re-applies it
every minute from the `CetraMicGuard` scheduled task (SYSTEM, highest, 1-minute
repetition). Unlike `micwatch` it does not need the interactive session: PnP is
session-agnostic, only audio *sessions* are not.

Safety rail, do not remove it: under `SWD\MMDEVAPI` a render endpoint is `{0.0.0.*}` and
a capture endpoint is `{0.0.1.*}`. A target must match `{0.0.1.*}` **and** a name pattern
in `$blocked`, so the guard cannot disable the headphones themselves ??? the worst a bad
pattern can do is mute a microphone. Add a device by adding a pattern; do **not**
blocklist the Astro A50, whose mic the "Headphones" profile genuinely uses.

It logs only when it acts or fails (`micguard.log`); the task's Last Run Time is the
liveness proof. Verified end to end on 2026-09-12 by re-enabling the endpoint by hand and
watching the guard put it back within 60 s.

One diagnostic trap, because it cost an hour on 2026-09-12: the symptom was first blamed
on CarbonBoard holding the wrong microphone, on the strength of the Windows per-app
privacy flag (`CapabilityAccessManager\ConsentStore\microphone`, `LastUsedTimeStop == 0`).
**That flag is per app, not per device** ??? it says an app has *a* mic open, never which
one. Two days of `micwatch.log` and the live audio-session list both showed CarbonBoard
holding only the Insta360. Use `_who2.ps1` (endpoint to PID, ground truth) instead, and
remember it must run in the interactive session.

### "Virtual mic through the A50 broken again" with every check green (2026-09-19)

Sessions were right (CarbonBoard held `Headset Microphone (3- Astro A50 Voice)`, rendered to
CABLE Input, the game held CABLE Output), the chain watch said alive, `micwatch` said `ok` --
and he could not be heard. Two faults, neither in the app's routing:

1. **The Windows endpoint volumes had been lowered.** The A50 Voice capture endpoint sat at
   **50%** and CABLE Output at **48%**. Speech reached the app at ~-36 dBFS and read **15-18**
   on the gate (threshold 12) where it read 28-45 on 09-17, so the gate opened four times in
   eighteen hours. Nothing in this app touches endpoint volume; something else lowers it (a
   game's mic slider, Discord's sensitivity, a driver re-enumeration -- unknown). Fixed by
   setting both to 100% from the interactive session (`_setvol.ps1`), and **held** from now on:
   `volguard.ps1` runs inside every `micwatch.ps1` pass and restores the active mic endpoint
   and CABLE Output to unity, logging `volume  restored <endpoint>  was 50% -> 100%` when it
   had to. That log line is the evidence for whatever is lowering it; read `micwatch.log` for
   it before blaming the app again. (Endpoint volume is the WINDOWS level -- distinct from the
   app's own `micVolume` gain and from the session volume a game sets on itself.)
2. **The capture-silence heal re-opened a healthy stream every 2 minutes, 1347 times.**
   `judgeSilence()` in `chain-watch.ts` assumed a live microphone never reads exactly 0. The
   A50's own hardware gate emits digital silence between words, so every quiet 45 s became a
   "silent capture" and every 2 min a re-open (~1.5 s of no mic each, and a word lost if he
   started talking into one). It now heals only when the Windows meter on the mic endpoint is
   **blind**; while that meter is alive, `judgeCapture()` (endpoint loud + app deaf) is the
   only judge, and a silent endpoint is left alone and reported as `silent` in the tray.

Diagnose in this order next time: `_who3.ps1` from the interactive session (which app holds
CABLE Output -- on 09-19 it was **bf6**, not Discord, which had no voice session at all), the
**endpoint `vol=`** column on the mic and on CABLE Output, then `gate open lvl=` in
`renderer.log` against the 28-45 a healthy A50 reads, then `chain.log` heal cadence.

### No game sound: the OUTPUT endpoint's mute bit, which nothing watched (2026-09-28)

"Not getting sound on maingamingrig (game sound), had to switch to mic and not virtual on
discord cause it wasnt working." Every check in this app was green and every one of them was
looking at the wrong half of the stack: the default PLAYBACK endpoint -- `Headphones (3- Astro
A50 Game)`, the default for all three roles -- was **MUTED at the Windows endpoint level while
its volume read 100%**. `_who3.ps1` names it in one line: cs2 rendering into that endpoint at
session volume 36%, wallpaper64 and CarbonBoard alongside it, and `peakMax=0.0000 active=0/240`
on every row including the endpoint meter. A muted endpoint reports full volume and perfect
sessions; only the mute bit and the dead meter say anything is wrong.

This whole chain was built around the microphone, so nothing here had ever looked at the output
side: `micwatch.ps1` checked sessions and the cable, `chain-watch.ts` metered CABLE Input and
the capture device, `volguard.ps1` held the CAPTURE endpoints at unity. The output endpoint had
no guard at all. It does now -- `volguard.ps1 -RenderOnly`, called FIRST and unconditionally from
`micwatch.ps1`, before the two early exits (CarbonBoard not answering, passthrough deliberately
off), because **game sound does not depend on the mic chain** and must be checked even when the
mic chain is down or switched off on purpose. Measured heal time: 309 ms from mute to unmuted,
and the fault is corrected within one watchdog pass (<= ~75 s).

- The guard **only clears the mute bit; it never sets the output LEVEL.** Those are deliberate per
  device (the A50 Voice endpoint runs at 37%, the Sennheisers at 36%). It logs, and leaves alone,
  a default output below 10% with apps playing -- so a zeroed level still shows up in the log
  without the guard overriding a choice.
- Escape hatch: a file named `allow-render-mute` next to the script stands the render guard down.
  Nothing here wants a muted default output, but a human is allowed to.
- The log line carries **the foreground process at the moment it was found muted**
  (`render  unmuted default output ... activeSessions=5 foreground=Discord`), because the actor
  is unproven. Reported in the same breath as a stuck Ctrl key, with Moonlight (started that
  morning), Synergy, Input Director, AnyDesk, TeamViewer and Chrome Remote Desktop all resident --
  any of which can deliver a mute keystroke or leave a modifier down, and a latched Ctrl+Alt+Shift
  also arms every one of this app's profile hotkeys. Sticky Keys was ruled out: HKCU Accessibility
  StickyKeys `Flags=510` has SKF_STICKYKEYSON (0x1) clear. `GetAsyncKeyState` read every modifier
  up by the time it was checked, so the latch had already cleared.
- `keystate.ps1` reports which modifiers Windows believes are held and `-Release` sends a KEYUP
  sweep to clear a latched one. Interactive session only: `GetAsyncKeyState` in session 0 reads
  session 0's desktop and always says "up". `renderstate.ps1` reports every render endpoint's
  volume/mute with the default marked, and `-Fix` unmutes the default one by hand.
- **The tray icon says it now.** `electron/tray.ts` polls `audioRig.isOutputMuted()` every 15 s
  (one short-lived PowerShell into `Audio.DefaultOutputMuted()`, which is why `IAudioEndpointVolume`
  is now declared in audio-rig.ts's `PS_PRELUDE` alongside `IPolicyConfig`) and paints a **muted
  mark**: the icon dimmed to 75% with a bold rimmed diagonal bar, red for a muted output, amber for a muted
  mic, both -> red. The bar WINS over the health dot, because a mute is not a health state -- it is a
  switch someone or something threw. Deliberately not a corner badge (seven pixels of mush at 16 px)
  and deliberately not a second coloured dot, since the dot already means the feed's verdict on this
  icon. The menu grows `Output is MUTED in Windows - click to unmute`, calling `unmuteOutput()`.
  The app only REPORTS and offers the one click; the healing stays in `volguard.ps1` so that exactly
  one actor does it and the two cannot fight.
  **The dim factor is 75%, and that number was measured, not guessed.** The app icon is already
  dark (16 px opaque pixels: median luminance 65, p90 138), so the first cut at 40% took the body
  to a median of ~24 against a ~28 taskbar -- the icon vanished and left a bar floating on the
  taskbar. At 75% the body sits at median 44 with the mark still 74 of 256 pixels. Verify a change
  to it with `_iconpreview.js` (`electron _iconpreview.js` through the launcher, since it needs the
  desktop session): it renders every tray state to `_iconpreview.png` and `_icon16_<n>.png` through
  the real nativeImage path, so the icon can be LOOKED at without muting anything live.
- **Read the output endpoint before believing a "no sound" report is about the app.** Endpoint
  volume and mute are the Windows layer; nothing in this app sets them, and two separate faults
  now (capture at 50% on 09-19, render muted on 09-28) have been exactly that layer.

### CarbonBoard did not start at logon (2026-09-16) ??? what the logs could and could not say

Boot 09:38:29, logon 09:39:07, `micwatch` popped "CarbonBoard is not running - your Discord mic is
dead" at 09:40:37 and then did nothing; `_watchdog.ps1` (logon trigger, repeat 2 min) started it at
09:40:35. Nothing from the app itself between logon and that start ??? no renderer.log, no chain.log
"start watching" ??? so the main process either never launched from the Run key or died before
`whenReady`, and there was no main-process log to say which. Three changes:
- `electron/main.ts` `bootLog()` ??? `carbonboard-data/main.log`: start (version, exe, argv), lock
  handoff, ready, before-quit, render/child-process-gone, uncaught errors. **Read this first** the
  next time the app is missing at logon.
- `micwatch.ps1` DOWN branch now STARTS CarbonBoard (or restarts a hung one) and waits for :9502
  before it will pop a message box.
- `CarbonBoardWatchdog` task: logon trigger with a 30 s delay, repeating every 1 min (was no delay,
  2 min); `_watchdog.ps1` logs every run (`ok pid=??? since ???` / `restarted`).

## Mute is the setting, and the setting is the switch (2026-10-06)

"Mute my mic" is `micPassthroughEnabled = false`. Until 2026-10-06 only the in-window mic
button actually stopped the stream (it called `stopMicPassthrough()` itself and then saved
the setting). Every other mute -- the tray's "Mute mic", `POST /api/audio/mic`, the Cortex
`soundboard-<node>__mic` tool -- only flipped the flag: the tray icon and the API said
MUTED while the microphone kept going out to the cable and Discord heard every word. It was
found the first time a Stream Deck key made mute a thing that gets pressed mid-call.

Now, in `src/lib/store.tsx`:
- one effect follows the setting both ways: off -> `stopMicPassthrough()`, on -> start;
- `startMicPassthrough()` refuses to open the mic while the setting is off. A dozen recovery
  paths (default-device change, health check, ended track, chain-watch heal) end in a call to
  it and none of them asked, so any of them could have re-opened a muted mic. Keep the guard
  in that one place; do not sprinkle checks at the call sites.
- `BottomBar`'s button just flips the setting like everything else.

Proof it is muted is the cable, not the flag: `chain.cablePeak` in `/api/audio/status` reads
about 2e-10 (digital silence) while muted and `renderer.log` has `Mic passthrough stopped`.
A boot re-enables normal passthrough (`enforceAudioRig`). The exception is Cortex Desktop's Translate
hold. See `electron/CLAUDE.md` before changing mute, settings, telemetry or boot.
`micwatch.ps1` already leaves a deliberately-off passthrough alone.
