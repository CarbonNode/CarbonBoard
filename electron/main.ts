import {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  globalShortcut,
  shell,
  protocol,
  net,
  session,
} from 'electron';
import * as path from 'path';
import * as fs from 'fs';
import Database from 'better-sqlite3';
import { v4 as uuidv4 } from 'uuid';
import { initClipSync, syncClips, ensureClip, startPeriodicSync, clipIdForSound, soundIdForClip } from './clip-sync';
import type { PlaybackTelemetry, PlaybackCommand } from './types';
import * as audioRig from './audio-rig';
import { showAudioToast } from './toast';
import { ChainWatch, wireRendererLog, type MicTelemetry } from './chain-watch';
import { createTray as createFeedTray, cachedDevices, refreshDevices } from './tray';
import { WebSocketServer, WebSocket } from 'ws';
import * as http from 'http';
import * as os from 'os';
import { exec } from 'child_process';
import type { Category, SubCategory, SubCategoryUpdate, Sound, Settings } from './types';

// ============================================================
// App Identity (for Windows taskbar pinning)
// ============================================================

if (process.platform === 'win32') {
  app.setAppUserModelId('com.carbonboard.app');
}

// ============================================================
// Enable audio output device selection in webviews
// ============================================================
app.commandLine.appendSwitch('enable-features', 'AudioServiceOutOfProcess');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// This window lives hidden in the tray. With the mic muted it is also silent, and after 30 s Chromium then runs its timers
// once a minute: the "mic is off" report came too late, so Translate said the mic had not stopped (2026-12-30).
app.commandLine.appendSwitch('disable-features', 'IntensiveWakeUpThrottling');

// ============================================================
// Constants and Paths
// ============================================================

const isDev = !app.isPackaged;
let isQuitting = false; // Track if app is quitting (for minimize to tray)
const APP_DATA_PATH = path.join(app.getPath('userData'), 'carbonboard-data');
const SOUNDS_PATH = path.join(APP_DATA_PATH, 'sounds');
const THUMBNAILS_PATH = path.join(APP_DATA_PATH, 'thumbnails');
const DB_PATH = path.join(APP_DATA_PATH, 'carbonboard.db');
// Judges the mic feed by what is on the cable, not by what the objects say. See chain-watch.ts.
const chain = new ChainWatch(APP_DATA_PATH);

// Last playback report from the renderer (see ipcMain 'playback:state').
let playback: PlaybackTelemetry = { sounds: [], at: 0 };
let playbackAt = 0;

/**
 * The transport view the HTTP API hands out: each playing clip with the server
 * clip id it mirrors (the console keys its tiles on that), plus the two knobs a
 * remote transport needs to show. A report older than 3s means the renderer is
 * gone or wedged, and an empty list beats a frozen one.
 */
function playbackView() {
  const fresh = playbackAt && Date.now() - playbackAt < 3_000;
  const settings = getSettings();
  return {
    sounds: fresh ? playback.sounds.map(s => ({ ...s, clipId: clipIdForSound(s.id) })) : [],
    at: playback.at,
    allowConcurrentPlayback: !!settings.allowConcurrentPlayback,
    masterVolume: typeof settings.masterVolume === 'number' ? settings.masterVolume : 1,
    monitorVolume: typeof settings.monitorVolume === 'number' ? settings.monitorVolume : 1,
  };
}

