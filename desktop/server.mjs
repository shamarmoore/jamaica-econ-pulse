// JA Econ Pulse for Windows. Serves the phone app's www/ to an Edge app window, fetches pages for it the way the
// phone's native HTTP does (no browser CORS limits), and hosts the link phones sync with while you allow it.
// Built-in Node modules only (Node 24.5+ for the Gleaner certificate fix).
import http from 'node:http';
import tls from 'node:tls';
import os from 'node:os';
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync, cpSync, rmSync } from 'node:fs';
import { join, extname, dirname, normalize, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { linkKey, unseal, newCode, LINK_VER, LAN_PORT } from '../www/js/link.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WWW = join(ROOT, 'www');
const CERT = 'android/app/src/main/res/raw/rapidssl_g5_ca.pem';
const ICON = 'android/app/src/main/res/mipmap-xxxhdpi/ic_launcher.png';
export const UI_PORT = 47318;
const DATA_DIR = process.env.JEP_DATA_DIR || join(process.env.LOCALAPPDATA || os.homedir(), 'JA Econ Pulse');
const MAX_DEVICES = 8;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };

const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
const end = (res, code) => { res.writeHead(code); res.end(); };
const sendFile = (res, f) => { let b; try { b = readFileSync(f); } catch (_) { return end(res, 404); } res.writeHead(200, { 'content-type': TYPES[extname(f)] || 'application/octet-stream', 'cache-control': 'no-cache' }); res.end(b); };
const readJson = (req, max) => new Promise((resolve) => {
  const chunks = []; let n = 0;
  req.on('data', (c) => { n += c.length; if (n > max) { resolve(null); req.destroy(); } else chunks.push(c); });
  req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (_) { resolve(null); } });
  req.on('error', () => resolve(null));
});
// Wi-Fi and Ethernet only: virtual adapters (WSL, Hyper-V, VPNs in VirtualBox/VMware) can't be reached from a phone.
const lanAddresses = () => Object.entries(os.networkInterfaces())
  .flatMap(([name, list]) => (list || []).filter((a) => a.family === 'IPv4' && !a.internal && !/vEthernet|VirtualBox|VMware|Loopback|Bluetooth|WSL|Hyper-V/i.test(name)).map((a) => ({ name, address: a.address })))
  .sort((a, b) => /wi-?fi|wlan|wireless/i.test(b.name) - /wi-?fi|wlan|wireless/i.test(a.name));

