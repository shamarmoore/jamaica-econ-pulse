// Phone and desktop link: keeps your saved houses and cars, the ads you've viewed, holdings, settings and keys the same on every linked device.
// Each device sends its whole stamped state to the desktop's hub, sealed with the link code, and merges everyone else's.
// The merge keeps the newest change per entry, so things saved on two devices while they were apart both survive.

export const LINK_VER = 1;
export const LAN_PORT = 47319;
// 'map' merges per property (one saved ad, one setting); 'list' merges an array per item id (one holding);
// 'value' treats the whole stored string as one entry.
export const SYNCED = {
  ep_saved_v1: 'map', ep_viewed_v1: 'map', ep_positions_v1: 'list', ep_fin_v1: 'map', ep_nht_v1: 'map', ep_listf_v1: 'map', ep_car_v1: 'map',
  ep_calc_v1: 'map', ep_size_v1: 'map', ep_profile_v1: 'value', ep_cloudai_v1: 'map', ep_ghtoken_v1: 'value', ep_fredkey_v1: 'value',
};
const LINK_KEY = 'ep_link_v1';

const asMap = (raw) => { try { const o = JSON.parse(raw); return o && typeof o === 'object' && !Array.isArray(o) ? o : {}; } catch (_) { return {}; } };
const asList = (raw) => { try { const a = JSON.parse(raw); return Array.isArray(a) ? Object.fromEntries(a.map((x) => [x?.id ?? JSON.stringify(x), x])) : {}; } catch (_) { return {}; } };
const entries = (kind, raw) => (kind === 'list' ? asList(raw) : asMap(raw));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Note what changed in storage since the last look. A key seen for the first time is stamped `base` instead of the
// time, so data a device already had before linking loses to any real change made afterwards. A key the device
// doesn't have yet gets no stamp, so linking a device that has nothing can't wipe another device's data.
export function stamp(state, raws, now, base) {
  const stamps = { ...state.stamps }; const shadow = { ...state.shadow };
  for (const [k, kind] of Object.entries(SYNCED)) {
    const raw = raws[k] ?? null; const seen = k in shadow;
    if (seen && shadow[k] === raw) continue;
    const t = seen ? now : base;
    if (kind === 'value') { if (seen || raw !== null) stamps[k] = { t, v: raw }; }
    else {
      const cur = entries(kind, raw); const old = seen ? entries(kind, shadow[k]) : {}; const m = { ...stamps[k] };
      for (const p of new Set([...Object.keys(old), ...Object.keys(cur)])) {
        if (!(p in cur)) m[p] = { t, d: 1 }; // shortcut: removal markers are never pruned; prune ones every device has seen if the state grows large
        else if (!(p in old) || !same(old[p], cur[p])) m[p] = { t, v: cur[p] };
      }
      stamps[k] = m;
    }
    shadow[k] = raw;
  }
  return { ...state, stamps, shadow };
}

// On equal stamps the larger encoding wins, so every device picks the same entry.
const newer = (x, y) => (!x ? y : !y ? x : x.t !== y.t ? (x.t > y.t ? x : y) : JSON.stringify(x) >= JSON.stringify(y) ? x : y);
export function join(a, b) {
  const out = {};
  for (const [k, kind] of Object.entries(SYNCED)) {
    if (!a[k] && !b[k]) continue;
    if (kind === 'value') { out[k] = newer(a[k], b[k]); continue; }
    const x = a[k] || {}; const y = b[k] || {}; const m = {};
    for (const p of new Set([...Object.keys(x), ...Object.keys(y)])) m[p] = newer(x[p], y[p]);
    out[k] = m;
  }
  return out;
}

// The storage strings a merged state stands for; null removes the key.
export function materialize(stamps) {
  const out = {};
  for (const [k, kind] of Object.entries(SYNCED)) {
    const s = stamps[k]; if (!s) continue;
    if (kind === 'value') { out[k] = s.v ?? null; continue; }
    const live = Object.entries(s).filter(([, e]) => !e.d);
    out[k] = !live.length ? null : JSON.stringify(kind === 'list' ? live.map(([, e]) => e.v) : Object.fromEntries(live.map(([p, e]) => [p, e.v])));
  }
  return out;
}