/** Read a JSON body; an empty or malformed body is `{}` (the old no-body callers). */
function readJsonBody(req: import('http').IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise(resolve => {
    let body = '';
    req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) as Record<string, unknown> : {}); } catch { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

/** `soundId` wins; a `clipId` (the console's vocabulary) is mapped through the sync table. */
function targetSoundId(body: Record<string, unknown>): string | undefined {
  if (typeof body['soundId'] === 'string' && body['soundId']) return body['soundId'];
  if (typeof body['clipId'] === 'string' && body['clipId']) return soundIdForClip(body['clipId']) ?? undefined;
  return undefined;
}

// Ensure directories exist
[APP_DATA_PATH, SOUNDS_PATH, THUMBNAILS_PATH].forEach((dir) => {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
});

// ============================================================
// Database Setup
// ============================================================

let db: Database.Database;

function initDatabase() {
  db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');

  // Create tables
  db.exec(`
    CREATE TABLE IF NOT EXISTS categories (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      "order" INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sub_categories (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      categoryId TEXT NOT NULL,
      "order" INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      FOREIGN KEY (categoryId) REFERENCES categories(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS sounds (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      filePath TEXT NOT NULL,
      storedPath TEXT NOT NULL,
      categoryId TEXT,
      thumbnailPath TEXT,
      hotkey TEXT,
      volume REAL NOT NULL DEFAULT 1.0,
      trimStart REAL NOT NULL DEFAULT 0,
      trimEnd REAL,
      duration REAL NOT NULL DEFAULT 0,
      "order" INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      FOREIGN KEY (categoryId) REFERENCES categories(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  // Add favorite column if it doesn't exist (migration)
  try {
    db.exec('ALTER TABLE sounds ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0');
  } catch {
    // Column already exists
  }

  // Add subCategoryId column if it doesn't exist (migration)
  try {
    db.exec('ALTER TABLE sounds ADD COLUMN subCategoryId TEXT REFERENCES sub_categories(id) ON DELETE SET NULL');
  } catch {
    // Column already exists
  }

  // Add parentSoundId column if it doesn't exist (migration)
  try {
    db.exec('ALTER TABLE sounds ADD COLUMN parentSoundId TEXT REFERENCES sounds(id) ON DELETE CASCADE');
  } catch {
    // Column already exists
  }

  // Groups collapse to one tile with a flyout by default (migration, 2026-09-18)
  try {
    db.exec('ALTER TABLE sub_categories ADD COLUMN collapsed INTEGER NOT NULL DEFAULT 1');
  } catch {
    // Column already exists
  }

  // Initialize default settings if not exist
  const defaultSettings: Settings = {
    masterVolume: 1.0,
    outputDeviceId: null,
    monitorDeviceId: 'default',
    lockOutputToCable: true, // Default to auto-lock CABLE
    stopAllHotkey: 'Ctrl+Shift+Space',
    pauseResumeHotkey: '',
    allowConcurrentPlayback: false,
    minimizeToTray: true,
    startMinimized: false,
    startWithWindows: false,
    // Mic passthrough defaults
    micPassthroughEnabled: false,
    micInputDeviceId: null,
    monitorVolume: 1.0,
    micVolume: 1.0,
    micNoiseGate: 0, // 0 = off
    micNoiseGateAuto: true, // Auto-adjust by default
    // View preferences
    categoryViewModes: {},
  };

  const existingSettings = db
    .prepare('SELECT key, value FROM settings')
    .all() as { key: string; value: string }[];

  if (existingSettings.length === 0) {
    const insert = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)');
    Object.entries(defaultSettings).forEach(([key, value]) => {
      insert.run(key, JSON.stringify(value));
    });
  }

  console.log('Database initialized at:', DB_PATH);
}

// ============================================================
// Database Operations
// ============================================================

function getCategories(): Category[] {
  return db
    .prepare('SELECT * FROM categories ORDER BY "order" ASC')
    .all() as Category[];
}

function createCategory(name: string): Category {
  const id = uuidv4();
  const now = new Date().toISOString();
  const maxOrder = db
    .prepare('SELECT MAX("order") as maxOrder FROM categories')
    .get() as { maxOrder: number | null };
  const order = (maxOrder?.maxOrder ?? -1) + 1;

  db.prepare(
    'INSERT INTO categories (id, name, "order", createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)'
  ).run(id, name, order, now, now);

  return { id, name, order, createdAt: now, updatedAt: now };
}

function updateCategory(id: string, name: string): Category {
  const now = new Date().toISOString();
  db.prepare('UPDATE categories SET name = ?, updatedAt = ? WHERE id = ?').run(
    name,
    now,
    id
  );
  return db.prepare('SELECT * FROM categories WHERE id = ?').get(id) as Category;
}

function deleteCategory(id: string): void {
  db.prepare('UPDATE sounds SET categoryId = NULL WHERE categoryId = ?').run(id);
  db.prepare('DELETE FROM categories WHERE id = ?').run(id);
}

function reorderCategories(ids: string[]): void {
  const update = db.prepare('UPDATE categories SET "order" = ? WHERE id = ?');
  ids.forEach((id, index) => {
    update.run(index, id);
  });
}

// ============================================================
// SubCategory Database Operations
// ============================================================

// SQLite stores the flag as 0/1; the renderer wants a boolean.
type SubCategoryRow = Omit<SubCategory, 'collapsed'> & { collapsed: number | null };
const subCategoryFromRow = (r: SubCategoryRow): SubCategory => ({ ...r, collapsed: r.collapsed !== 0 });

function getSubCategories(categoryId: string): SubCategory[] {
  return (db
    .prepare('SELECT * FROM sub_categories WHERE categoryId = ? ORDER BY "order" ASC')
    .all(categoryId) as SubCategoryRow[]).map(subCategoryFromRow);
}

function getAllSubCategories(): SubCategory[] {
  return (db
    .prepare('SELECT * FROM sub_categories ORDER BY "order" ASC')
    .all() as SubCategoryRow[]).map(subCategoryFromRow);
}

function getSubCategory(id: string): SubCategory {
  return subCategoryFromRow(db.prepare('SELECT * FROM sub_categories WHERE id = ?').get(id) as SubCategoryRow);
}

function createSubCategory(categoryId: string, name: string, collapsed = true): SubCategory {
  const id = uuidv4();
  const now = new Date().toISOString();
  const maxOrder = db
    .prepare('SELECT MAX("order") as maxOrder FROM sub_categories WHERE categoryId = ?')
    .get(categoryId) as { maxOrder: number | null };
  const order = (maxOrder?.maxOrder ?? -1) + 1;

  db.prepare(
    'INSERT INTO sub_categories (id, name, categoryId, "order", collapsed, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(id, name, categoryId, order, collapsed ? 1 : 0, now, now);

  return { id, name, categoryId, order, collapsed, createdAt: now, updatedAt: now };
}

function updateSubCategory(id: string, updates: SubCategoryUpdate): SubCategory {
  const now = new Date().toISOString();
  const current = getSubCategory(id);
  db.prepare('UPDATE sub_categories SET name = ?, collapsed = ?, updatedAt = ? WHERE id = ?').run(
    updates.name ?? current.name,
    (updates.collapsed ?? current.collapsed) ? 1 : 0,
    now,
    id
  );
  return getSubCategory(id);
}

function deleteSubCategory(id: string): void {
  // Set sounds in this sub-category to null
  db.prepare('UPDATE sounds SET subCategoryId = NULL WHERE subCategoryId = ?').run(id);
  db.prepare('DELETE FROM sub_categories WHERE id = ?').run(id);
}

function reorderSubCategories(ids: string[]): void {
  const update = db.prepare('UPDATE sub_categories SET "order" = ? WHERE id = ?');
  ids.forEach((id, index) => {
    update.run(index, id);
  });
}

function convertSoundFromDb(row: Record<string, unknown>): Sound {
  return {
    ...row,
    favorite: Boolean(row.favorite),
  } as Sound;
}

function getSounds(categoryId?: string | null): Sound[] {
  let rows: Record<string, unknown>[];
  if (categoryId === undefined) {
    rows = db
      .prepare('SELECT * FROM sounds ORDER BY "order" ASC')
      .all() as Record<string, unknown>[];
  } else if (categoryId === null) {
    rows = db
      .prepare('SELECT * FROM sounds WHERE categoryId IS NULL ORDER BY "order" ASC')
      .all() as Record<string, unknown>[];
  } else {
    rows = db
      .prepare('SELECT * FROM sounds WHERE categoryId = ? ORDER BY "order" ASC')
      .all(categoryId) as Record<string, unknown>[];
  }
  return rows.map(convertSoundFromDb);
}

function getSound(id: string): Sound | null {
  const row = db.prepare('SELECT * FROM sounds WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return row ? convertSoundFromDb(row) : null;
}

function createSound(sound: Partial<Sound>): Sound {
  const id = uuidv4();
  const now = new Date().toISOString();
  const maxOrder = db
    .prepare('SELECT MAX("order") as maxOrder FROM sounds')
    .get() as { maxOrder: number | null };
  const order = (maxOrder?.maxOrder ?? -1) + 1;

  const newSound: Sound = {
    id,
    name: sound.name || 'Untitled Sound',
    filePath: sound.filePath || '',
    storedPath: sound.storedPath || '',
    categoryId: sound.categoryId ?? null,
    subCategoryId: sound.subCategoryId ?? null,
    thumbnailPath: sound.thumbnailPath ?? null,
    parentSoundId: sound.parentSoundId ?? null,
    hotkey: sound.hotkey ?? null,
    volume: sound.volume ?? 1.0,
    trimStart: sound.trimStart ?? 0,
    trimEnd: sound.trimEnd ?? null,
    duration: sound.duration ?? 0,
    favorite: sound.favorite ?? false,
    order,
    createdAt: now,
    updatedAt: now,
  };

  db.prepare(`
    INSERT INTO sounds (id, name, filePath, storedPath, categoryId, subCategoryId, parentSoundId, thumbnailPath, hotkey, volume, trimStart, trimEnd, duration, favorite, "order", createdAt, updatedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    newSound.id,
    newSound.name,
    newSound.filePath,
    newSound.storedPath,
    newSound.categoryId,
    newSound.subCategoryId,
    newSound.parentSoundId,
    newSound.thumbnailPath,
    newSound.hotkey,
    newSound.volume,
    newSound.trimStart,
    newSound.trimEnd,
    newSound.duration,
    newSound.favorite ? 1 : 0,
    newSound.order,
    newSound.createdAt,
    newSound.updatedAt
  );

  return newSound;
}

function updateSound(id: string, updates: Partial<Sound>): Sound {
  const now = new Date().toISOString();
  const current = getSound(id);
  if (!current) throw new Error('Sound not found');

  const updated = { ...current, ...updates, updatedAt: now };

  db.prepare(`
    UPDATE sounds SET
      name = ?, filePath = ?, storedPath = ?, categoryId = ?, subCategoryId = ?,
      parentSoundId = ?, thumbnailPath = ?, hotkey = ?, volume = ?, trimStart = ?,
      trimEnd = ?, duration = ?, favorite = ?, "order" = ?, updatedAt = ?
    WHERE id = ?
  `).run(
    updated.name,
    updated.filePath,
    updated.storedPath,
    updated.categoryId,
    updated.subCategoryId,
    updated.parentSoundId,
    updated.thumbnailPath,
    updated.hotkey,
    updated.volume,
    updated.trimStart,
    updated.trimEnd,
    updated.duration,
    updated.favorite ? 1 : 0,
    updated.order,
    updated.updatedAt,
    id
  );

  return updated;
}

function deleteSound(id: string): void {
  const sound = getSound(id);
  if (sound) {
    // Promote sub-soundbites to standalone sounds instead of deleting them
    db.prepare('UPDATE sounds SET parentSoundId = NULL WHERE parentSoundId = ?').run(id);

    // Delete stored file (only if no other sounds reference it)
    if (sound.storedPath && fs.existsSync(sound.storedPath)) {
      const otherRefs = db.prepare('SELECT COUNT(*) as count FROM sounds WHERE storedPath = ? AND id != ?').get(sound.storedPath, id) as { count: number };
      if (otherRefs.count === 0) {
        fs.unlinkSync(sound.storedPath);
      }
    }
    // Delete thumbnail
    if (sound.thumbnailPath && fs.existsSync(sound.thumbnailPath)) {
      fs.unlinkSync(sound.thumbnailPath);
    }
  }
  db.prepare('DELETE FROM sounds WHERE id = ?').run(id);
}

function getSubSounds(parentId: string): Sound[] {
  const rows = db
    .prepare('SELECT * FROM sounds WHERE parentSoundId = ? ORDER BY "order" ASC')
    .all(parentId) as Record<string, unknown>[];
  return rows.map(convertSoundFromDb);
}

function searchSounds(query: string): Sound[] {
  const searchTerm = `%${query}%`;
  return db
    .prepare('SELECT * FROM sounds WHERE name LIKE ? ORDER BY "order" ASC')
    .all(searchTerm) as Sound[];
}

function reorderSounds(categoryId: string | null, soundIds: string[]): void {
  const update = db.prepare('UPDATE sounds SET "order" = ? WHERE id = ?');
  soundIds.forEach((id, index) => {
    update.run(index, id);
  });
}

function getSettings(): Settings {
  const rows = db.prepare('SELECT key, value FROM settings').all() as {
    key: string;
    value: string;
  }[];
  const settings: Record<string, unknown> = {};
  rows.forEach((row) => {
    settings[row.key] = JSON.parse(row.value);
  });
  // Mask the saved mic choice. A restart must read the hold before the first capture.
  if (settings.translateHold === true) settings.micPassthroughEnabled = false;
  return settings as unknown as Settings;
}

/** What the Stream Deck keys show: is the mic muted, and how loud is it. */
function micFlags(): { micMuted: boolean; micVolume: number } {
  const s = getSettings();
  return { micMuted: !s.micPassthroughEnabled, micVolume: s.micVolume ?? 1 };
}

function updateSettings(updates: Partial<Settings>): Settings {
  const upsert = db.prepare(
    'INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)'
  );
  Object.entries(updates).forEach(([key, value]) => {
    // Includes tray, Stream Deck, boot policy, renderer and the LAN settings API.
    if (key === 'translateHold' || (key === 'micPassthroughEnabled' && getSettings().translateHold)) return;
    upsert.run(key, JSON.stringify(value));
  });

  // Handle Start with Windows setting
  if ('startWithWindows' in updates) {
    app.setLoginItemSettings({
      openAtLogin: updates.startWithWindows ?? false,
      args: updates.startWithWindows && getSettings().startMinimized ? ['--minimized'] : [],
    });
  }

  // Handle Start Minimized - update login item args
  if ('startMinimized' in updates) {
    const settings = getSettings();
    if (settings.startWithWindows) {
      app.setLoginItemSettings({
        openAtLogin: true,
        args: updates.startMinimized ? ['--minimized'] : [],
      });
    }
  }

  return getSettings();
}

/**
 * Re-apply the OS "open at login" state to match the stored setting.
 *
 * setLoginItemSettings is otherwise only called when the user toggles the
 * option, so the registry Run entry can silently drift out of sync with the
 * saved preference — e.g. after a reinstall/update (NSIS removes the Run key on
 * uninstall while the settings DB in userData survives with startWithWindows =
 * true), or if the executable path changed. Running this on every launch
 * rewrites the login item with the current exe path so "start with Windows"
 * actually keeps working. Packaged-only: in dev we'd otherwise register the
 * bare electron.exe.
 */
function reconcileLoginItem(): void {
  if (!app.isPackaged) return;
  const settings = getSettings();
  const openAtLogin = settings.startWithWindows ?? false;
  const current = app.getLoginItemSettings();
  const desiredArgs = openAtLogin && settings.startMinimized ? ['--minimized'] : [];
  // Always rewrite when enabled (path/args may be stale); when disabled, only
  // touch it if the OS still thinks we should open at login.
  if (openAtLogin) {
    app.setLoginItemSettings({
      openAtLogin: true,
      path: process.execPath,
      args: desiredArgs,
    });
  } else if (current.openAtLogin) {
    app.setLoginItemSettings({ openAtLogin: false, args: [] });
  }
}

// ============================================================
// File Operations
// ============================================================

function importSound(sourcePath: string): { storedPath: string; duration: number } {
  const fileName = `${uuidv4()}${path.extname(sourcePath)}`;
  const destPath = path.join(SOUNDS_PATH, fileName);
  fs.copyFileSync(sourcePath, destPath);

  // Duration will be calculated in the renderer using Web Audio API
  // We set 0 here and update it after loading
  return { storedPath: destPath, duration: 0 };
}

function copyThumbnail(sourcePath: string): string {
  const fileName = `${uuidv4()}${path.extname(sourcePath)}`;
  const destPath = path.join(THUMBNAILS_PATH, fileName);
  fs.copyFileSync(sourcePath, destPath);
  return destPath;
}

async function selectSoundFiles(): Promise<string[] | null> {
  const result = await dialog.showOpenDialog({
    title: 'Select Sound Files',
    filters: [
      { name: 'Audio Files', extensions: ['mp3', 'wav', 'ogg', 'flac', 'm4a', 'webm'] },
      { name: 'All Files', extensions: ['*'] },
    ],
    properties: ['openFile', 'multiSelections'],
  });
  return result.canceled ? null : result.filePaths;
}

async function selectImageFile(): Promise<string | null> {
  const result = await dialog.showOpenDialog({
    title: 'Select Image',
    filters: [
      { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] },
    ],
    properties: ['openFile'],
  });
  return result.canceled ? null : result.filePaths[0];
}

function getSoundData(soundPath: string): Buffer {
  return fs.readFileSync(soundPath);
}

// ============================================================
// Hotkey Management
// ============================================================

const registeredHotkeys = new Map<string, string>(); // hotkey -> soundId

function registerHotkey(hotkey: string, soundId: string): boolean {
  try {
    // Unregister if already registered
    if (registeredHotkeys.has(hotkey)) {
      globalShortcut.unregister(hotkey);
    }

    const success = globalShortcut.register(hotkey, () => {
      mainWindow?.webContents.send('hotkey:triggered', soundId);
    });

    if (success) {
      registeredHotkeys.set(hotkey, soundId);
    }
    return success;
  } catch (error) {
    console.error('Failed to register hotkey:', error);
    return false;
  }
}

function unregisterHotkey(hotkey: string): void {
  try {
    globalShortcut.unregister(hotkey);
    registeredHotkeys.delete(hotkey);
  } catch (error) {
    console.error('Failed to unregister hotkey:', error);
  }
}

let stopAllHotkey: string | null = null;

function registerStopAllHotkey(hotkey: string): boolean {
  try {
    if (stopAllHotkey) {
      globalShortcut.unregister(stopAllHotkey);
    }

    const success = globalShortcut.register(hotkey, () => {
      mainWindow?.webContents.send('hotkey:stopAll');
    });

    if (success) {
      stopAllHotkey = hotkey;
    }
    return success;
  } catch (error) {
    console.error('Failed to register stop all hotkey:', error);
    return false;
  }
}

let pauseResumeHotkeyStr: string | null = null;

function registerPauseResumeHotkey(hotkey: string): boolean {
  try {
    if (pauseResumeHotkeyStr) {
      globalShortcut.unregister(pauseResumeHotkeyStr);
    }

    if (!hotkey) {
      pauseResumeHotkeyStr = null;
      return true;
    }

    const success = globalShortcut.register(hotkey, () => {
      mainWindow?.webContents.send('hotkey:pauseResume');
    });

    if (success) {
      pauseResumeHotkeyStr = hotkey;
    }
    return success;
  } catch (error) {
    console.error('Failed to register pause/resume hotkey:', error);
    return false;
  }
}

// Re-register all hotkeys (called on app start)
function registerAllHotkeys(): void {
  const sounds = getSounds();
  sounds.forEach((sound) => {
    if (sound.hotkey) {
      registerHotkey(sound.hotkey, sound.id);
    }
  });

  const settings = getSettings();
  if (settings.stopAllHotkey) {
    registerStopAllHotkey(settings.stopAllHotkey);
  }
  if (settings.pauseResumeHotkey) {
    registerPauseResumeHotkey(settings.pauseResumeHotkey);
  }
}

// ============================================================
// Window and Tray
// ============================================================

let mainWindow: BrowserWindow | null = null;
// The tray lives in tray.ts: the mic feed's controls (restart, mic, profile,
// output, mute) plus a health dot painted from the chain watch's verdict.
function createTray(): void {
  createFeedTray({
    iconPath: isDev ? path.join(__dirname, '../icon.ico') : path.join(app.getAppPath(), 'icon.ico'),
    dataDir: APP_DATA_PATH,
    chain,
    audioRig,
    window: () => mainWindow,
    getSettings,
    updateSettings,
    toast: showAudioToast,
    settingsChanged: () => mainWindow?.webContents.send('settings:updated'),
    quit: () => app.quit(),
  });
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1500,
    height: 800,
    minWidth: 1000,
    minHeight: 600,
    frame: false, // Frameless for custom title bar
    backgroundColor: '#1a1a2e',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js'),
      webviewTag: true, // Enable webview for Navigator
    },
    icon: isDev
      ? path.join(__dirname, '../icon.ico')
      : path.join(app.getAppPath(), 'icon.ico'),
  });

  // Load the app
  if (isDev) {
    mainWindow.loadURL('http://localhost:3456');
    mainWindow.webContents.openDevTools();
  } else {
    // Load from static export - path relative to the app root in production
    const htmlPath = path.join(app.getAppPath(), 'out', 'index.html');
    console.log('Loading HTML from:', htmlPath);
    mainWindow.loadFile(htmlPath);
  }

  // The renderer's console on disk, so the next silent failure explains itself.
  wireRendererLog(mainWindow.webContents, APP_DATA_PATH);

  // Handle close to tray
  mainWindow.on('close', (event) => {
    const settings = getSettings();
    if (settings.minimizeToTray && !isQuitting) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// ============================================================
// IPC Handlers
// ============================================================

function setupIpcHandlers(): void {
  // Database - Categories
  ipcMain.handle('db:getCategories', () => getCategories());
  ipcMain.handle('db:createCategory', (_, name: string) => createCategory(name));
  ipcMain.handle('db:updateCategory', (_, id: string, name: string) =>
    updateCategory(id, name)
  );
  ipcMain.handle('db:deleteCategory', (_, id: string) => deleteCategory(id));
  ipcMain.handle('db:reorderCategories', (_, ids: string[]) =>
    reorderCategories(ids)
  );

  // Database - SubCategories
  ipcMain.handle('db:getSubCategories', (_, categoryId: string) =>
    getSubCategories(categoryId)
  );
  ipcMain.handle('db:getAllSubCategories', () => getAllSubCategories());
  ipcMain.handle('db:createSubCategory', (_, categoryId: string, name: string) =>
    createSubCategory(categoryId, name)
  );
  ipcMain.handle('db:updateSubCategory', (_, id: string, updates: SubCategoryUpdate | string) =>
    updateSubCategory(id, typeof updates === 'string' ? { name: updates } : updates)
  );
  ipcMain.handle('db:deleteSubCategory', (_, id: string) => deleteSubCategory(id));
  ipcMain.handle('db:reorderSubCategories', (_, ids: string[]) =>
    reorderSubCategories(ids)
  );

  // Database - Sounds
  ipcMain.handle('db:getSounds', (_, categoryId?: string | null) =>
    getSounds(categoryId)
  );
  ipcMain.handle('db:getSound', (_, id: string) => getSound(id));
  ipcMain.handle('db:createSound', (_, sound: Partial<Sound>) =>
    createSound(sound)
  );
  ipcMain.handle('db:updateSound', (_, id: string, updates: Partial<Sound>) =>
    updateSound(id, updates)
  );
  ipcMain.handle('db:deleteSound', (_, id: string) => deleteSound(id));
  ipcMain.handle('db:searchSounds', (_, query: string) => searchSounds(query));
  ipcMain.handle('db:reorderSounds', (_, categoryId: string | null, soundIds: string[]) =>
    reorderSounds(categoryId, soundIds)
  );

  // Database - Settings
  ipcMain.handle('db:getSettings', () => getSettings());
  ipcMain.handle('db:updateSettings', (_, settings: Partial<Settings>) =>
    updateSettings(settings)
  );

  // File operations
  ipcMain.handle('file:importSound', (_, sourcePath: string) =>
    importSound(sourcePath)
  );
  ipcMain.handle('file:selectSoundFiles', () => selectSoundFiles());
  ipcMain.handle('file:selectImageFile', () => selectImageFile());
  ipcMain.handle('file:copyThumbnail', (_, sourcePath: string) =>
    copyThumbnail(sourcePath)
  );
  ipcMain.handle('file:getSoundData', (_, soundPath: string) =>
    getSoundData(soundPath)
  );

  // Restart VB-CABLE audio device (async to avoid freezing)
  ipcMain.handle('audio:restartCable', () => {
    return new Promise((resolve) => {
      const cmd = `powershell -NoProfile -Command "Get-PnpDevice | Where-Object { $_.FriendlyName -like '*VB-Audio*' } | ForEach-Object { Disable-PnpDevice -InstanceId $_.InstanceId -Confirm:$false; Start-Sleep -Seconds 2; Enable-PnpDevice -InstanceId $_.InstanceId -Confirm:$false }"`;
      exec(cmd, { timeout: 20000 }, (err) => {
        if (err) {
          console.error('Failed to restart VB-CABLE:', err.message);
          resolve({ success: false, error: err.message });
        } else {
          resolve({ success: true });
        }
      });
    });
  });

  // Hotkeys
  ipcMain.handle('hotkey:register', (_, hotkey: string, soundId: string) =>
    registerHotkey(hotkey, soundId)
  );
  ipcMain.handle('hotkey:unregister', (_, hotkey: string) =>
    unregisterHotkey(hotkey)
  );
  ipcMain.handle('hotkey:registerStopAll', (_, hotkey: string) =>
    registerStopAllHotkey(hotkey)
  );
  ipcMain.handle('hotkey:registerPauseResume', (_, hotkey: string) =>
    registerPauseResumeHotkey(hotkey)
  );

  // Sub-sounds
  ipcMain.handle('db:getSubSounds', (_, parentId: string) =>
    getSubSounds(parentId)
  );

  // Window operations
  ipcMain.on('window:minimize', () => mainWindow?.minimize());
  ipcMain.on('window:maximize', () => {
    if (mainWindow?.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow?.maximize();
    }
  });
  ipcMain.on('window:close', () => mainWindow?.close());
  ipcMain.on('window:hide', () => mainWindow?.hide());
  ipcMain.on('window:show', () => {
    mainWindow?.show();
    mainWindow?.focus();
  });
}

// ============================================================
// App Lifecycle
// ============================================================

/**
 * One line per lifecycle step into carbonboard-data/main.log. The renderer has
 * renderer.log and the mic chain has chain.log, but a main process that dies
 * before either exists leaves nothing at all -- which is exactly what happened
 * at logon on 2026-09-16: no CarbonBoard, no log, no way to say why.
 */
function bootLog(line: string): void {
  try {
    fs.mkdirSync(APP_DATA_PATH, { recursive: true });
    fs.appendFileSync(path.join(APP_DATA_PATH, 'main.log'),
      `${new Date().toISOString()}  ${line}  pid=${process.pid} argv=${JSON.stringify(process.argv.slice(1))}\n`);
  } catch { /* logging must never take the app down */ }
}
bootLog(`start  v${app.getVersion()} packaged=${app.isPackaged} exe=${process.execPath}`);
process.on('uncaughtException', err => bootLog(`uncaught  ${err?.stack ?? err}`));
process.on('unhandledRejection', reason => bootLog(`unhandled  ${(reason as Error)?.stack ?? String(reason)}`));

// Prevent multiple instances
const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  bootLog('quit  another instance holds the single-instance lock; handing off');
  app.quit();
} else {
  app.on('ready', () => bootLog('ready'));
  app.on('before-quit', () => bootLog('before-quit'));
  app.on('render-process-gone', (_e, _wc, details) => bootLog(`render-process-gone  ${details.reason} exit=${details.exitCode}`));
  app.on('child-process-gone', (_e, details) => bootLog(`child-process-gone  ${details.type} ${details.reason} exit=${details.exitCode}`));
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.on('ready', () => {
    // Register custom protocol for serving local files (images/thumbnails)
    protocol.handle('local-file', (request) => {
      // Remove protocol and decode, handle Windows paths
      let filePath = decodeURIComponent(request.url.replace('local-file://', ''));
      // Convert backslashes to forward slashes for file:// URL
      filePath = filePath.replace(/\\/g, '/');
      // Ensure path starts with / for file:// protocol on Windows
      if (!filePath.startsWith('/')) {
        filePath = '/' + filePath;
      }
      return net.fetch('file://' + filePath);
    });

    // Set up permissions for the Navigator webview sessions
    const allowedPermissions = ['media', 'audioCapture', 'mediaKeySystem', 'midi', 'midiSysex'];

    const navigatorSession = session.fromPartition('persist:navigator');
    navigatorSession.setPermissionRequestHandler((webContents, permission, callback) => {
      callback(allowedPermissions.includes(permission));
    });
    navigatorSession.setPermissionCheckHandler((webContents, permission) => {
      return allowedPermissions.includes(permission);
    });

    // Mirror webview session (for dual audio output)
    const mirrorSession = session.fromPartition('persist:navigator-mirror');
    mirrorSession.setPermissionRequestHandler((webContents, permission, callback) => {
      callback(allowedPermissions.includes(permission));
    });
    mirrorSession.setPermissionCheckHandler((webContents, permission) => {
      return allowedPermissions.includes(permission);
    });

    initDatabase();
    reconcileLoginItem();
    setupIpcHandlers();
    createWindow();
    createTray();
    registerAllHotkeys();
    startApiServer();

    // The clip server is the library; this PC mirrors it. Sync runs on its own
    // so a clip added from a phone is here by the time it is tapped.
    initClipSync(
      {
        db,
        soundsPath: SOUNDS_PATH,
        onChanged: () => mainWindow?.webContents.send('settings:updated'),
        createSound: createSound as unknown as (s: Record<string, unknown>) => { id: string },
        getCategories,
        createCategory,
        getSubCategories,
        createSubCategory,
      },
      process.env.CARBONBOARD_CLIP_SERVER,
    );
    startPeriodicSync(15);

    // ── the audio rig, asserted rather than assumed ──────────────────────────
    // Everything below exists so that none of it ever has to be thought about:
    // the app starts with Windows, the cable stays the system recording device,
    // the passthrough stays on, and the profile hotkeys are the ones the Stream
    // Deck already sends.
    audioRig.setProfilesPath(path.join(APP_DATA_PATH, 'audio-profiles.json'));
    audioRig.setCaptureChangeHandler(label => {
      // The renderer captures BY LABEL, not by the deviceId hash: hashes are
      // per-origin and change when Windows renumbers an endpoint, which is
      // exactly how a pinned mic silently became the wrong one.
      updateSettings({ micInputLabel: label } as Partial<Settings>);
      mainWindow?.webContents.send('settings:updated');
    });
    // Restore which physical mic we are mixing, so a restart does not report
    // "no profile" while quietly capturing the right one.
    audioRig.primeCaptureMic((getSettings() as unknown as { micInputLabel?: string | null }).micInputLabel ?? null);
    registerProfileHotkeys();
    void enforceAudioRig();
    // Two of the Stream Deck keys are Multi-Action routines that set the device
    // themselves and never send a keystroke. Watching the endpoint means those
    // work identically to the hotkey ones, with nothing re-authored.
    audioRig.startDeviceWatch(profile => {
      showAudioToast(profile.name, profile.mic, profile.output);
      mainWindow?.webContents.send('settings:updated');
    });
    // A driver update, a newly-plugged headset or a leftover switcher can steal
    // the default recording device back, and the only symptom is that nobody
    // hears your clips any more. Cheap to re-assert; expensive to notice.
    setInterval(() => {
      void audioRig.ensureCablePinned();
      void audioRig.ensureCableFormat();
    }, 60_000);

    // Signal-through watch: the renderer says when something should be on the
    // cable, Windows says whether anything is, and a mismatch is healed by
    // re-opening the output path (the only thing that fixed it by hand).
    ipcMain.on('mic:telemetry', (_e, t: MicTelemetry) => chain.onTelemetry(t));
    // What is playing, for /api/playing. The renderer owns the audio elements, so
    // main can only know this second-hand; it reports every 250ms while anything
    // plays and once more (empty) when the last clip ends.
    ipcMain.on('playback:state', (_e, p: PlaybackTelemetry) => { playback = p; playbackAt = Date.now(); });
    chain.start({
      restartPassthrough: () => {
        if (!mainWindow || mainWindow.isDestroyed()) return false;
        mainWindow.webContents.send('mic:restart');
        return true;
      },
      toast: (title, detail) => showAudioToast(title, detail, null),
      captureMic: () => audioRig.getCaptureMic(),
    });

    // Handle start minimized (from command line or startup)
    const settings = getSettings();
    const startMinimized = process.argv.includes('--minimized') || settings.startMinimized;
    if (startMinimized && mainWindow) {
      mainWindow.hide();
    }
  });

  // ============================================================
  // Local HTTP API (for BobbyBot / external control)
  // ============================================================

  function getLanIp(): string {
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
      for (const iface of interfaces[name] || []) {
        if (iface.family === 'IPv4' && !iface.internal) {
          return iface.address;
        }
      }
    }
    return '127.0.0.1';
  }

  /**
   * The settings this rig must have for the soundboard to just work, applied on
   * every boot instead of documented somewhere. Each one is a thing that stops
   * clips reaching the far end if it drifts.
   */
  async function enforceAudioRig(): Promise<void> {
    const s = getSettings();
    const want: Partial<Settings> = {};
    if (!s.startWithWindows) want.startWithWindows = true;
    if (!s.startMinimized) want.startMinimized = true;
    if (!s.micPassthroughEnabled) want.micPassthroughEnabled = true;
    if (Object.keys(want).length) {
      updateSettings(want);
      mainWindow?.webContents.send('settings:updated');
    }
    reconcileLoginItem();
    const pinned = await audioRig.ensureCablePinned();
    if (!pinned) console.warn('[audio] VB-CABLE is not installed — clips cannot reach the mic feed.');
    // Both ends at 48 kHz, or Discord's voice gate never closes. See ensureCableFormat.
    await audioRig.ensureCableFormat();
  }

  /**
   * The profile hotkeys, taken from SoundSwitch's own config on first run.
   *
   * Registering the SAME combinations is what lets SoundSwitch be uninstalled
   * without touching the Stream Deck: those keys send Ctrl+Alt+Shift+<key>, and
   * from the deck's point of view nothing has changed about who answers.
   */
  function registerProfileHotkeys(): void {
    for (const profile of audioRig.readProfiles()) {
      if (!profile.hotkey) continue;
      try {
        globalShortcut.unregister(profile.hotkey);
        const ok = globalShortcut.register(profile.hotkey, () => {
          audioRig.applyProfile(profile.name)
            .then(r => {
              // The whole point of the key is that you get told. Without this you
              // press it and stare at the tray wondering whether it took.
              showAudioToast(r.applied, r.mic, r.output);
              mainWindow?.webContents.send('settings:updated');
            })
            .catch(err => {
              // A key that does nothing and says nothing is indistinguishable
              // from a key that is not wired up — which is exactly how the A50
              // button read when its device lookup was failing.
              const msg = err instanceof Error ? err.message : String(err);
              console.error(`[audio] ${profile.name}:`, err);
              showAudioToast(profile.name, null, null, 5200, msg);
            });
        });
        if (!ok) console.warn(`[audio] hotkey ${profile.hotkey} (${profile.name}) is taken — is SoundSwitch still running?`);
      } catch (err) {
        console.warn(`[audio] bad hotkey for ${profile.name}:`, err);
      }
    }
  }

  function startApiServer() {
    const API_PORT = 9502;

    const server = http.createServer(async (req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Access-Control-Allow-Origin', '*');

      if (req.method === 'OPTIONS') {
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
        res.writeHead(204);
        res.end();
        return;
      }

      const url = new URL(req.url || '/', `http://localhost:${API_PORT}`);
      const pathname = url.pathname;

      try {
        // GET /api/info — connection info for remote UI
        if (req.method === 'GET' && pathname === '/api/info') {
          const ip = getLanIp();
          res.writeHead(200);
          res.end(JSON.stringify({ ip, port: API_PORT, url: `http://${ip}:${API_PORT}` }));
          return;
        }

        // GET /api/categories — list all categories with sub-categories
        if (req.method === 'GET' && pathname === '/api/categories') {
          const categories = getCategories();
          const allSubs = getAllSubCategories();
          const result = categories.map((cat) => ({
            ...cat,
            subCategories: allSubs.filter((s) => s.categoryId === cat.id),
          }));
          res.writeHead(200);
          res.end(JSON.stringify({ categories: result }));
          return;
        }

        // GET /api/sounds — list all sounds, optional ?category=name&q=search
        if (req.method === 'GET' && pathname === '/api/sounds') {
          const categoryName = url.searchParams.get('category');
          const query = url.searchParams.get('q');

          let sounds: Sound[];

          if (query) {
            sounds = searchSounds(query);
          } else if (categoryName) {
            const categories = getCategories();
            const cat = categories.find(
              (c) => c.name.toLowerCase() === categoryName.toLowerCase()
            );
            sounds = cat ? getSounds(cat.id) : [];
          } else {
            sounds = getSounds();
          }

          // Strip internal paths, return useful info
          const result = sounds.map((s) => ({
            id: s.id,
            name: s.name,
            categoryId: s.categoryId,
            subCategoryId: s.subCategoryId,
            parentSoundId: s.parentSoundId,
            duration: s.duration,
            trimStart: s.trimStart,
            trimEnd: s.trimEnd,
            favorite: s.favorite,
            volume: s.volume,
            order: s.order,
            hasThumbnail: !!s.thumbnailPath,
          }));

          res.writeHead(200);
          res.end(JSON.stringify({ sounds: result, count: result.length }));
          return;
        }

        // POST /api/play/:id — play a sound by ID or name
        if (req.method === 'POST' && pathname.startsWith('/api/play/')) {
          const idOrName = decodeURIComponent(pathname.replace('/api/play/', ''));

          // Try by ID first, then search by name
          let sound = getSound(idOrName);
          if (!sound) {
            const results = searchSounds(idOrName);
            if (results.length > 0) sound = results[0];
          }

          if (!sound) {
            res.writeHead(404);
            res.end(JSON.stringify({ error: `Sound "${idOrName}" not found.` }));
            return;
          }

          // Trigger playback via the renderer (same as hotkey)
          mainWindow?.webContents.send('hotkey:triggered', sound.id);

          res.writeHead(200);
          res.end(
            JSON.stringify({
              success: true,
              sound: { id: sound.id, name: sound.name },
              message: `Playing "${sound.name}"`,
            })
          );
          return;
        }

        // POST /api/play-clip — play by CLIP-SERVER id, the library everything
        // else speaks. Pulls the clip first if this PC has never seen it, so a
        // sound uploaded from a phone thirty seconds ago still works.
        //
        // ONE PART of a clip is asked for as `<clip id>#t=<start>,<end>` (seconds
        // in the clip's own file, the axis trimStart counts on) — the soundboard
        // overlay in Cortex Desktop, where you drag over a clip's words and play
        // just that line. It rides on the id because the path from there to here
        // (gateway → node agent → this) forwards the clip id and the volume and
        // nothing else, and a field it did not know would be dropped silently.
        // A CarbonBoard too old to read the suffix answers "not in the library",
        // which is the honest answer, rather than playing the whole clip.
        if (req.method === 'POST' && pathname === '/api/play-clip') {
          let body = '';
          req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
          req.on('end', async () => {
            try {
              const { clipId } = JSON.parse(body || '{}') as { clipId?: string };
              if (!clipId) {
                res.writeHead(400);
                res.end(JSON.stringify({ error: 'clipId required' }));
                return;
              }
              const part = /^(.+?)#t=([\d.]+),([\d.]+)$/.exec(clipId);
              const range = part
                ? { start: Math.max(0, Number(part[2])), end: Number(part[3]) }
                : null;
              if (range && !(range.end - range.start >= 0.02)) {
                res.writeHead(400);
                res.end(JSON.stringify({ error: 'That part is too short to play' }));
                return;
              }
              const soundId = await ensureClip(part ? part[1] : clipId);
              if (!soundId) {
                res.writeHead(404);
                res.end(JSON.stringify({ error: `Clip ${clipId} is not in the library` }));
                return;
              }
              const sound = getSound(soundId);
              mainWindow?.webContents.send('hotkey:triggered', soundId, range ?? undefined);
              res.writeHead(200);
              res.end(JSON.stringify({ success: true, sound: { id: soundId, name: sound?.name ?? null }, ...(range ? { range } : {}) }));
            } catch (err) {
              res.writeHead(500);
              res.end(JSON.stringify({ error: (err as Error).message }));
            }
          });
          return;
        }

        // POST /api/sync — mirror the clip server now.
        if (req.method === 'POST' && pathname === '/api/sync') {
          const result = await syncClips();
          res.writeHead(result.ok ? 200 : 500);
          res.end(JSON.stringify(result));
          return;
        }

        // ── the audio rig (Voicemeeter) ──────────────────────────────────────
        // Absent Voicemeeter these answer honestly rather than erroring: a PC
        // that can play clips but cannot switch mics is a normal state, not a
        // fault, and the console renders it as such.

        if (req.method === 'GET' && pathname === '/api/audio/status') {
          const st = await audioRig.status();
          res.writeHead(200);
          res.end(JSON.stringify({ ...st, micMuted: !getSettings().micPassthroughEnabled, chain: chain.status(), playback: playbackView() }));
          return;
        }

        // GET /api/playing -- the transport: what is playing, how far in, paused
        // or not, plus the layering flag and the two loudness knobs.
        if (req.method === 'GET' && pathname === '/api/playing') {
          res.writeHead(200);
          res.end(JSON.stringify(playbackView()));
          return;
        }

        // POST /api/audio/passthrough/restart -- tear down and re-open the mic
        // output path. What a human did on 2026-09-15 to bring a dead feed back;
        // the chain watch does the same on its own, this is the manual handle.
        if (req.method === 'POST' && pathname === '/api/audio/passthrough/restart') {
          const ok = chain.heal('api');
          res.writeHead(ok ? 200 : 503);
          res.end(JSON.stringify({ ok, chain: chain.status() }));
          return;
        }

        if (req.method === 'GET' && pathname === '/api/audio/devices') {
          try {
            res.writeHead(200);
            res.end(JSON.stringify(await audioRig.listDevices()));
          } catch (err) {
            res.writeHead(503);
            res.end(JSON.stringify({ error: (err as Error).message }));
          }
          return;
        }

        // ── the device picker (Cortex Desktop's Shift+` overlay, Audio tab, 2026-11-13) ──
        // "I can pick any of my mics with icons, and audio devices." The same two choices as the
        // tray's Microphone and Headphones / speakers menus, over HTTP:
        //   GET  /api/audio/pick    -> every mic and output with the one in use marked. Answered
        //                              from the tray's warm cache, so an overlay opening mid-game
        //                              never waits on a PowerShell; a cache older than a minute
        //                              (or none yet) is re-read first.
        //   POST /api/audio/input   { name } -> the mic CarbonBoard captures and passes into the
        //                              cable. NOT the Windows default recording device: that stays
        //                              CABLE Output, or the clips leave the mic feed.
        //   POST /api/audio/output  { name } -> the Windows default playback device (all roles).
        // A name must be one the list holds, so nothing else can be set through here.
        if (req.method === 'GET' && pathname === '/api/audio/pick') {
          if (Date.now() - cachedDevices().at > 60_000) await refreshDevices();
          const { inputs, outputs, at } = cachedDevices();
          const mic = audioRig.getCaptureMic();
          const out = audioRig.getLastOutput();
          res.writeHead(200);
          res.end(JSON.stringify({
            ok: true,
            at,
            inputs: inputs.filter(n => !audioRig.isCable(n)).map(name => ({ name, current: audioRig.sameDevice(name, mic) })),
            outputs: outputs.filter(n => !/cable input/i.test(n)).map(name => ({ name, current: audioRig.sameDevice(name, out) })),
            micMuted: !getSettings().micPassthroughEnabled,
            translateHold: getSettings().translateHold === true,
          }));
          return;
        }
        if (req.method === 'POST' && (pathname === '/api/audio/input' || pathname === '/api/audio/output')) {
          const body = await readJsonBody(req);
          const asked = typeof body['name'] === 'string' ? body['name'] : '';
          const isInput = pathname === '/api/audio/input';
          const list = isInput
            ? cachedDevices().inputs.filter(n => !audioRig.isCable(n))
            : cachedDevices().outputs.filter(n => !/cable input/i.test(n));
          const name = list.find(n => n === asked) ?? list.find(n => audioRig.sameDevice(n, asked));
          if (!name) {
            res.writeHead(404);
            res.end(JSON.stringify({ ok: false, error: `${asked || 'That device'} is not in the ${isInput ? 'microphone' : 'playback'} list` }));
            return;
          }
          try {
            if (isInput) {
              audioRig.setCaptureMic(name);
              showAudioToast('Microphone', name, audioRig.getLastOutput());
            } else {
              const ok = await audioRig.setDefaultOutput(name);
              if (!ok) throw new Error('Windows did not find that device');
              showAudioToast('Output', audioRig.getCaptureMic(), name);
            }
            res.writeHead(200);
            res.end(JSON.stringify({ ok: true, name }));
          } catch (err) {
            res.writeHead(500);
            res.end(JSON.stringify({ ok: false, error: (err as Error).message }));
          }
          return;
        }

        if (req.method === 'POST' && pathname === '/api/audio/profile') {
          let body = '';
          req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
          req.on('end', async () => {
            try {
              const { profile } = JSON.parse(body || '{}') as { profile?: string };
              if (!profile) {
                res.writeHead(400);
                res.end(JSON.stringify({ error: 'profile required' }));
                return;
              }
              const applied = await audioRig.applyProfile(profile);
              showAudioToast(applied.applied, applied.mic, applied.output);
              res.writeHead(200);
              res.end(JSON.stringify({ ok: true, ...applied }));
            } catch (err) {
              res.writeHead(500);
              res.end(JSON.stringify({ error: (err as Error).message }));
            }
          });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/audio/translate') {
          if (req.socket.remoteAddress !== '127.0.0.1' || req.headers.origin !== undefined ||
              req.headers['content-type'] !== 'application/json') {
            res.writeHead(403);
            res.end(JSON.stringify({ error: 'Only the local translator can change this mute.' }));
            return;
          }
          const hold = (await readJsonBody(req))?.hold;
          if (typeof hold !== 'boolean') {
            res.writeHead(400);
            res.end(JSON.stringify({ error: 'Expected a boolean hold.' }));
            return;
          }
          db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('translateHold', ?)").run(JSON.stringify(hold));
          mainWindow?.webContents.send('settings:updated');
          // The flag alone says nothing about a capture the renderer still has open.
          if (hold && !await new Promise<boolean>(resolve => {
            const finish = (ok: boolean) => {
              clearTimeout(timer);
              ipcMain.removeListener('mic:telemetry', check);
              resolve(ok);
            };
            const check = (e: Electron.IpcMainEvent, t: MicTelemetry) => {
              if (e.sender === mainWindow?.webContents && t.translateHeld && !t.passthrough) finish(true);
            };
            const timer = setTimeout(() => finish(false), 5000);
            ipcMain.on('mic:telemetry', check);
          })) {
            res.writeHead(503);
            res.end(JSON.stringify({ error: 'CarbonBoard could not confirm that your microphone stopped.' }));
            return;
          }
          res.writeHead(200);
          res.end(JSON.stringify({ ...micFlags(), translateHold: getSettings().translateHold }));
          return;
        }

        // GET /api/audio/mic -- the mute flag and the mic volume, nothing else.
        // The Stream Deck keys poll this every second to paint themselves, so it
        // must not touch the audio stack: /api/audio/status costs a PowerShell
        // process per call.
        if (req.method === 'GET' && pathname === '/api/audio/mic') {
          res.writeHead(200);
          res.end(JSON.stringify(micFlags()));
          return;
        }

        // Mute is the soundboard's own passthrough, not a mixer channel: with
        // no mixer in the chain, "mute my mic" means stop passing it through.
        if (req.method === 'POST' && pathname === '/api/audio/mic') {
          let body = '';
          req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
          req.on('end', async () => {
            try {
              const { mute, toggle, volumeStep } = JSON.parse(body || '{}') as { mute?: boolean; toggle?: boolean; volumeStep?: number };
              // `toggle` is the Stream Deck key: flip, toast as the tray does, and
              // answer with the flag alone. A key press should not wait on the
              // PowerShell that audioRig.status() spawns.
              if (toggle) {
                const s = getSettings();
                if (s.translateHold) {
                  showAudioToast('Mic muted by Translate', 'Turn off Translate in the soundboard first.', null);
                } else {
                  updateSettings({ micPassthroughEnabled: !s.micPassthroughEnabled });
                  mainWindow?.webContents.send('settings:updated');
                  showAudioToast(s.micPassthroughEnabled ? 'Mic muted' : 'Mic unmuted', audioRig.getCaptureMic(), null);
                }
                res.writeHead(200);
                res.end(JSON.stringify(micFlags()));
                return;
              }
              // `volumeStep` is the Stream Deck boost keys: nudge the passthrough's
              // gain. It is the window's own mic slider (micVolume, 0..2), so the
              // slider and the keys can never disagree about how loud the mic is.
              if (typeof volumeStep === 'number' && Number.isFinite(volumeStep)) {
                const next = Math.min(2, Math.max(0, (getSettings().micVolume ?? 1) + volumeStep));
                updateSettings({ micVolume: Math.round(next * 100) / 100 });
                mainWindow?.webContents.send('settings:updated');
                res.writeHead(200);
                res.end(JSON.stringify(micFlags()));
                return;
              }
              if (mute != null) {
                updateSettings({ micPassthroughEnabled: !mute });
                mainWindow?.webContents.send('settings:updated');
              }
              const st = await audioRig.status();
              res.writeHead(200);
              res.end(JSON.stringify({ ...st, micMuted: !getSettings().micPassthroughEnabled }));
            } catch (err) {
              res.writeHead(500);
              res.end(JSON.stringify({ error: (err as Error).message }));
            }
          });
          return;
        }

        // POST /api/stop — stop all sounds
        // Optional body { soundId } or { clipId } stops just that clip (layering
        // mode); no body keeps the old meaning, stop everything.
        if (req.method === 'POST' && pathname === '/api/stop') {
          const body = await readJsonBody(req);
          const soundId = targetSoundId(body);
          if (soundId) {
            const cmd: PlaybackCommand = { action: 'stop', soundId };
            mainWindow?.webContents.send('playback:control', cmd);
          } else {
            mainWindow?.webContents.send('hotkey:stopAll');
          }
          res.writeHead(200);
          res.end(JSON.stringify({ success: true, message: soundId ? 'Stopped that sound.' : 'Stopped all sounds.' }));
          return;
        }

        // POST /api/pause — pause/resume
        // Body { action: pause|resume|toggle, soundId|clipId } targets one clip;
        // no body toggles the last-started clip, which is what the hotkey does.
        if (req.method === 'POST' && pathname === '/api/pause') {
          const body = await readJsonBody(req);
          const rawAction = String(body['action'] ?? 'toggle');
          // Seek rides on this route as `action: "seek:<seconds>"` (or `seek` +
          // `position`) because the node agent forwards only action/soundId/clipId
          // to /api/pause — a new route would need every agent updated first.
          const seekMatch = /^seek(?::([0-9.]+))?$/.exec(rawAction);
          const action: PlaybackCommand['action'] =
            seekMatch ? 'seek' : rawAction === 'pause' || rawAction === 'resume' ? rawAction : 'toggle';
          const position = seekMatch
            ? Number(seekMatch[1] ?? body['position'] ?? 0)
            : undefined;
          const soundId = targetSoundId(body);
          if (action === 'seek' && !(Number.isFinite(position) && (position as number) >= 0)) {
            res.writeHead(400);
            res.end(JSON.stringify({ error: 'seek needs a position in seconds' }));
            return;
          }
          if (!soundId && action === 'toggle') {
            mainWindow?.webContents.send('hotkey:pauseResume');
          } else {
            const cmd: PlaybackCommand = { action, ...(soundId ? { soundId } : {}), ...(action === 'seek' ? { position } : {}) };
            mainWindow?.webContents.send('playback:control', cmd);
          }
          res.writeHead(200);
          res.end(JSON.stringify({ success: true, message: `Sent ${action}.` }));
          return;
        }

        // GET /api/settings — get current settings
        if (req.method === 'GET' && pathname === '/api/settings') {
          const settings = getSettings();
          res.writeHead(200);
          res.end(JSON.stringify(settings));
          return;
        }

        // POST /api/settings — update settings
        if (req.method === 'POST' && pathname === '/api/settings') {
          let body = '';
          req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
          req.on('end', () => {
            try {
              const updates = JSON.parse(body);
              const updated = updateSettings(updates);
              // Notify renderer to reload settings
              mainWindow?.webContents.send('settings:updated');
              res.writeHead(200);
              res.end(JSON.stringify(updated));
            } catch (err) {
              res.writeHead(400);
              res.end(JSON.stringify({ error: (err as Error).message }));
            }
          });
          return;
        }

        // GET /api/devices — get audio devices from renderer
        if (req.method === 'GET' && pathname === '/api/devices') {
          if (!mainWindow) {
            res.writeHead(500);
            res.end(JSON.stringify({ error: 'App not ready' }));
            return;
          }
          try {
            const devices = await mainWindow.webContents.executeJavaScript(`
              navigator.mediaDevices.enumerateDevices().then(devices =>
                devices.filter(d => d.kind === 'audiooutput' || d.kind === 'audioinput')
                  .map(d => ({ deviceId: d.deviceId, label: d.label, kind: d.kind }))
              )
            `);
            res.writeHead(200);
            res.end(JSON.stringify({ devices }));
          } catch (err) {
            res.writeHead(500);
            res.end(JSON.stringify({ error: (err as Error).message }));
          }
          return;
        }

        // Discord RPC Voice Mixer
        if (req.method === 'GET' && pathname === '/api/discord/connect') {
          try {
            const { connectDiscordRPC, isConnected, lastError } = await import('./discord-rpc');
            if (isConnected()) {
              res.writeHead(200);
              res.end(JSON.stringify({ success: true, message: 'Already connected' }));
            } else {
              const ok = await connectDiscordRPC();
              res.writeHead(200);
              res.end(JSON.stringify({
                success: ok,
                message: ok ? 'Connected' : `Failed: ${lastError || 'Discord not found'}. Make sure Discord desktop app is open and fully loaded.`
              }));
            }
          } catch (err) {
            console.error('Discord RPC error:', err);
            res.writeHead(200);
            res.end(JSON.stringify({ success: false, message: 'Error: ' + (err as Error).message }));
          }
          return;
        }

        if (req.method === 'GET' && pathname === '/api/discord/voice') {
          const { getVoiceChannel, isConnected } = await import('./discord-rpc');
          if (!isConnected()) {
            res.writeHead(200);
            res.end(JSON.stringify({ connected: false, channel: null }));
            return;
          }
          const channel = await getVoiceChannel();
          res.writeHead(200);
          res.end(JSON.stringify({ connected: true, channel }));
          return;
        }

        if (req.method === 'POST' && pathname === '/api/discord/volume') {
          let body = '';
          req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
          req.on('end', async () => {
            try {
              const { userId, volume } = JSON.parse(body);
              const { setUserVolume } = await import('./discord-rpc');
              const ok = await setUserVolume(userId, volume);
              res.writeHead(ok ? 200 : 500);
              res.end(JSON.stringify({ success: ok }));
            } catch (err) {
              res.writeHead(400);
              res.end(JSON.stringify({ error: (err as Error).message }));
            }
          });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/discord/mute') {
          let body = '';
          req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
          req.on('end', async () => {
            try {
              const { userId, mute } = JSON.parse(body);
              const { setUserMute } = await import('./discord-rpc');
              const ok = await setUserMute(userId, mute);
              res.writeHead(ok ? 200 : 500);
              res.end(JSON.stringify({ success: ok }));
            } catch (err) {
              res.writeHead(400);
              res.end(JSON.stringify({ error: (err as Error).message }));
            }
          });
          return;
        }

        // Standalone mixer page (for popup window)
        if (req.method === 'GET' && pathname === '/api/discord/mixer') {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end(`<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Voice Mixer</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}body{background:#111;color:#eee;font-family:-apple-system,'Segoe UI',sans-serif;padding:12px}
.header{font-size:14px;font-weight:700;padding:8px 0;display:flex;align-items:center;gap:8px;border-bottom:1px solid #333;margin-bottom:12px}
.header svg{width:18px;height:18px}
.user{display:flex;align-items:center;gap:10px;padding:10px;background:#1a1a2e;border-radius:8px;margin-bottom:8px}
.avatar{width:36px;height:36px;border-radius:50%;border:2px solid #5865F2;object-fit:cover;flex-shrink:0}
.avatar.muted{border-color:#ed4245;opacity:0.5}
.info{flex:1;min-width:0}.name{font-size:12px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.controls{display:flex;align-items:center;gap:6px;margin-top:4px}
input[type=range]{flex:1;height:4px;-webkit-appearance:none;background:#333;border-radius:2px}
input[type=range]::-webkit-slider-thumb{-webkit-appearance:none;width:14px;height:14px;background:#5865F2;border-radius:50%;cursor:pointer}
.vol{color:#999;font-size:10px;min-width:28px;text-align:right}
.mute{background:none;border:1px solid #444;color:#999;border-radius:3px;padding:2px 6px;font-size:9px;cursor:pointer}
.mute.active{background:#ed4245;border-color:#ed4245;color:#fff}
.status{color:#666;font-size:11px;text-align:center;margin-top:8px}
.btn{background:#5865F2;color:#fff;border:none;padding:10px 20px;border-radius:6px;font-size:13px;cursor:pointer;display:block;margin:20px auto}
</style></head><body>
<div class="header"><svg fill="#5865F2" viewBox="0 0 24 24"><path d="M19.27 5.33C17.94 4.71 16.5 4.26 15 4a.09.09 0 00-.07.03c-.18.33-.39.76-.53 1.09a16.09 16.09 0 00-4.8 0c-.14-.34-.35-.76-.54-1.09-.01-.02-.04-.03-.07-.03-1.5.26-2.93.71-4.27 1.33-.01 0-.02.01-.03.02-2.72 4.07-3.47 8.03-3.1 11.95 0 .02.01.04.03.05 1.8 1.32 3.53 2.12 5.24 2.65.03.01.06 0 .07-.02.4-.55.76-1.13 1.07-1.74.02-.04 0-.08-.04-.09-.57-.22-1.11-.48-1.64-.78-.04-.02-.04-.08-.01-.11.11-.08.22-.17.33-.25.02-.02.05-.02.07-.01 3.44 1.57 7.15 1.57 10.55 0 .02-.01.05-.01.07.01.11.09.22.17.33.26.04.03.03.09-.01.11-.52.31-1.07.56-1.64.78-.04.01-.05.06-.04.09.32.61.68 1.19 1.07 1.74.02.03.05.03.07.02 1.72-.53 3.45-1.33 5.24-2.65.02-.01.03-.03.03-.05.44-4.53-.73-8.46-3.1-11.95-.01-.01-.02-.02-.04-.02z"/></svg>Voice Mixer</div>
<div id="body"><button class="btn" onclick="connect()">Connect to Discord</button></div>
<div class="status" id="status"></div>
<script>
const BASE = location.origin;
async function connect(){
  document.getElementById('body').innerHTML='<div style="color:#999;text-align:center">Connecting...</div>';
  const r=await fetch(BASE+'/api/discord/connect');const d=await r.json();
  if(d.success){refresh();}else{document.getElementById('body').innerHTML='<button class="btn" onclick="connect()">Retry</button>';document.getElementById('status').textContent=d.message||'Failed';}
}
async function refresh(){
  const r=await fetch(BASE+'/api/discord/voice');const d=await r.json();
  if(!d.connected){document.getElementById('body').innerHTML='<button class="btn" onclick="connect()">Connect</button>';return;}
  if(!d.channel){document.getElementById('body').innerHTML='<div style="color:#999;text-align:center;padding:20px">Join a voice channel</div>';return;}
  const ch=d.channel;document.getElementById('status').textContent=ch.name+' — '+ch.users.length+' user'+(ch.users.length!==1?'s':'');
  document.getElementById('body').innerHTML=ch.users.map(u=>{
    const mc=u.mute||u.selfMute?' muted':'';const ma=u.mute?' active':'';
    return '<div class="user"><img class="avatar'+mc+'" src="'+u.avatarUrl+'" onerror="this.src=\\'https://cdn.discordapp.com/embed/avatars/0.png\\'"><div class="info"><div class="name">'+u.username+'</div><div class="controls"><input type="range" min="0" max="200" value="'+u.volume+'" oninput="sv(\\''+u.id+'\\',this.value)"><span class="vol" id="v_'+u.id+'">'+u.volume+'%</span><button class="mute'+ma+'" onclick="tm(\\''+u.id+'\\','+ !u.mute+')">'+(u.mute?'X':'M')+'</button></div></div></div>';
  }).join('');
}
async function sv(id,v){document.getElementById('v_'+id).textContent=v+'%';fetch(BASE+'/api/discord/volume',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({userId:id,volume:parseInt(v)})});}
async function tm(id,m){await fetch(BASE+'/api/discord/mute',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({userId:id,mute:m})});refresh();}
setInterval(()=>refresh(),3000);
</script></body></html>`);
          return;
        }

        // GET /api/thumbnail/:id — serve thumbnail image for a sound
        if (req.method === 'GET' && pathname.startsWith('/api/thumbnail/')) {
          const soundId = decodeURIComponent(pathname.replace('/api/thumbnail/', ''));
          const sound = getSound(soundId);
          if (!sound || !sound.thumbnailPath) {
            res.writeHead(404);
            res.end(JSON.stringify({ error: 'No thumbnail.' }));
            return;
          }
          // Try the stored path directly first, then resolve relative to thumbnails dir
          let thumbPath = sound.thumbnailPath;
          if (!fs.existsSync(thumbPath)) {
            // Try just the filename in the thumbnails directory
            thumbPath = path.join(THUMBNAILS_PATH, path.basename(sound.thumbnailPath));
          }
          if (!fs.existsSync(thumbPath)) {
            res.writeHead(404);
            res.end(JSON.stringify({ error: 'Thumbnail file missing.', dbPath: sound.thumbnailPath, tried: thumbPath }));
            return;
          }
          const ext = path.extname(thumbPath).toLowerCase();
          const mimeTypes: Record<string, string> = {
            '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
            '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
          };
          res.setHeader('Content-Type', mimeTypes[ext] || 'application/octet-stream');
          res.setHeader('Cache-Control', 'public, max-age=3600');
          res.writeHead(200);
          res.end(fs.readFileSync(thumbPath));
          return;
        }

        // GET / — serve web remote UI
        if (req.method === 'GET' && (pathname === '/' || pathname === '/remote')) {
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          const webUiPath = isDev
            ? path.join(__dirname, 'web-remote.html')
            : path.join(process.resourcesPath, 'web-remote.html');
          if (fs.existsSync(webUiPath)) {
            res.writeHead(200);
            res.end(fs.readFileSync(webUiPath, 'utf-8'));
          } else {
            res.writeHead(200);
            res.end('<html><body><h1>CarbonBoard Remote</h1><p>web-remote.html not found</p></body></html>');
          }
          return;
        }

        // 404
        res.writeHead(404);
        res.end(JSON.stringify({ error: 'Not found.' }));
      } catch (err: unknown) {
        res.writeHead(500);
        res.end(JSON.stringify({ error: (err as Error).message }));
      }
    });

    server.listen(API_PORT, '0.0.0.0', () => {
      const ip = getLanIp();
      console.log(`CarbonBoard Remote: http://${ip}:${API_PORT}`);
    });

    server.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        console.warn(`CarbonBoard API port ${API_PORT} in use, skipping.`);
      } else {
        console.error('CarbonBoard API error:', err);
      }
    });
  }

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });

  app.on('activate', () => {
    if (mainWindow === null) {
      createWindow();
    }
  });

  app.on('will-quit', () => {
    chain.stop();
    globalShortcut.unregisterAll();
    db?.close();
  });

  app.on('before-quit', () => {
    isQuitting = true;
  });
}
