import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseJcf, areaCrime, crimeVerdict, crimeHeadlines } from '../../www/js/crime.js';

const crime = parseJcf(readFileSync(new URL('../fixtures/jcf_stats.html', import.meta.url), 'utf8'));
const KSA = ['Kingston Central', 'Kingston Eastern', 'Kingston Western', 'St. Andrew Central', 'St. Andrew South', 'St. Andrew North'];

test('reads last year and this year for every police division', () => {
  assert.deepEqual(crime.years, [2025, 2026]);
  assert.equal(crime.period, 'January 01 to November 28, 2026');
  assert.equal(Object.keys(crime.divisions).length, 20);
  for (const d of Object.values(crime.divisions)) for (const k of ['murder', 'shooting', 'robbery', 'breakin']) assert.equal(d[k].length, 2);
});

test('rejects a page without the crime table', () => {
  assert.throws(() => parseJcf('<html><body>Maintenance</body></html>'), /not found/);
});

test('Kingston & St. Andrew adds up its six divisions; one-division parishes show no division table', () => {
  const a = areaCrime(crime, 'Kingston/St. Andrew');
  assert.equal(a.area, 'Kingston & St. Andrew');
  for (const r of a.rows) assert.equal(r.cur, KSA.reduce((s, d) => s + crime.divisions[d][r.k][1], 0), r.label);
  assert.deepEqual(a.divisions.map((d) => d.name), KSA);
  assert.deepEqual(areaCrime(crime, 'St. Thomas').divisions, []);
  assert.equal(areaCrime(crime, 'Portmore, St. Catherine').rows[0].cur, crime.divisions['St. Catherine North'].murder[1] + crime.divisions['St. Catherine South'].murder[1]);
});

test('every area is measured against the same Jamaica rate', () => {
  const nat = areaCrime(crime, 'St. Thomas').rows.map((r) => r.nat);
  assert.deepEqual(areaCrime(crime, 'Clarendon').rows.map((r) => r.nat), nat);
  for (const r of areaCrime(crime, 'Clarendon').rows) assert.equal(r.ratio, r.rate / r.nat);
});

test('no figures without a parish or without data', () => {
  assert.equal(areaCrime(crime, ''), null);
  assert.equal(areaCrime(crime, 'Somewhere'), null);
  assert.equal(areaCrime(undefined, 'St. Thomas'), null);
});

const area = (violent, breakin) => ({ rows: [
  { k: 'murder', rate: 10 * violent, nat: 10 }, { k: 'shooting', rate: 20 * violent, nat: 20 },
  { k: 'robbery', rate: 5, nat: 5, ratio: 1 }, { k: 'breakin', rate: 5 * breakin, nat: 5, ratio: breakin },
] });
test('murders and shootings set the verdict, and high break-ins turn a good one amber', () => {
  assert.equal(crimeVerdict(area(0.6, 1)).level, 'good');
  assert.equal(crimeVerdict(area(1, 1)).level, 'ok');
  assert.equal(crimeVerdict(area(1.3, 1)).level, 'bad');
  assert.match(crimeVerdict(area(1.3, 1)).label, /above the Jamaica rate \(1\.3×\)/);
  const v = crimeVerdict(area(0.6, 2.2));
  assert.equal(v.level, 'warn');
  assert.match(v.label, /below the Jamaica rate \(0\.6×\) · break-ins 2\.2×/);
  assert.equal(crimeVerdict(area(1.3, 2.2)).level, 'bad');
});

test('keeps crime headlines from Jamaican outlets in the last year, newest first', () => {
  const now = Date.parse('2026-12-06T12:00:00Z');
  const items = [
    { title: 'Man shot dead in Yallahs - Jamaica Gleaner', pubDate: 'Fri, 04 Dec 2026 10:00:00 GMT', link: 'https://example.com/a' },
    { title: 'Yallahs fish fry draws a crowd - Jamaica Observer', pubDate: 'Thu, 03 Dec 2026 10:00:00 GMT', link: 'https://example.com/b' },
    { title: 'Gunmen rob shop in Yallahs - Some Blog', pubDate: 'Thu, 03 Dec 2026 10:00:00 GMT', link: 'https://example.com/c' },
    { title: 'Yallahs murder trial opens - Jamaica Star', pubDate: 'Mon, 01 Dec 2025 10:00:00 GMT', link: 'https://example.com/d' },
    { title: 'Police seize firearm in Yallahs - Radio Jamaica News Online', pubDate: 'Sat, 05 Dec 2026 10:00:00 GMT', link: 'https://example.com/e' },
  ];
  assert.deepEqual(crimeHeadlines(items, now), [
    { outlet: 'Radio Jamaica News Online', title: 'Police seize firearm in Yallahs', date: '2026-12-05', link: 'https://example.com/e' },
    { outlet: 'Jamaica Gleaner', title: 'Man shot dead in Yallahs', date: '2026-12-04', link: 'https://example.com/a' },
  ]);
});
