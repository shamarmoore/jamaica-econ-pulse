import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { start } from '../../desktop/server.mjs';
import { createLink, newCode } from '../../www/js/link.js';

const freePort = () => new Promise((ok) => { const s = http.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });
const get = (port, path, host) => new Promise((ok, bad) => http.get({ host: '127.0.0.1', port, path, headers: { host } }, (r) => {
  let body = ''; r.on('data', (c) => (body += c)); r.on('end', () => ok({ status: r.statusCode, body }));
}).on('error', bad));
const mem = (init = {}) => { const m = new Map(Object.entries(init)); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; };
const ad = (id) => ({ kind: 'home', at: 1, item: { id } });
async function desktop(t, dir = mkdtempSync(join(os.tmpdir(), 'jep-desk-')), lanPort) {
  lanPort ??= await freePort();
  const app = await start({ dataDir: dir, uiPort: 0, lanPort, lanHost: '127.0.0.1', log: () => {} });
  t.after(() => app.stop());
  const ui = `http://127.0.0.1:${app.port}`;
  const ctl = (body) => fetch(`${ui}/desktop/link`, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'x-session': app.token }, body: body && JSON.stringify(body) }).then((r) => r.json());
  return { app, ui, ctl, dir, lanPort, lan: `http://127.0.0.1:${lanPort}` };
}

test('the desktop app serves itself to this PC only and fetches for the page like the phone does', async (t) => {
  const { app, ui, dir } = await desktop(t); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const page = await get(app.port, '/', `127.0.0.1:${app.port}`);
  assert.equal(page.status, 200);
  assert.match(page.body, /window\.DESKTOP = [^\n]+\n\s*<script src="\/desktop\/shim\.js"><\/script>\n\s*<script type="module"/, 'the shim loads before the app');
  assert.equal((await get(app.port, '/', `evil.example:${app.port}`)).status, 421, 'a website pointed at 127.0.0.1 gets nothing');
  assert.equal((await get(app.port, '/..%2fdesktop%2fserver.mjs', `127.0.0.1:${app.port}`)).status, 404, 'files outside www stay private');
  assert.match((await get(app.port, '/vendor/xlsx.mjs', `127.0.0.1:${app.port}`)).body.slice(0, 200), /\S/, 'vendor modules are served');

  const origin = http.createServer((q, r) => (q.url === '/bin' ? r.end(Buffer.from([0, 1, 2, 255])) : r.end(`hello ${q.headers['user-agent']}`))).listen(0, '127.0.0.1');
  t.after(() => origin.close()); await once(origin, 'listening');
  const o = `http://127.0.0.1:${origin.address().port}`;
  const native = (body, session = app.token) => fetch(`${ui}/native/http`, { method: 'POST', headers: { 'content-type': 'application/json', ...(session && { 'x-session': session }) }, body: JSON.stringify(body) });
  assert.equal((await native({ url: o }, null)).status, 403, 'no session, no fetching');
  const got = await (await native({ url: o, headers: { 'User-Agent': 'phone-ua' } })).json();
  assert.deepEqual([got.status, got.data], [200, 'hello phone-ua'], 'fetches with the app’s own headers');
  assert.equal((await (await native({ url: `${o}/bin`, responseType: 'arraybuffer' })).json()).data, 'AAEC/w==', 'binary comes back as base64, as from CapacitorHttp');
});

test('the phone side listens only while the switch is on, and never shows app pages or the code', async (t) => {
  const { ctl, lan, dir } = await desktop(t); t.after(() => rmSync(dir, { recursive: true, force: true }));
  await assert.rejects(fetch(`${lan}/link`), 'nothing listens for the phone while the switch is off');
  assert.equal((await ctl({ on: true })).on, true);
  assert.equal((await fetch(`${lan}/link`)).status, 200, 'the phone side answers once switched on');
  assert.equal((await fetch(`${lan}/`)).status, 404, 'no app pages on the Wi-Fi side');
  assert.equal((await fetch(`${lan}/desktop/link`)).status, 404, 'and no way to read the code');
  assert.equal((await ctl({ on: false })).on, false);
  await assert.rejects(fetch(`${lan}/link`), 'switching off closes it again');
});

test('a phone and the desktop page sync saved ads through the server, and a new code unlinks the phone', async (t) => {
  const { ui, ctl, lan, dir } = await desktop(t); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { code } = await ctl({ on: true });
  const pcStore = mem(); const phoneStore = mem({ ep_saved_v1: JSON.stringify({ h1: ad('h1') }) });
  const pc = createLink({ storage: pcStore, kind: 'desktop', name: 'DESK' }); await pc.pair(ui, code, { base: 0 });
  const phone = createLink({ storage: phoneStore, kind: 'phone', name: 'Pixel 8' }); await phone.pair(lan.replace('http://', ''), code);
  await pc.tick(true);
  assert.deepEqual(Object.keys(JSON.parse(pcStore.getItem('ep_saved_v1'))), ['h1'], 'the phone’s saved ad reaches the desktop');
  pcStore.setItem('ep_saved_v1', JSON.stringify({ h1: ad('h1'), h2: ad('h2') }));
  await pc.tick(true); await phone.tick(true);
  assert.deepEqual(Object.keys(JSON.parse(phoneStore.getItem('ep_saved_v1'))).sort(), ['h1', 'h2'], 'and the desktop’s reaches the phone');
  const st = await ctl();
  assert.deepEqual(st.devices.map((d) => d.name), ['Pixel 8'], 'the desktop lists the linked phone');
  assert.ok(st.devices[0].seen > 0, 'with when it last checked in');

  await ctl({ newCode: true }); await phone.tick(true);
  assert.equal(phone.status.error?.code, 'code', 'a new code unlinks the phone');
  await assert.rejects(createLink({ storage: mem(), kind: 'phone' }).pair(lan, newCode()), (e) => e.code === 'code', 'a wrong code is refused');
});

test('a save that fails once does not jam the switch', async (t) => {
  const { app, ui, ctl, dir } = await desktop(t); t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'link.json.tmp'));
  const r = await fetch(`${ui}/desktop/link`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-session': app.token }, body: JSON.stringify({ on: true }) });
  assert.equal(r.status, 500, 'a save that can’t replace link.json is reported');
  rmSync(join(dir, 'link.json.tmp'), { recursive: true });
  assert.equal((await ctl({ on: false })).on, false, 'and the switch works again once saving does');
});

test('the switch and the code survive closing and reopening the desktop app', async (t) => {
  const first = await desktop(t); t.after(() => rmSync(first.dir, { recursive: true, force: true }));
  const { code } = await first.ctl({ on: true }); await first.app.stop();
  const again = await desktop(t, first.dir, first.lanPort);
  const st = await again.ctl();
  assert.deepEqual([st.on, st.code], [true, code], 'still on, same code');
  assert.equal((await fetch(`${again.lan}/link`)).status, 200, 'and the phone can reach it straight away');
});