export async function start({ dataDir = DATA_DIR, uiPort = UI_PORT, lanPort = LAN_PORT, lanHost = process.env.JEP_LAN_HOST || '0.0.0.0', open = false, quitWhenClosed = false, log = console.log } = {}) {
  // Gleaner Classifieds leaves an intermediate out of its chain; the phone app ships it, and so does this.
  if (tls.setDefaultCACertificates) tls.setDefaultCACertificates([...tls.getCACertificates('default'), readFileSync(join(ROOT, CERT), 'utf8')]);
  mkdirSync(dataDir, { recursive: true });
  const file = join(dataDir, 'link.json');
  let store = {}; try { store = JSON.parse(readFileSync(file, 'utf8')); } catch (_) { /* first run */ }
  store = { on: false, code: newCode(), v: 1, slots: {}, ...store };
  const persist = () => { writeFileSync(`${file}.tmp`, JSON.stringify(store)); renameSync(`${file}.tmp`, file); };
  persist();
  let key = linkKey(store.code); let lan = null; let lanError = null;
  const seen = {}; // device id -> last contact; not saved
  const token = randomBytes(18).toString('base64url');

  async function hub(req, res, url) {
    const asker = url.searchParams.get('id'); if (asker && store.slots[asker]) seen[asker] = Date.now();
    if (req.method === 'GET') {
      if (url.searchParams.get('v') === String(store.v)) return end(res, 304);
      return json(res, 200, { v: store.v, slots: Object.fromEntries(Object.entries(store.slots).map(([id, s]) => [id, s.blob])) });
    }
    if (req.method !== 'PUT') return end(res, 405);
    const b = await readJson(req, 4e6);
    if (typeof b?.id !== 'string' || !/^[a-z]+-[a-z0-9]{2,30}$/.test(b.id) || typeof b.blob !== 'string') return json(res, 400, { error: 'bad request' });
    const code = store.code; let p;
    try { p = await unseal(await key, b.blob); } catch (_) { return json(res, 403, { error: 'wrong link code' }); }
    if (code !== store.code) return json(res, 403, { error: 'wrong link code' }); // the code changed while this was being checked
    if (p.id !== b.id || p.ver !== LINK_VER) return json(res, 400, { error: 'bad request' });
    if (!store.slots[b.id] && Object.keys(store.slots).length >= MAX_DEVICES) return json(res, 409, { error: 'too many linked devices' });
    // one desktop per hub: a desktop page that lost its storage comes back with a new id after merging the old slot
    if (p.kind === 'desktop') for (const id of Object.keys(store.slots)) if (id !== b.id && store.slots[id].kind === 'desktop') delete store.slots[id];
    store.slots[b.id] = { blob: b.blob, kind: p.kind, name: String(p.name || p.kind).slice(0, 60) };
    seen[b.id] = Date.now(); store.v++; persist();
    return json(res, 200, { v: store.v });
  }

  async function setLan(on) {
    if (on && !lan) {
      const s = http.createServer((req, res) => { const url = new URL(req.url, 'http://lan'); if (url.pathname === '/link') hub(req, res, url).catch(() => end(res, 500)); else end(res, 404); });
      await new Promise((ok, bad) => { s.once('error', bad); s.listen(lanPort, lanHost, ok); });
      lan = s;
    }
    if (!on && lan) { const s = lan; lan = null; s.closeAllConnections(); await new Promise((ok) => s.close(ok)); }
  }
  let queue = Promise.resolve(); // one switch change at a time, so a quick on-off can't leave the Wi-Fi side open
  const control = (b) => { const run = queue.then(() => apply(b)); queue = run.catch(() => {}); return run; };
  async function apply(b) {
    if (b?.newCode) { store = { ...store, code: newCode(), slots: {}, v: store.v + 1 }; key = linkKey(store.code); persist(); }
    if (typeof b?.on === 'boolean') {
      try { await setLan(b.on); lanError = null; store.on = b.on; } catch (e) {
        lanError = e.code === 'EADDRINUSE' ? `Port ${lanPort} is already used by another program.` : String(e.message || e); store.on = false;
      }
      persist();
    }
  }
  const status = () => ({
    on: !!lan, code: store.code, port: lan ? lan.address().port : lanPort, error: lanError, addresses: lanAddresses(),
    devices: Object.entries(store.slots).filter(([, s]) => s.kind !== 'desktop').map(([id, s]) => ({ id, kind: s.kind, name: s.name, seen: seen[id] || null })),
  });

  async function proxy(req, res) {
    const o = await readJson(req, 4e6);
    if (!/^https?:\/\//i.test(o?.url || '')) return json(res, 400, { error: 'only http and https addresses' });
    try {
      const body = o.data == null ? undefined : typeof o.data === 'string' ? o.data : JSON.stringify(o.data);
      const r = await fetch(o.url, { method: o.method || 'GET', headers: o.headers || {}, body, signal: AbortSignal.timeout(Math.max(5000, (o.connectTimeout || 0) + (o.readTimeout || 30000))) });
      const buf = Buffer.from(await r.arrayBuffer());
      json(res, 200, { status: r.status, url: r.url, data: o.responseType === 'arraybuffer' ? buf.toString('base64') : buf.toString('utf8') });
    } catch (e) { json(res, 502, { error: String(e.cause?.code || e.message || e) }); }
  }

  let pages = 0; let quitTimer = null;
  const quitSoon = (ms) => {
    clearTimeout(quitTimer);
    if (quitWhenClosed) quitTimer = setTimeout(() => { if (!pages) { log('No JA Econ Pulse window is open, so the app is closing.'); stop().then(() => process.exit(0)); } }, ms);
  };
  function alive(req, res) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' }); res.write(': open\n\n');
    pages++; clearTimeout(quitTimer);
    res.on('close', () => { pages--; if (!pages) quitSoon(15000); }); // 15 s covers a page reload
  }

  const hosts = new Set();
  const ui = http.createServer(async (req, res) => {
    try {
      if (!hosts.has(req.headers.host)) return end(res, 421); // only pages loaded from this PC, not a website pointed at 127.0.0.1
      const url = new URL(req.url, 'http://app');
      const authed = req.headers['x-session'] === token || url.searchParams.get('s') === token;
      if (url.pathname === '/link') return await hub(req, res, url);
      if (url.pathname === '/native/http') return authed && req.method === 'POST' ? await proxy(req, res) : end(res, 403);
      if (url.pathname === '/desktop/link') { if (!authed) return end(res, 403); if (req.method === 'POST') await control(await readJson(req, 1e4)); return json(res, 200, status()); }
      if (url.pathname === '/desktop/alive') return authed ? alive(req, res) : end(res, 403);
      if (url.pathname === '/desktop/shim.js') return sendFile(res, join(ROOT, 'desktop', 'shim.js'));
      if (url.pathname === '/desktop/icon.png') return sendFile(res, join(ROOT, ICON));
      const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '');
      const f = normalize(join(WWW, rel));
      if (!f.startsWith(WWW + sep)) return end(res, 404);
      if (rel !== 'index.html') return sendFile(res, f);
      const page = readFileSync(f, 'utf8')
        .replace('</head>', '  <link rel="icon" href="/desktop/icon.png">\n</head>')
        .replace('<script type="module"', `<script>window.DESKTOP = ${JSON.stringify({ token, name: os.hostname() })};</script>\n  <script src="/desktop/shim.js"></script>\n  <script type="module"`);
      res.writeHead(200, { 'content-type': TYPES['.html'], 'cache-control': 'no-store' }); res.end(page);
    } catch (e) { if (!res.headersSent) json(res, 500, { error: String(e.message || e) }); else res.end(); }
  });
  async function stop() { clearTimeout(quitTimer); await setLan(false); ui.closeAllConnections(); await new Promise((ok) => ui.close(ok)); }

  await new Promise((ok, bad) => { ui.once('error', bad); ui.listen(uiPort, '127.0.0.1', ok); });
  const port = ui.address().port; hosts.add(`127.0.0.1:${port}`); hosts.add(`localhost:${port}`);
  if (store.on) await control({ on: true });
  const url = `http://127.0.0.1:${port}/`;
  if (open) openWindow(url);
  quitSoon(90000); // nobody opened a window, so don't linger hidden
  return { url, port, token, status, stop };
}

