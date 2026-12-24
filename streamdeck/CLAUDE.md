# streamdeck/ -- the Stream Deck plugin

Everything below this note was moved here word for word from the root `CLAUDE.md` (`../CLAUDE.md`) on 2026-12-24, so that only a session working in `streamdeck/` loads it. Paths in it are written from the repo root. In the root it sat under "Mute is the setting, and the setting is the switch", which is still there: read that section before changing what the Mic Mute key does. The doc for this folder is `streamdeck/README.md` (the key faces and the install steps). The tray's Reconnect Stream Decks is in `electron/CLAUDE.md`.

### The Stream Deck key (`streamdeck/`)

`streamdeck/dev.carbon.carbonboard.sdPlugin` is a dependency-free Node plugin. Its mic
actions: **Mic Mute**, and **Mic Boost Up / Down**, which move the window's own mic slider
(`micVolume`, 0-200%) 10% a press and show the level on the key. `streamdeck/README.md` has
the key faces and the install steps. It polls `GET /api/audio/mic` (mute flag + volume) once
a second while a key is on screen and presses `POST /api/audio/mic` with `{"toggle":true}`
or `{"volumeStep":0.1}`. Neither touches the audio stack on purpose:
`/api/audio/status` spawns a PowerShell per call and must never be polled from a key. If
CarbonBoard does not answer the key shows NO APP rather than a guess. Its log is
`%APPDATA%\Elgato\StreamDeck\Plugins\dev.carbon.carbonboard.sdPlugin\logs\plugin.log`
(`(key)` = a press, `(poll)` = a change made somewhere else).

A face drawn at runtime goes out as `data:image/svg+xml,` + `encodeURIComponent(svg)`. Stream
Deck percent-decodes the URI, so a raw SVG works until it contains a `%` (the boost keys'
"160%") or a `#` colour, and then the key silently keeps its old picture. Nothing is logged.
Editing only `bin/plugin.js`? Copy it over and kill the plugin's `node.exe`; Stream Deck
starts it again by itself, no app restart needed.

**Discord Call keys (2026-10-06).** `bin/discord.js` adds a key that shows the voice channel
you are in and opens a bundled page (`CarbonBoard Discord`) of the people in it, with volume
up / down and mute for each, for you only. It signs in to the local Discord client the way
Discord's StreamKit overlay does, so it needs no Discord application and no secret, and it
does not go through the app at all. Read `streamdeck/README.md` before touching it. What was
tried first and why it was dropped: the third-party `cz.danol.discordmixer` plugin and the
app's own `electron/discord-rpc.ts` both need a Discord application's client secret; the one
in `discord-rpc.ts` is dead (`invalid_client`), creating a new application is behind an
animated hCaptcha, and resetting an existing one's secret needs a password re-check that
refused the vault password. So `/api/discord/*` in the app is still broken; point it at the
same StreamKit sign-in if the in-app mixer is ever wanted again. `taskkill /F /T /IM
StreamDeck.exe` from the agent shell kills only the plugins' console hosts and leaves the
app running: use `Stop-Process` on the `StreamDeck` process, and check it is gone before
editing a profile.

Stream Deck only reads plugins and profiles at start and rewrites profiles from memory, so
to install the plugin or place a key by hand-editing `ProfilesV3\...\manifest.json`: kill
`StreamDeck.exe`, edit, start it again through the launcher connector. Third-party plugin
manifests there may be encrypted (Elgato's Discord one starts with `ELGATO`); its action
UUIDs are readable in its `en.json`.
