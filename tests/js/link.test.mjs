import test from 'node:test';
import assert from 'node:assert/strict';
import { stamp, join, materialize, seal, unseal, linkKey, newCode, normHost, createLink } from '../../www/js/link.js';

const ad = (id, price) => ({ kind: 'home', at: 1, item: { id, price } });
const device = (storage, base) => ({ storage, state: stamp({ stamps: {}, shadow: {} }, storage, 0, base) });
// one offline merge between devices, the way the hub round trip combines them
function meet(...devs) {
  const all = devs.reduce((acc, d) => join(acc, d.state.stamps), {});
  for (const d of devs) { const out = materialize(all); Object.assign(d.storage, out); d.state = stamp({ ...d.state, stamps: all, shadow: { ...d.state.shadow, ...out } }, d.storage, 0, 0); }
}
const savedIds = (d) => Object.keys(JSON.parse(d.storage.ep_saved_v1 || '{}')).sort();

test('ads saved on each device while apart end up on both, and an unsave on one removes it everywhere', () => {
  const phone = device({ ep_saved_v1: JSON.stringify({ h0: ad('h0', 1) }) }, 1);
  const pc = device({ ep_saved_v1: JSON.stringify({ h0: ad('h0', 1) }) }, 0);
  meet(phone, pc);
  phone.storage.ep_saved_v1 = JSON.stringify({ h0: ad('h0', 1), h1: ad('h1', 2) });
  phone.state = stamp(phone.state, phone.storage, 100, 1);
  pc.storage.ep_saved_v1 = JSON.stringify({ h2: ad('h2', 3) }); // saved h2, unsaved h0
  pc.state = stamp(pc.state, pc.storage, 120, 0);
  meet(phone, pc);
  assert.deepEqual(savedIds(phone), ['h1', 'h2'], 'phone keeps its save, gets the PC save, loses h0');
  assert.deepEqual(savedIds(pc), ['h1', 'h2'], 'PC ends up with the same ads');
});

test('holdings merge per position, so one removed on the PC before linking leaves the phone’s others alone', () => {
  const tjh = { id: 'TJH-seed-2026-11', sym: 'TJH', shares: 2475 }; const ncb = { id: 'NCBFG-m1', sym: 'NCBFG', shares: 100 };
  const phone = device({ ep_positions_v1: JSON.stringify([tjh, ncb]) }, 1);
  const pc = device({ ep_positions_v1: JSON.stringify([tjh]) }, 0);
  pc.storage.ep_positions_v1 = '[]'; pc.state = stamp(pc.state, pc.storage, 50, 0);
  meet(phone, pc);
  assert.deepEqual(JSON.parse(phone.storage.ep_positions_v1), [ncb], 'the PC’s removal spreads and the phone keeps its other holding');
  const more = { ...ncb, shares: 300 };
  pc.storage.ep_positions_v1 = JSON.stringify([more]); pc.state = stamp(pc.state, pc.storage, 500, 0);
  phone.storage.ep_positions_v1 = JSON.stringify([ncb, tjh]); phone.state = stamp(phone.state, phone.storage, 510, 1);
  meet(phone, pc);
  for (const d of [phone, pc]) assert.deepEqual(JSON.parse(d.storage.ep_positions_v1).sort((a, b) => a.id.localeCompare(b.id)), [more, tjh], 'an edit on the PC and an add on the phone made apart both survive');
});

test('settings merge per field: income changed on the phone and work changed on the PC both survive', () => {
  const base = JSON.stringify({ income: 100, work: 'Half Way Tree', target: 20 });
  const phone = device({ ep_fin_v1: base }, 1); const pc = device({ ep_fin_v1: base }, 0);
  meet(phone, pc);
  phone.storage.ep_fin_v1 = JSON.stringify({ income: 150, work: 'Half Way Tree', target: 20 }); phone.state = stamp(phone.state, phone.storage, 200, 1);
  pc.storage.ep_fin_v1 = JSON.stringify({ income: 100, work: 'New Kingston', target: 20 }); pc.state = stamp(pc.state, pc.storage, 210, 0);
  meet(phone, pc);
  for (const d of [phone, pc]) assert.deepEqual(JSON.parse(d.storage.ep_fin_v1), { income: 150, work: 'New Kingston', target: 20 });
});

