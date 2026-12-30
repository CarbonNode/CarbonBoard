// npm run build:electron && node --test scripts/translate-hold.test.cjs (Node 22+)
// Run the compiled route and settings functions without starting Electron or opening a real microphone.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const source = require('node:fs').readFileSync(require.resolve('../electron/main.js'), 'utf8');
function section(from, to) {
  const start = source.indexOf(from), end = source.indexOf(to, start);
  assert.ok(start >= 0 && end > start, from);
  return source.slice(start, end);
}

test('only local Translate can hold and release the mic, with a fresh renderer acknowledgement', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)');
  const ipcMain = new EventEmitter();
  const webContents = { send() {} };
  const open = () => Function('db', 'electron_1', 'mainWindow', 'readJsonBody', `
    ${section('function getSettings()', 'function reconcileLoginItem')}
    return { getSettings, updateSettings, async post(req, res) {
      const pathname = '/api/audio/translate';
      ${section("if (req.method === 'POST' && pathname === '/api/audio/translate')", '// GET /api/audio/mic')}
    } };
  `)(db, { ipcMain }, { webContents }, req => req.body);
  let board = open();
  const post = async (hold, address = '127.0.0.1', origin) => {
    let status, body;
    await board.post({ method: 'POST', headers: { origin, 'content-type': 'application/json' },
      socket: { remoteAddress: address }, body: { hold } },
      { writeHead: code => status = code, end: raw => body = JSON.parse(raw) });
    return [status, body];
  };
  assert.equal((await post('false'))[0], 400);
  for (const initial of [true, false]) {
    board.updateSettings({ micPassthroughEnabled: initial });
    const waiting = post(true);
    await new Promise(resolve => setImmediate(resolve));
    const report = (sender, passthrough) => ipcMain.emit('mic:telemetry', { sender }, { translateHeld: true, passthrough });
    report({}, false);
    report(webContents, true);
    assert.equal(ipcMain.listenerCount('mic:telemetry'), 1);
    report(webContents, false);
    const [code, answer] = await waiting;
    assert.deepEqual([code, answer.micMuted, answer.translateHold], [200, true, true]);
    assert.equal(ipcMain.listenerCount('mic:telemetry'), 0);
    board = open();
    assert.equal(board.getSettings().micPassthroughEnabled, false);
    assert.equal((await post(false, '192.0.2.1'))[0], 403);
    assert.equal((await post(false, '127.0.0.1', 'https://example.org'))[0], 403);
    board.updateSettings({ translateHold: false, micPassthroughEnabled: true, micVolume: 1.5 });
    assert.equal(board.getSettings().micPassthroughEnabled, false);
    assert.equal(board.getSettings().micVolume, 1.5);
    assert.equal((await post(false))[1].micMuted, !initial);
  }
  db.close();
});
