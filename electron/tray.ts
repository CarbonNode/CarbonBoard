// The tray icon: the mic feed's controls in the bottom-right corner of Windows.
//
// WHY (2026-09-17)
// ----------------
// When the virtual mic breaks mid-call the fix is always one of three things --
// re-open the passthrough, switch the microphone, switch the profile -- and every
// one of them lived behind a hotkey, an HTTP API or the full soundboard window.
// None of those is what you reach for while four people are asking "can you hear
// us". This puts them one click away, tells you what the chain currently believes
// (the verdict from chain-watch.ts, by SIGNAL not by state), and paints a dot on
// the icon so a dead feed is visible before anyone has to say so.
//
// Everything here is main-process: the menu is built from caches that are already
// in memory (chain status, the capture mic, the device list refreshed in the
// background), so it pops instantly and never waits on PowerShell.

import { app, BrowserWindow, Menu, MenuItemConstructorOptions, nativeImage, NativeImage, shell, Tray } from 'electron';
import * as fs from 'fs';
import type { ChainWatch, ChainVerdict } from './chain-watch';
import type * as AudioRigModule from './audio-rig';
import type { Settings } from './types';
import { isRestarting, isStuck, restartStreamDeck, watchDecks, type DeckState } from './streamdeck-health';
import * as path from 'path';

type AudioRig = typeof AudioRigModule;

/**
 * What the icon can say. The chain verdict's own states, plus the two MUTES --
 * which are not health states and must not borrow the health dot: a mute is a
 * switch someone (or something) threw, and the icon has to read as "off".
 */
type IconKey = ChainVerdict['state'] | 'muted-output' | 'muted-mic' | 'muted-both';

export interface TrayDeps {
  iconPath: string;
  dataDir: string;
  chain: ChainWatch;
  audioRig: AudioRig;
  window: () => BrowserWindow | null;
  getSettings: () => Settings;
  updateSettings: (s: Partial<Settings>) => void;
  toast: (title: string, mic: string | null, output: string | null, ms?: number, error?: string) => void;
  /** Tell the renderer its settings changed (mic label, mute). */
  settingsChanged: () => void;
  quit: () => void;
}

const DEVICE_REFRESH_MS = 30_000;
const ICON_REFRESH_MS = 2_000;
// The output endpoint's mute bit costs a short-lived PowerShell to read, so it
// is polled on its own slower clock rather than on every icon refresh.
const MUTE_POLL_MS = 15_000;

let tray: Tray | null = null;
let deps: TrayDeps | null = null;
let base16: NativeImage | null = null;
let base32: NativeImage | null = null;
let devices: { inputs: string[]; outputs: string[] } = { inputs: [], outputs: [] };
let devicesAt = 0;
let refreshing = false;
let lastIconState: string | null = null;
let lastTooltip: string | null = null;
let outputMuted: boolean | null = null;
let decks: () => DeckState[] = () => [];

export function createTray(d: TrayDeps): Tray {
  deps = d;
  const raw = fs.existsSync(d.iconPath) ? nativeImage.createFromPath(d.iconPath) : nativeImage.createEmpty();
  if (!raw.isEmpty()) {
    base16 = raw.resize({ width: 16, height: 16 });
    base32 = raw.resize({ width: 32, height: 32 });
  }
  tray = new Tray(iconFor('ok'));
  tray.setToolTip('CarbonBoard');

  // No setContextMenu: it would show a menu built at boot. Build on every open
  // instead, from the caches, so the header and the radio ticks are current.
  const open = (): void => { if (tray) tray.popUpContextMenu(buildMenu()); };
  tray.on('click', open);
  tray.on('right-click', open);
  tray.on('double-click', () => {
    const w = d.window();
    w?.show();
    w?.focus();
  });

  void refreshDevices();
  setInterval(() => { void refreshDevices(); }, DEVICE_REFRESH_MS);
  setInterval(refreshIcon, ICON_REFRESH_MS);
  void pollOutputMute();
  setInterval(() => { void pollOutputMute(); }, MUTE_POLL_MS);
  // A deck the Stream Deck app dropped while Windows still sees it: say so once,
  // because its keys just go dead and nothing else on screen changes.
  decks = watchDecks(deck => {
    deckLog(`stuck: ${deck.name} (${deck.serial}) not open since ${new Date(deck.droppedAt ?? deck.at).toISOString()}`);
    d.toast(`${deck.name} stopped responding`, null, null, 9000, 'CarbonBoard tray icon > Reconnect Stream Decks');
  });
  refreshIcon();
  return tray;
}