// ---------- sealing: the hub and anyone on the Wi-Fi see only ciphertext ----------
const enc = new TextEncoder(); const dec = new TextDecoder();
const b64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
export const normCode = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const fmtCode = (c) => { const n = normCode(c); return `${n.slice(0, 5)}-${n.slice(5)}`; };
export async function linkKey(code) {
  const raw = await crypto.subtle.importKey('raw', enc.encode(normCode(code)), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt: enc.encode('ja-econ-pulse-link'), iterations: 200000, hash: 'SHA-256' }, raw, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
export async function seal(key, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(obj))));
  const out = new Uint8Array(iv.length + ct.length); out.set(iv); out.set(ct, iv.length);
  return b64(out);
}
export async function unseal(key, blob) {
  const u = unb64(blob);
  return JSON.parse(dec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: u.subarray(0, 12) }, key, u.subarray(12))));
}
const ALPHA = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no I, L, O, 0 or 1 to misread
export function newCode() {
  let s = '';
  while (s.length < 10) for (const x of crypto.getRandomValues(new Uint8Array(16))) if (x < 248 && s.length < 10) s += ALPHA[x % 31];
  return fmtCode(s);
}
export const normHost = (h) => {
  const s = String(h || '').trim().replace(/\/+$/, ''); if (!s) return '';
  const u = /^https?:\/\//i.test(s) ? s : `http://${s}`;
  return /:\d+$/.test(u.replace(/^https?:\/\//i, '')) ? u : `${u}:${LAN_PORT}`;
};

// ---------- the sync loop each device runs ----------
const hash = (s) => { let h = 2166136261; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return (h >>> 0).toString(36); };
const newId = (kind) => `${kind}-${Array.from(crypto.getRandomValues(new Uint32Array(2)), (x) => x.toString(36)).join('')}`;
const phoneName = () => (/Android [\d.]+; ([^;)]+?)(?: Build|\))/.exec(globalThis.navigator?.userAgent || '')?.[1] || 'Phone').trim();

async function send(method, url, body) {
  const C = globalThis.Capacitor; const nh = C?.isNativePlatform?.() && C.Plugins?.CapacitorHttp;
  if (nh) {
    const r = await nh.request({ url, method, headers: body ? { 'Content-Type': 'application/json' } : {}, data: body, responseType: 'text', connectTimeout: 5000, readTimeout: 15000 });
    return { status: r.status, json: r.status === 200 ? (typeof r.data === 'string' ? JSON.parse(r.data) : r.data) : null };
  }
  const r = await fetch(url, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000) });
  return { status: r.status, json: r.status === 200 ? await r.json() : null };
}
const linkError = (msg, code) => Object.assign(new Error(msg), { code });

