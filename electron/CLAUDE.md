# electron/ -- the main process: HTTP API, tray, device picker

Everything below this note was moved here word for word from the root `CLAUDE.md` (`../CLAUDE.md`) on 2026-12-24, so that only a session working in `electron/` loads it. Paths in it are written from the repo root, and "above" or "below" in it mean the order the text had in the root. What stayed in the root and still binds work here: the microphone chain's one-stream rule, the watchdog scripts, the tray's muted mark (`electron/tray.ts`, under "No game sound"), `bootLog()` in `electron/main.ts` (under "CarbonBoard did not start at logon"), mute, and how a commit is deployed. Before editing `electron/chain-watch.ts`, read `notes-mic-feed-watch.md` at the repo root; before `electron/clip-sync.ts` or `electron/web-remote.html`, read `notes-groups.md` there.

## Playback transport + loudness over the HTTP API (2026-09-15)

- `GET /api/playing` (also embedded as `playback` in `/api/audio/status`, which is what the
  Cortex gateway's existing `soundboard.audio_status` RPC reads): every clip playing right
  now ??? `id`, `clipId` (the clip-server id, what the console keys its tiles on), `name`,
  `position`, `duration` (both in trimmed seconds), `paused`, `startedAt` ??? plus
  `allowConcurrentPlayback`, `masterVolume`, `monitorVolume`. The renderer reports it over
  `playback:state` 4x a second while anything plays (`store.tsx`, next to the mic
  telemetry); a report older than 3 s is answered as empty rather than frozen.
- `POST /api/pause` and `POST /api/stop` now take an optional body `{ action?: pause|resume|toggle,
  soundId? | clipId? }` ??? one clip while several are layered. No body = the old behaviour
  (toggle the last-started clip / stop everything). Delivered to the renderer as
  `playback:control`.
- **Loudness past 100%.** An `<audio>` element caps at 1.0, so `playSound` now routes each
  clip through its own `AudioContext` + `GainNode` (`attachGain`), `setSinkId` on the
  context for device routing, and the master/monitor sliders go to **400%**
  (`clampGain`, ceiling 8 = 2x clip boost x 4x master; past 0 dBFS it clips on purpose).
  When a sink refuses a context (an older Chromium, or a special id like `communications`)
  it falls back to the element path, clamped to 100% as before. Contexts are closed when the
  clip ends or is stopped, so the chain-watch heal (`stopAllSounds`) still releases the
  cable's shared output stream.

### The tray icon is the mic's control panel (2026-09-17)

`electron/tray.ts`. Left- or right-click the CarbonBoard icon in the notification area
(bottom-right of Windows) for the mic feed's controls, built fresh on every open from
in-memory caches so it pops instantly:

- **Header** ??? the chain's verdict (`ChainWatch.verdict()`): `??? Mic feed OK - <mic>`,
  `??? Mic feed DEAD for Ns`, `??? Mic silent for Ns`, `??? Mic feed: no word from the app
  window`, `??? Mic feed OFF`. The same verdict paints a **dot on the icon** (red = dead or
  silent, amber = blind or muted, none = fine) and the tooltip, refreshed every 2 s, so a
  dead feed is visible before anyone on the call has to say so.
- **Restart mic feed** = `chain.heal('tray')`: the same re-open the watch does on its own.
- **Re-pin cable as the Windows mic** = `ensureCablePinned` + `ensureCableFormat`.
- **Profile ???** radio list from `audio-profiles.json` ??? `applyProfile` (+ toast).
- **Microphone ???** every active capture endpoint except the cable ??? `setCaptureMic(label)`;
  the renderer follows the label and re-opens the stream. **Headphones / speakers ???** every
  active render endpoint except CABLE Input ??? `setDefaultOutput`; the device watch then
  adopts a matching profile as if a Stream Deck key had done it. Lists come from
  `audioRig.listDevices()` (now a real `ListNames` enumeration, refreshed every 30 s in the
  background; "Refresh list" forces it).
- **Mute mic** (checkbox) flips `micPassthroughEnabled`. Then Show / Stop all / Open logs
  folder / **Restart CarbonBoard** (`app.relaunch`) / Quit.
- **Reconnect Stream Decks** (2026-11-13, `electron/streamdeck-health.ts`): restarts the Stream
  Deck app (`Stop-Process` on `StreamDeck` and its plugin children, then `StreamDeck.exe --runinbk`
  through `Win32_Process.Create` so it lives outside any job object), then reads the NEW
  `StreamDeck.log` and toasts which decks reported `connected`, or which are still missing.
  Why: a USB hub reset dropped both decks; the app re-opened the Stream Deck+ but its first
  re-open of the 15-key MK.2 (every audio-profile key) failed `Preheat Read FW version`, it
  purged the deck and never retried, while Windows showed the device present and OK. The
  watch reads the log tail every 10 s (only when its mtime moves): a deck whose last event
  says plugged in (`attached`, `Problem with connecting HID device`) but not open for 8 s is
  **stuck** -> one toast per episode and a "<deck> is not responding - click to reconnect" line
  at the top of the menu. A plain unplug (`disconnected` -> `purged` -> `detached`) is not stuck.
  Log: `carbonboard-data/streamdeck.log`. Without the app, `pnputil /restart-device
  "USB\VID_0FD9&PID_0080\<serial>"` from the agent shell (SYSTEM) does the same for one deck.
- **The Stream Deck app died silently (at sign-in or mid-session)** (2026-11-11, 2026-12-27 sign-in;
  2026-12-27 11:10 and 2026-12-30 11:10 mid-session inside `DeviceManager suspending, 0002` /
  `CUEHubComm do disconnect`, no crash recorded): the watch above only sees a running app that lost a
  deck. `_watchdog.ps1` (every minute) starts the app when, 5 minutes on, it is not running and its
  rotated `StreamDeck.log` either never reached `Device connected` or has no clean-shutdown marker
  (`ESDShutdownManagerPrivate::shutdownServices`, `cleanQuit`, `Application event loop ended`). An app
  that quit cleanly is left closed. Each start is a line in `watchdog.log`. Test: `scripts/watchdog.test.ps1`.

### The device picker API (2026-11-13): Cortex Desktop's Shift+` Audio tab

`GET /api/audio/pick` answers every microphone and playback device with the one in use marked
(`{ inputs: [{name, current}], outputs: [...], at, micMuted }`), straight from the tray's warm
device cache (`cachedDevices()` in `electron/tray.ts`, re-read every 30 s; older than a minute is
re-read first), so it never makes an overlay opening mid-game wait on PowerShell.
`POST /api/audio/input { name }` sets the mic CarbonBoard CAPTURES (`setCaptureMic`, as the tray's
Microphone menu), never the Windows default recording device, which stays CABLE Output.
`POST /api/audio/output { name }` sets the Windows default playback device (`setDefaultOutput`).
Both refuse a name the lists do not hold (404) and toast like the tray. The cable's own two ends
are never offered.

### Translate and the cable (2026-12-30)

The gaming PC's Shift+backtick translator must keep raw speech off CABLE Input. The local Desktop
process posts JSON `{hold:true}` to `/api/audio/translate` before starting. The per-user settings
DB keeps this flag across restarts. `getSettings` masks the saved passthrough choice and
`updateSettings` protects both keys from ordinary changes, including the boot policy. The
hold succeeds only after the audio window reports the hold, no stream, no output and inactive
passthrough. Off posts `{hold:false}` to reveal the original choice. A failed acknowledgement
keeps the hold until released. The LAN and browser origins cannot set or release it.

That report runs on the page's 500 ms timer. A page hidden for 5 minutes and silent for 30 s has its timers cut to
once a minute, and a held mic is silent, so a second hold failed with "could not confirm that your microphone stopped"
although it had. `electron/main.ts` turns that one Chromium feature off (`IntensiveWakeUpThrottling`). Do not use
`backgroundThrottling: false` for it: that also keeps the hidden window drawing during a game.

Run `npm run build:electron && node --test scripts/translate-hold.test.cjs` on Node 22. The test
uses in-memory SQLite and simulated renderer reports. Hardware and an app opening the physical
mic directly are outside its coverage. Deploy before Desktop 1.13.137. Release notes, status
and rollback live in Carbon Cortex's `docs/architecture/popout-live-translate.md`.