/**
 * Is Windows muting the default playback device? Painted on the icon, because
 * this is the fault nothing in this app could see: 2026-09-28 the A50 Game
 * endpoint was muted while reporting 100% volume, so games were silent and the
 * profile, sessions, cable and chain watch all read perfectly fine. The healing
 * lives in volguard.ps1 (called every micwatch pass) so there is one actor doing
 * it; this only reports, and offers the one-click fix in the menu.
 */
async function pollOutputMute(): Promise<void> {
  if (!deps) return;
  const m = await deps.audioRig.isOutputMuted();
  if (m !== outputMuted) {
    outputMuted = m;
    refreshIcon();
  }
}

/**
 * The device lists the tray keeps warm (re-read every 30 s in the background), for anything else
 * that must answer at once: the Shift+` overlay's Audio tab reads them through GET /api/audio/pick.
 */
export function cachedDevices(): { inputs: string[]; outputs: string[]; at: number } {
  return { inputs: devices.inputs, outputs: devices.outputs, at: devicesAt };
}

/** Re-read the device list; the menu is built from the cache so this is off the click path. */
export async function refreshDevices(): Promise<void> {
  if (!deps || refreshing) return;
  refreshing = true;
  try {
    devices = await deps.audioRig.listDevices();
    devicesAt = Date.now();
  } catch {
    // Keep the last list; the menu says how old it is.
  } finally {
    refreshing = false;
  }
}

// ── Stream Deck ──────────────────────────────────────────────────────────────

function deckLog(msg: string): void {
  if (!deps) return;
  try { fs.appendFileSync(path.join(deps.dataDir, 'streamdeck.log'), `${new Date().toISOString()}  ${msg}\n`); } catch { /* logging never breaks the tray */ }
}

function clock(ms: number | null): string {
  return ms ? new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : 'a while ago';
}

/** Restart the Stream Deck app and toast what the NEW app says, deck by deck. */
function reconnectDecks(): void {
  const d = deps!;
  d.toast('Reconnecting Stream Decks', null, null, 25_000);
  void restartStreamDeck(deckLog).then(r => {
    if (r.ok) d.toast(r.back.length ? `Stream Deck back: ${r.back.join(', ')}` : 'Stream Deck restarted', null, null, 4200);
    else if (r.error) d.toast('Could not reconnect the Stream Deck', null, null, 7000, r.error);
    else d.toast('Stream Deck restarted', null, null, 9000, `${r.missing.join(', ')} still not answering - unplug it and plug it back in`);
  });
}

// ── the menu ─────────────────────────────────────────────────────────────────