export function createLink({ storage, kind, name = kind === 'phone' ? phoneName() : kind, http = send, now = () => Date.now() }) {
  let cfg = (() => { try { return JSON.parse(storage.getItem(LINK_KEY)) || null; } catch (_) { return null; } })();
  let keyFor = ''; let keyP = null; let fails = 0; let waitUntil = 0; let busy = null;
  const status = { ok: null, error: null, peers: [] };
  const key = () => { if (keyFor !== cfg.code) { keyFor = cfg.code; keyP = linkKey(cfg.code); } return keyP; };
  const raws = () => Object.fromEntries(Object.keys(SYNCED).map((k) => [k, storage.getItem(k)]));
  const save = () => storage.setItem(LINK_KEY, JSON.stringify(cfg));
  const local = () => { cfg = stamp(cfg, raws(), now(), cfg.base); };

  // One round: note local changes, merge what the hub holds into storage, then publish if anything moved.
  async function sync() {
    local(); save();
    if (!cfg.on) return [];
    const k = await key();
    const r = await http('GET', `${cfg.host}/link?v=${cfg.hubV || 0}&id=${cfg.id}`);
    if (r.status !== 200 && r.status !== 304) throw linkError(`The PC answered HTTP ${r.status}.`, 'http');
    const changed = [];
    if (r.status === 200) {
      let theirs = {}; const peers = [];
      for (const [id, blob] of Object.entries(r.json.slots || {})) {
        if (id === cfg.id) continue;
        let p; try { p = await unseal(k, blob); } catch (_) { continue; } // sealed with an older code
        if (p.ver !== LINK_VER) continue;
        theirs = join(theirs, p.stamps); peers.push({ id, kind: p.kind, name: p.name, at: p.at });
      }
      local(); // storage may have changed while we waited on the network
      const merged = join(cfg.stamps, theirs); const out = materialize(merged);
      for (const [k2, raw] of Object.entries(out)) {
        if (raw === storage.getItem(k2)) continue;
        if (raw == null) storage.removeItem(k2); else storage.setItem(k2, raw);
        changed.push(k2);
      }
      cfg = { ...cfg, stamps: merged, shadow: { ...cfg.shadow, ...out }, hubV: r.json.v };
      if (!r.json.slots?.[cfg.id]) cfg.pushed = ''; // the hub lost our slot (new code, or its file is gone): publish again
      status.peers = peers;
    }
    const h = hash(JSON.stringify(cfg.stamps));
    if (h !== cfg.pushed) {
      const blob = await seal(k, { ver: LINK_VER, id: cfg.id, kind, name, at: now(), stamps: cfg.stamps });
      const w = await http('PUT', `${cfg.host}/link`, { id: cfg.id, blob });
      if (w.status === 403) throw linkError('The link code is wrong, or the PC has a new one.', 'code');
      if (w.status !== 200) throw linkError(`The PC answered HTTP ${w.status}.`, 'http');
      cfg.pushed = h;
    }
    save();
    return changed;
  }

  function tick(force = false) {
    if (!cfg) return Promise.resolve([]);
    if (busy) return busy.then(() => []); // the round already running reports its own changes
    if (cfg.on && !force && now() < waitUntil) { local(); save(); return Promise.resolve([]); }
    busy = sync().then(
      (changed) => { if (cfg.on) { status.ok = now(); status.error = null; fails = 0; waitUntil = 0; } return changed; },
      (e) => { status.error = e.code ? e : linkError('Can’t reach the PC.', 'net'); fails++; waitUntil = now() + Math.min(60000, 5000 * 2 ** fails); return []; },
    ).finally(() => { busy = null; });
    return busy;
  }

  // First link decides `base`: a new desktop's data loses to the first phone's; a later phone joins what is already
  // linked. Saved ads from every side are kept either way, because map entries only add up.
  async function pair(host, code, { on = true, base } = {}) {
    if (busy) await busy;
    const prev = cfg;
    const next = { stamps: {}, shadow: {}, id: newId(kind), ...prev, host: normHost(host), code: fmtCode(code), on, hubV: 0, pushed: '' };
    if (next.base == null) {
      if (base != null) next.base = base;
      else {
        const r = await http('GET', `${next.host}/link`).catch(() => ({ status: 0 }));
        if (r.status !== 200) throw linkError('Can’t reach the PC at that address.', 'net');
        const k = await linkKey(next.code); let otherPhone = false;
        for (const [id, blob] of Object.entries(r.json.slots || {})) {
          try { const p = await unseal(k, blob); if (p.kind === 'phone' && id !== next.id) otherPhone = true; } catch (_) { /* other code */ }
        }
        next.base = otherPhone ? 0 : 1;
      }
    }
    cfg = next; fails = 0; waitUntil = 0;
    const round = sync();
    busy = round.then(() => [], () => []).finally(() => { busy = null; }); // ticks wait for this round instead of racing it
    try { const changed = await round; status.ok = on ? now() : null; status.error = null; return changed; } catch (e) {
      cfg = prev; if (prev) save(); else storage.removeItem(LINK_KEY);
      throw e.code ? e : linkError('Can’t reach the PC at that address.', 'net');
    }
  }

  function setOn(on) { if (!cfg) return; cfg = { ...cfg, on, hubV: 0 }; save(); fails = 0; waitUntil = 0; if (!on) status.error = null; }

  function start(onApplied, onStatus = () => {}) {
    const run = async (force) => { const changed = await tick(force); onStatus(); if (changed.length) onApplied(changed); };
    setInterval(() => { if (!globalThis.document?.hidden) run(false); }, 5000);
    globalThis.document?.addEventListener('visibilitychange', () => run(true));
    run(true);
    return run;
  }

  return {
    get paired() { return !!cfg; }, get on() { return !!cfg?.on; }, get host() { return cfg?.host || ''; }, get code() { return cfg?.code || ''; },
    status, pair, setOn, tick, start,
  };
}
