// Runs every scraper exactly as the phone would and prints what it parsed.
// Used by CI on each build (and weekly) so a broken source shows up as a red line in GitHub.
import { writeFileSync, appendFileSync } from 'node:fs';
import { SOURCES } from '../www/js/sources.js';
import { analyse, borrowing } from '../www/js/analysis.js';
import { decide } from '../www/js/decisions.js';
import { areaCrime, crimeVerdict } from '../www/js/crime.js';

const cache = {}; const rows = [];
for (const s of SOURCES) {
  const t0 = Date.now();
  try {
    const data = await s.fn();
    cache[s.id] = { data, at: Date.now() };
    const brief = JSON.stringify(data).slice(0, 300);
    rows.push([s.name, 'OK', `${Date.now() - t0} ms`, brief]);
    console.log(`✔ ${s.name}: ${brief}\n`);
  } catch (e) {
    rows.push([s.name, 'FAIL', `${Date.now() - t0} ms`, String(e.message || e)]);
    console.log(`✘ ${s.name}: ${e.stack || e}\n`);
  }
}
const d = Object.fromEntries(Object.entries(cache).map(([k, v]) => [k, v.data]));
const a = analyse(d);
if (d.research) for (const [k, l] of Object.entries(d.research.topics)) console.log('RESEARCH', k, l.length, 'papers; e.g.', JSON.stringify(l.slice(0, 3).map((p) => `${p.date} ${p.title.slice(0, 70)} (${p.src}${p.cites != null ? `, ${p.cites} cites` : ''})`)));
if (d.imf) console.log('IMF', d.imf.edition, Object.keys(d.imf.series).length, 'series', JSON.stringify(d.imf.series['NGDP_RPCH:JAM']?.slice(-4)), JSON.stringify(d.imf.series['LUR:JAM']?.slice(-2)));
if (d.fred) console.log('FRED', d.fred.via, Object.keys(d.fred.series).length, 'ok, failed:', d.fred.failed.join(','));
console.log('HEADLINE:', a.headline);
console.log('GAUGES:', JSON.stringify(a.gauges));
for (const i of a.insights) console.log(`[${i.level}/${i.severity}] ${i.title} — ${i.signal}`);
// Listings, commute times and jobs
if (d.listings) {
  const { geocode, driveTimes, bestScenario, FIN_DEFAULTS, BAKERY } = await import('../www/js/homes.js');
  const it = d.listings.items;
  const by = (k) => it.reduce((m, x) => ((m[x[k]] = (m[x[k]] || 0) + 1), m), {});
  console.log('LISTINGS', it.length, JSON.stringify(by('src')), JSON.stringify(by('type')), 'preferred', it.filter((x) => x.preferred).length, 'errors', d.listings.errors);
  console.log('PRECISION', JSON.stringify(it.reduce((m, x) => ((m[x.loc.precision] = (m[x.loc.precision] || 0) + 1), m), {})));
  const work = BAKERY.coords; // the app's default work address
  const pts = []; const seenQ = new Set(); const geo = {};
  for (const x of it) if (x.loc?.coords && !pts.some((p) => p[0] === x.loc.place)) pts.push([x.loc.place, x.loc.coords]);
  for (const x of it.filter((y) => y.loc?.query).slice(0, 40)) {
    const q = x.loc.query; if (seenQ.has(q)) continue; seenQ.add(q);
    await new Promise((r) => setTimeout(r, 1100));
    try { const g = await geocode(q, x.loc.coords); geo[q] = g || 0; console.log('GEO', q, '→', g ? g.map((v) => v.toFixed(4)).join(',') : 'rejected/none'); if (g) pts.push([q, g]); } catch (e) { console.log('GEO ERR', q, e.message); if (/HTTP (429|629|503)/.test(e.message)) break; }
  }
  const dt = work && pts.length ? await driveTimes(work, pts.map((p) => p[1])) : [];
  pts.slice(0, 25).forEach((p, i) => console.log('DRIVE', p[0], '→', dt[i]?.min?.toFixed(0), 'min', dt[i]?.km?.toFixed(1), 'km'));
  const ck = (g) => `${g[0].toFixed(4)},${g[1].toFixed(4)}`;
  cache._geo = { '@work': work, '@workq': FIN_DEFAULTS.work, ...geo };
  cache._drive = Object.fromEntries(pts.map((p, i) => [ck(p[1]), dt[i]]));
  const f = { ...FIN_DEFAULTS, myIncome: 350000, savings: 3000000, coOn: true, coIncome: 250000 };
  it.filter((x) => x.price).slice(0, 12).forEach((x) => { const b = bestScenario(x.price, f, { land: x.type === 'land', bankRateLive: 7.6 }); console.log('LIST', x.src, '|', x.type, '|', x.title.slice(0, 50), '|', x.where || x.loc.place, '| J$', x.price, '|', b.mode, b.verdict, Math.round(b.monthly), 'cash', Math.round(b.cash), x.preferred ? '★' : ''); });
}
if (d.crime) {
  console.log('CRIME', d.crime.period, Object.keys(d.crime.divisions).length, 'divisions');
  for (const p of ['Kingston', 'St. Catherine', 'St. Thomas']) { const c = areaCrime(d.crime, p); console.log('CRIME', c.area, '|', crimeVerdict(c).label, '|', c.rows.map((r) => `${r.label} ${r.cur}`).join(', ')); }
}
if (d.jobs) { const j = d.jobs.jobs; console.log('JOBS', j.length, 'Jamaica', j.filter((x) => /jamaica/i.test(x.country)).length); j.slice(0, 8).forEach((x) => console.log('JOB', x.title, '|', x.company, '|', x.country, x.location, '|', x.updated, '|', x.salary)); }
if (d.cars) { const c = d.cars.items; console.log('CARS', c.length, 'errors', d.cars.errors); c.slice(0, 14).forEach((x) => console.log('CAR', x.src, '|', x.model, '|', x.title, '|', x.year, '| J$', x.price, '|', x.where, x.date || '', x.lhd ? 'LHD' : '')); }
if (d.jsequotes) {
  const { rankStocks, quotesOn } = await import('../www/js/markets.js');
  const L = d.jsequotes; console.log('JSEQ', L.date, Object.keys(L.q).length, JSON.stringify(Object.entries(L.q).slice(0, 3)));
  const t = new Date(new Date(`${L.date}T12:00:00Z`) - 182 * 864e5).toISOString().slice(0, 10);
  const q6 = await quotesOn(t); console.log('JSEQ6', q6?.date, q6 ? Object.keys(q6.q).length : 0);
  const hist = { [L.date]: Object.fromEntries(Object.entries(L.q).map(([k, x]) => [k, x.close])) }; if (q6) hist[q6.date] = Object.fromEntries(Object.entries(q6.q).map(([k, x]) => [k, x.close]));
  cache._jsehist = hist;
  const r = rankStocks(L, hist); console.log('RANK basis', r.basis, r.rows.slice(0, 8).map((x) => `${x.sym} ${x.m6?.toFixed(1)}% hi${x.offHigh?.toFixed(0)}`).join(' | '));
}
if (d.gnews) { const g = d.gnews.items; console.log('GNEWS', g.length, 'tagged', g.filter((x) => x.tags.length).length); g.filter((x) => x.tags.length).slice(0, 6).forEach((x) => console.log('GN', x.source, '|', x.title.slice(0, 80), '|', x.tags.join(','))); }
const bo = borrowing(d);
console.log('BORROWING:', bo.label, bo.score, '|', bo.reasons.map((r) => r.txt).join(' / '));
console.log('CAR:', bo.carLabel, JSON.stringify(bo.car));
const dx = decide(d);
for (const k of ['spend', 'borrow', 'home', 'invest', 'work']) console.log(`DECIDE ${k}: ${dx[k].label}`);
console.log('MIX balanced:', JSON.stringify(dx.invest.mixes.balanced));
writeFileSync('smoke-cache.json', JSON.stringify(cache));

const ok = rows.filter((r) => r[1] === 'OK').length;
const md = [`### Source check: ${ok}/${rows.length} sources OK`, '', '| Source | Status | Time | Detail |', '|---|---|---|---|',
  ...rows.map((r) => `| ${r.map((c) => String(c).replace(/\|/g, '/').slice(0, 220)).join(' | ')} |`), '',
  `**Headline:** ${a.headline}`, '', `**Loan rates outlook:** ${bo.label}`, '', ...['spend', 'home', 'invest', 'work'].map((k) => `- ${dx[k].title}: **${dx[k].label}**`), '', ...a.insights.map((i) => `- **${i.title}** (${i.level}) — ${i.signal}`)].join('\n');
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n');