function buildMenu(): Menu {
  const d = deps!;
  const v = d.chain.verdict();
  const settings = d.getSettings();
  const muted = !settings.micPassthroughEnabled;
  const captureMic = d.audioRig.getCaptureMic();
  const profiles = d.audioRig.readProfiles();
  const lastOutput = d.audioRig.getLastOutput();
  const same = (a: string | null, b: string | null) => d.audioRig.sameDevice(a, b);
  const activeProfile = profiles.find(p =>
    (!p.mic || same(p.mic, captureMic)) && (!p.output || same(p.output, lastOutput)))?.name ?? null;

  const mark = v.state === 'ok' ? '●' : v.state === 'off' ? '○' : '✕';
  const stuck = decks().filter(s => isStuck(s));
  const reconnecting = isRestarting();
  const items: MenuItemConstructorOptions[] = [
    { label: `${mark}  ${v.title}`, enabled: false },
    { label: `    ${v.detail}`, enabled: false },
    ...(outputMuted ? [
      { type: 'separator' as const },
      {
        label: 'Output is MUTED in Windows - click to unmute',
        sublabel: `${lastOutput ?? 'The default playback device'} is muted at the endpoint, so nothing can be heard`,
        click: () => {
          void (async () => {
            const ok = await d.audioRig.unmuteOutput();
            if (ok) outputMuted = false;
            refreshIcon();
            d.toast(ok ? 'Output unmuted' : 'Could not unmute the output', null, lastOutput, 3200,
              ok ? undefined : 'Windows refused the change');
          })();
        },
      },
    ] : []),
    ...stuck.map<MenuItemConstructorOptions>(s => ({
      label: reconnecting ? `Reconnecting ${s.name}...` : `${s.name} is not responding - click to reconnect`,
      sublabel: `Plugged in, but the Stream Deck app dropped it at ${clock(s.droppedAt ?? s.at)}`,
      enabled: !reconnecting,
      click: reconnectDecks,
    })),
    { type: 'separator' },
    {
      label: 'Restart mic feed',
      sublabel: 'Re-opens the microphone and the cable output',
      click: () => {
        const ok = d.chain.heal('tray');
        d.toast(ok ? 'Re-opening the mic feed' : 'Cannot re-open: no soundboard window', captureMic, null);
      },
    },
    {
      label: 'Re-pin cable as the Windows mic',
      sublabel: 'Default recording device = CABLE Output, both ends at 48 kHz',
      click: () => {
        void (async () => {
          const pinned = await d.audioRig.ensureCablePinned();
          await d.audioRig.ensureCableFormat();
          d.toast(pinned ? 'Cable pinned as the default mic' : 'VB-CABLE not found', captureMic, null, 3200, pinned ? undefined : 'Is VB-CABLE installed?');
        })();
      },
    },
    { type: 'separator' },
    {
      label: 'Profile',
      submenu: profiles.length
        ? profiles.map<MenuItemConstructorOptions>(p => ({
          label: p.name,
          sublabel: [p.mic, p.output].filter(Boolean).join('  →  ') || undefined,
          type: 'radio',
          checked: p.name === activeProfile,
          click: () => {
            d.audioRig.applyProfile(p.name)
              .then(r => { d.toast(r.applied, r.mic, r.output); d.settingsChanged(); })
              .catch(err => d.toast(p.name, null, null, 5200, err instanceof Error ? err.message : String(err)));
          },
        }))
        : [{ label: 'No profiles (audio-profiles.json is empty)', enabled: false }],
    },
    {
      label: 'Microphone',
      sublabel: captureMic ?? 'none selected',
      submenu: deviceMenu(
        devices.inputs.filter(n => !d.audioRig.isCable(n)),
        captureMic,
        name => {
          // The renderer captures by label and follows this setting on its own;
          // it also re-opens the stream, which is the point when the old one is dead.
          d.audioRig.setCaptureMic(name);
          d.toast('Microphone', name, lastOutput);
        },
        'No microphones found',
      ),
    },
    {
      label: 'Headphones / speakers',
      sublabel: lastOutput ?? undefined,
      submenu: deviceMenu(
        devices.outputs.filter(n => !/cable input/i.test(n)),
        lastOutput,
        name => {
          d.audioRig.setDefaultOutput(name)
            .then(ok => d.toast(ok ? 'Output' : name, captureMic, ok ? name : null, 3200, ok ? undefined : 'Device not found'))
            .catch(err => d.toast(name, null, null, 5200, err instanceof Error ? err.message : String(err)));
        },
        'No playback devices found',
      ),
    },
    {
      label: settings.translateHold ? 'Mic muted by Translate' : muted ? 'Mic is MUTED - click to unmute' : 'Mute mic',
      enabled: !settings.translateHold,
      type: 'checkbox',
      checked: muted,
      click: () => {
        if (d.getSettings().translateHold) return;
        d.updateSettings({ micPassthroughEnabled: muted } as Partial<Settings>);
        d.settingsChanged();
        d.toast(muted ? 'Mic unmuted' : 'Mic muted', captureMic, null);
      },
    },
    { type: 'separator' },
    { label: 'Show CarbonBoard', click: () => { const w = d.window(); w?.show(); w?.focus(); } },
    { label: 'Stop all sounds', click: () => d.window()?.webContents.send('hotkey:stopAll') },
    {
      label: reconnecting ? 'Reconnecting Stream Decks...' : 'Reconnect Stream Decks',
      sublabel: 'Restarts the Stream Deck app, for keys that stopped doing anything',
      enabled: !reconnecting,
      click: reconnectDecks,
    },
    { label: 'Open logs folder', sublabel: 'chain.log, renderer.log, main.log', click: () => { void shell.openPath(d.dataDir); } },
    {
      label: 'Restart CarbonBoard',
      sublabel: 'The last resort: a fresh audio service',
      click: () => {
        app.relaunch({ args: process.argv.slice(1).filter(a => a !== '--minimized').concat('--minimized') });
        d.quit();
      },
    },
    { type: 'separator' },
    { label: 'Quit', click: () => d.quit() },
  ];
  return Menu.buildFromTemplate(items);
}