test('merging is order-free and repeat-safe, so every device settles on the same data', () => {
  const a = stamp({ stamps: {}, shadow: {} }, { ep_saved_v1: JSON.stringify({ x: ad('x', 1) }), ep_profile_v1: 'growth', ep_ghtoken_v1: 'tok' }, 0, 1).stamps;
  const b = stamp({ stamps: {}, shadow: {} }, { ep_saved_v1: JSON.stringify({ y: ad('y', 2) }), ep_profile_v1: 'safe' }, 0, 0).stamps;
  assert.deepEqual(join(a, b), join(b, a), 'order does not matter');
  assert.deepEqual(join(join(a, b), b), join(a, b), 'merging the same state twice changes nothing');
  assert.equal(materialize(join(a, b)).ep_profile_v1, 'growth', 'the phone’s pre-link value wins over the desktop’s');
});

test('a sealed state opens only with the same code', async () => {
  const code = newCode();
  assert.match(code, /^[A-HJKMNP-Z2-9]{5}-[A-HJKMNP-Z2-9]{5}$/, 'ten characters without look-alikes');
  const blob = await seal(await linkKey(code), { hello: 1 });
  assert.deepEqual(await unseal(await linkKey(code.toLowerCase().replace('-', ' ')), blob), { hello: 1 }, 'case and spacing don’t matter');
  await assert.rejects(unseal(await linkKey(newCode()), blob), 'another code can’t open it');
  assert.equal(normHost('192.168.1.20'), 'http://192.168.1.20:47319');
  assert.equal(normHost('http://192.168.1.20:5000/'), 'http://192.168.1.20:5000');
});

const mem = (init = {}) => { const m = new Map(Object.entries(init)); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m }; };
function fakeHub(code, { beforeGet } = {}) {
  const hub = { v: 1, slots: {} }; const keyP = linkKey(code);
  const http = async (method, url, body) => {
    if (method === 'GET') {
      await beforeGet?.();
      return new URL(url, 'http://pc').searchParams.get('v') === String(hub.v) ? { status: 304 } : { status: 200, json: { v: hub.v, slots: { ...hub.slots } } };
    }
    try { await unseal(await keyP, body.blob); } catch (_) { return { status: 403 }; }
    hub.slots[body.id] = body.blob; hub.v++;
    return { status: 200, json: { v: hub.v } };
  };
  return { hub, http };
}