export function openWindow(url) {
  const edge = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean)
    .map((d) => join(d, 'Microsoft', 'Edge', 'Application', 'msedge.exe')).find(existsSync);
  // Your own Edge profile on purpose: Edge copies your synced browsing data into a fresh --user-data-dir.
  if (edge) spawn(edge, [`--app=${url}`, '--profile-directory=Default', '--window-size=520,960'], { detached: true, stdio: 'ignore' }).unref();
  else if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

// A .ico that wraps the PNG as it is (Windows reads PNG inside ICO since Vista).
function pngToIco(png) {
  const w = png.readUInt32BE(16); const h = png.readUInt32BE(20); const head = Buffer.alloc(22);
  head.writeUInt16LE(1, 2); head.writeUInt16LE(1, 4); head[6] = w >= 256 ? 0 : w; head[7] = h >= 256 ? 0 : h;
  head.writeUInt16LE(1, 10); head.writeUInt16LE(32, 12); head.writeUInt32LE(png.length, 14); head.writeUInt32LE(22, 18);
  return Buffer.concat([head, png]);
}

// Copies the app out of the repo, so switching branches never changes the installed app, and adds the shortcuts.
function install() {
  const dest = join(DATA_DIR, 'app');
  rmSync(dest, { recursive: true, force: true });
  for (const p of ['www', 'desktop', CERT, ICON]) cpSync(join(ROOT, p), join(dest, p), { recursive: true });
  const ico = join(DATA_DIR, 'app.ico'); writeFileSync(ico, pngToIco(readFileSync(join(ROOT, ICON))));
  const q = (s) => s.replace(/'/g, "''");
  const ps = `$w = New-Object -ComObject WScript.Shell; foreach ($d in [Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Programs')) {
    $l = $w.CreateShortcut((Join-Path $d 'JA Econ Pulse.lnk')); $l.TargetPath = '${q(process.execPath)}'; $l.Arguments = '"${q(join(dest, 'desktop', 'server.mjs'))}" --hide';
    $l.WorkingDirectory = '${q(dest)}'; $l.IconLocation = '${q(ico)}'; $l.WindowStyle = 7; $l.Description = 'JA Econ Pulse'; $l.Save() }`;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'inherit' });
  console.log(`Installed to ${dest}\nOpen "JA Econ Pulse" from the desktop or the Start menu.`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2);
  if (args.includes('--install')) install();
  // shortcuts start Node minimised; this relaunch drops the console window
  else if (args.includes('--hide')) spawn(process.execPath, [fileURLToPath(import.meta.url)], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  else {
    start({ open: !args.includes('--no-window'), quitWhenClosed: true }).then(
      ({ url }) => console.log(`JA Econ Pulse is running at ${url}\nClose the app window to stop it.`),
      (e) => { if (e.code !== 'EADDRINUSE') { console.error(e); process.exit(1); } openWindow(`http://127.0.0.1:${UI_PORT}/`); console.log('JA Econ Pulse is already running, so another window was opened.'); },
    );
  }
}