function deviceMenu(
  names: string[],
  current: string | null,
  pick: (name: string) => void,
  empty: string,
): MenuItemConstructorOptions[] {
  if (!deps) return [];
  const same = (a: string | null, b: string | null) => deps!.audioRig.sameDevice(a, b);
  const list: MenuItemConstructorOptions[] = names.length
    ? names.map(n => ({ label: n, type: 'radio' as const, checked: same(n, current), click: () => pick(n) }))
    : [{ label: empty, enabled: false }];
  const age = devicesAt ? Math.round((Date.now() - devicesAt) / 1000) : null;
  list.push({ type: 'separator' });
  list.push({
    label: age === null ? 'Refresh list' : `Refresh list (${age}s old)`,
    click: () => { void refreshDevices(); },
  });
  return list;
}

// ── the icon ─────────────────────────────────────────────────────────────────

function refreshIcon(): void {
  if (!tray || !deps) return;
  const v = deps.chain.verdict();
  const micMuted = !deps.getSettings().micPassthroughEnabled;
  // A muted output wins: it is the one state where nothing at all can be heard.
  const key: IconKey = outputMuted && micMuted ? 'muted-both'
    : outputMuted ? 'muted-output'
    : micMuted ? 'muted-mic'
    : v.state;
  if (key !== lastIconState) {
    lastIconState = key;
    try { tray.setImage(iconFor(key)); } catch { /* an icon is never worth a crash */ }
  }
  const tip = `CarbonBoard - ${v.title}\n${v.detail}`;
  if (tip !== lastTooltip) {
    lastTooltip = tip;
    tray.setToolTip(tip.slice(0, 127)); // Windows caps tooltips at 127 chars
  }
}

/** The app icon with a status dot in the corner: none when fine, amber when blind, red when dead or silent. */
function iconFor(key: IconKey): NativeImage {
  const slash = key === 'muted-output' || key === 'muted-both' ? [0xff, 0x30, 0x30]
    : key === 'muted-mic' ? [0xff, 0xb0, 0x20]
    : null;
  if (slash) {
    if (!base16 || !base32) return fallbackIcon();
    const img = nativeImage.createEmpty();
    img.addRepresentation({ scaleFactor: 1, width: 16, height: 16, buffer: withSlash(base16.toBitmap(), 16, slash) });
    img.addRepresentation({ scaleFactor: 2, width: 32, height: 32, buffer: withSlash(base32.toBitmap(), 32, slash) });
    return img;
  }
  const state = key as ChainVerdict['state'];
  const color = state === 'ok' ? null
    : state === 'blind' || state === 'off' ? [0xff, 0xb0, 0x20]
    : [0xff, 0x30, 0x30];
  if (!base16 || !base32) return fallbackIcon();
  if (!color) {
    const img = nativeImage.createEmpty();
    img.addRepresentation({ scaleFactor: 1, width: 16, height: 16, buffer: base16.toBitmap() });
    img.addRepresentation({ scaleFactor: 2, width: 32, height: 32, buffer: base32.toBitmap() });
    return img;
  }
  const img = nativeImage.createEmpty();
  img.addRepresentation({ scaleFactor: 1, width: 16, height: 16, buffer: withDot(base16.toBitmap(), 16, color) });
  img.addRepresentation({ scaleFactor: 2, width: 32, height: 32, buffer: withDot(base32.toBitmap(), 32, color) });
  return img;
}