test('linked devices sync through the hub, and a change made while a round waits is not lost', async () => {
  const code = newCode(); let clock = 1000; const now = () => clock;
  let during = null;
  const { http } = fakeHub(code, { beforeGet: () => { const f = during; during = null; f?.(); } });
  const pcStore = mem({ ep_positions_v1: '[{"id":"TJH-seed"}]' }); const phoneStore = mem({ ep_positions_v1: '[{"id":"p1"},{"id":"p2"}]', ep_ghtoken_v1: 'github_pat_x' });
  const pc = createLink({ storage: pcStore, kind: 'desktop', name: 'DESK', http, now });
  await pc.pair('', code, { base: 0 });
  const phone = createLink({ storage: phoneStore, kind: 'phone', name: 'Pixel', http, now });
  await phone.pair('192.168.1.20', code);
  clock += 10; const applied = await pc.tick(true);
  assert.deepEqual(applied.sort(), ['ep_ghtoken_v1', 'ep_positions_v1'], 'the desktop is told which keys changed');
  assert.deepEqual(JSON.parse(pcStore.getItem('ep_positions_v1')).map((p) => p.id), ['TJH-seed', 'p1', 'p2'], 'holdings from both sides are kept');
  assert.equal(pcStore.getItem('ep_ghtoken_v1'), 'github_pat_x', 'keys come across');

  clock += 10; pcStore.setItem('ep_saved_v1', JSON.stringify({ h2: ad('h2', 3) })); await pc.tick(true);
  clock += 10; during = () => phoneStore.setItem('ep_saved_v1', JSON.stringify({ h1: ad('h1', 2) }));
  await phone.tick(true);
  assert.deepEqual(Object.keys(JSON.parse(phoneStore.getItem('ep_saved_v1'))).sort(), ['h1', 'h2'], 'a save made while the phone waited on the PC survives, and the PC save arrives');
  await pc.tick(true);
  assert.deepEqual(Object.keys(JSON.parse(pcStore.getItem('ep_saved_v1'))).sort(), ['h1', 'h2'], 'and the PC gets the phone save');
  assert.equal(phone.status.peers[0]?.name, 'DESK', 'the phone knows what it is linked to');

  const stranger = createLink({ storage: mem(), kind: 'phone', http, now });
  await assert.rejects(stranger.pair('192.168.1.20', newCode()), (e) => e.code === 'code', 'a wrong code is refused');
  assert.equal(stranger.paired, false, 'a failed link leaves nothing behind');
});

test('a sync that fires while you re-link with a mistyped code leaves the old link as it was', async () => {
  const code = newCode(); let during = null;
  const { http } = fakeHub(code, { beforeGet: () => { const f = during; during = null; f?.(); } });
  const phone = createLink({ storage: mem(), kind: 'phone', http });
  await phone.pair('192.168.1.20', code);
  let ticked; during = () => { ticked = phone.tick(true); };
  await assert.rejects(phone.pair('192.168.1.20', newCode()), (e) => e.code === 'code', 'the mistyped code is refused');
  await ticked;
  assert.deepEqual([phone.code, phone.status.error], [code, null], 'the old code stays, and no error is left showing');
});

test('a device that links with nothing saved can’t wipe what a phone linking after it has', async () => {
  const code = newCode(); let clock = 1000; const now = () => clock; const { http } = fakeHub(code);
  await createLink({ storage: mem(), kind: 'desktop', http, now }).pair('', code, { base: 0 });
  await createLink({ storage: mem(), kind: 'phone', name: 'TEST app', http, now }).pair('pc', code);
  const main = mem({ ep_ghtoken_v1: 'github_pat_x', ep_profile_v1: 'growth' });
  const m = createLink({ storage: main, kind: 'phone', name: 'Pixel', http, now }); await m.pair('pc', code);
  clock += 10; await m.tick(true);
  assert.deepEqual([main.getItem('ep_ghtoken_v1'), main.getItem('ep_profile_v1')], ['github_pat_x', 'growth'], 'the token and the setting stay');
});

test('a phone that links after another phone joins what is already linked instead of overwriting it', async () => {
  const code = newCode(); let clock = 1000; const now = () => clock; const { http } = fakeHub(code);
  const pc = createLink({ storage: mem(), kind: 'desktop', http, now }); await pc.pair('', code, { base: 0 });
  const first = mem({ ep_profile_v1: 'growth', ep_saved_v1: JSON.stringify({ a: ad('a', 1) }) });
  await createLink({ storage: first, kind: 'phone', name: 'Pixel', http, now }).pair('pc', code);
  const second = mem({ ep_profile_v1: 'safe', ep_saved_v1: JSON.stringify({ b: ad('b', 2) }) });
  const s = createLink({ storage: second, kind: 'phone', name: 'TEST app', http, now }); await s.pair('pc', code);
  clock += 10; await s.tick(true);
  assert.equal(second.getItem('ep_profile_v1'), 'growth', 'the second phone takes the linked setting');
  assert.deepEqual(Object.keys(JSON.parse(second.getItem('ep_saved_v1'))).sort(), ['a', 'b'], 'and keeps its own saved ad');
});