/** Paint a filled circle with a dark rim into the bottom-right of a BGRA bitmap. */
function withDot(src: Buffer, size: number, rgb: number[]): Buffer {
  const out = Buffer.from(src);
  const r = size * 0.28;
  const cx = size - r - 0.5;
  const cy = size - r - 0.5;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = x - cx, dy = y - cy;
      const dist = Math.sqrt(dx * dx + dy * dy);
      if (dist > r + 0.6) continue;
      const i = (y * size + x) * 4;
      const rim = dist > r - Math.max(1, size / 16);
      const [R, G, B] = rim ? [0x20, 0x10, 0x10] : rgb;
      out[i] = B; out[i + 1] = G; out[i + 2] = R; out[i + 3] = 0xff;
    }
  }
  return out;
}

/**
 * The muted mark: the whole icon dimmed with a bold diagonal bar across it, the
 * way "off" is drawn everywhere else. NOT a corner badge -- at 16px a badge is
 * seven pixels of mush -- and NOT the health dot, which already means something
 * else on this icon (the feed's verdict). The bar runs top-left to bottom-right,
 * matching every muted-speaker glyph Windows itself draws.
 */
function withSlash(src: Buffer, size: number, rgb: number[]): Buffer {
  const out = Buffer.from(src);
  for (let i = 0; i < out.length; i += 4) {
    out[i] = Math.round(out[i] * 0.75);
    out[i + 1] = Math.round(out[i + 1] * 0.75);
    out[i + 2] = Math.round(out[i + 2] * 0.75);
  }
  const half = size * 0.11;
  const rim = half + Math.max(1, size / 16);
  const [R, G, B] = rgb;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dist = Math.abs(x - y) / Math.SQRT2;
      if (dist > rim) continue;
      const i = (y * size + x) * 4;
      const onRim = dist > half;
      out[i] = onRim ? 0x14 : B!;
      out[i + 1] = onRim ? 0x0a : G!;
      out[i + 2] = onRim ? 0x0a : R!;
      out[i + 3] = 0xff;
    }
  }
  return out;
}

function fallbackIcon(): NativeImage {
  return nativeImage.createFromDataURL(
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAABHNCSVQICAgIfAhkiAAAAAlwSFlzAAAOxAAADsQBlSsOGwAAABl0RVh0U29mdHdhcmUAd3d3Lmlua3NjYXBlLm9yZ5vuPBoAAAEJSURBVDiNpZMxTsNAEEXfLLYQDRKiQpQUSJT0NNDSIQrOAAUH4AacgQNQcISInoYOJQUNEogECRBIgPDibLLOrrMLIzma8b75f8YzawA2RA+4BW6AHnAOvAOPwA0wBH6BcwPUgS5QAZ6BiTxvAC3gDFgF3oA2cABsgAMgAY7lOQLWgCdgO4VeBZ6BI+AWqAGLwBVwCEzL8ywQAt/AhYBvgA4QyXME7AMvwFaCLACbwK28L4nPZiTvEeAIeJVnNzjAPbAnxhbQBDbEaQJ3xWE8/AdQB8I/8F9hMG7gD5yJ02LCdSnvMvCZ/HgOvAfUgD/g3P8Z/gE4lgKPSoFz4E3G2wbOgO8/0L8BSR8oKfGy4j8AAAAASUVORK5CYII=',
  );
}
