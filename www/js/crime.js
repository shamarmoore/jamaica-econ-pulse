// Crime around a listing: the police's year-to-date serious-crime counts by division, as rates per 100,000 residents,
// plus recent Jamaican news reports that name the place.
import { getText, parseRSS } from './util.js';

const JAMAICA = 2774538; // STATIN, 2022 census
// The census counts Kingston & St. Andrew as one area, so its six police divisions are added up to match; same for
// St. Catherine's two. Every other parish is one division.
export const AREAS = [
  ['Kingston & St. Andrew', 672904, /kingston|st\.?\s*andrew/i, ['Kingston Central', 'Kingston Eastern', 'Kingston Western', 'St. Andrew Central', 'St. Andrew South', 'St. Andrew North']],
  ['St. Catherine', 542763, /st\.?\s*cath/i, ['St. Catherine North', 'St. Catherine South']],
  ['St. Thomas', 94485, /st\.?\s*thomas/i], ['Portland', 84972, /portland/i], ['St. Mary', 116497, /st\.?\s*mary/i],
  ['St. Ann', 175310, /st\.?\s*ann\b/i], ['Trelawny', 77427, /trelawny/i], ['St. James', 188656, /st\.?\s*james/i],
  ['Hanover', 69780, /hanover/i], ['Westmoreland', 146205, /westmoreland/i], ['St. Elizabeth', 153201, /st\.?\s*elizabeth/i],
  ['Manchester', 193694, /manchester/i], ['Clarendon', 258643, /clarendon/i],
].map(([name, pop, re, divisions = [name]]) => ({ name, pop, re, divisions }));
export const CRIMES = [['murder', 'Murders'], ['shooting', 'Shootings'], ['robbery', 'Robberies'], ['breakin', 'Break-ins']];
const COLS = { murder: /^murder/i, shooting: /^shooting/i, robbery: /^robbery/i, breakin: /^break/i, total: /^grand total/i };

// jcf.gov.jm/stats-2 embeds its table as JSON for the Visualizer chart plugin; columns are named like "Murder 2026".
export function parseJcf(html) {
  const m = /var\s+visualizer\s*=\s*(\{[\s\S]*?\});\s*\n/.exec(html);
  const chart = m && Object.values(JSON.parse(m[1]).charts || {}).find((c) => (c.series || []).some((s) => /murder/i.test(s.label)));
  if (!chart) throw new Error('JCF crime table not found');
  const cols = {};
  chart.series.forEach((s, i) => {
    const y = /(\d{4})\s*$/.exec(s.label); const k = y && Object.keys(COLS).find((c) => COLS[c].test(String(s.label).trim()));
    if (k) (cols[k] ||= {})[+y[1]] = i;
  });
  const years = Object.keys(cols.murder || {}).map(Number).sort();
  if (years.length !== 2 || Object.keys(cols).length !== Object.keys(COLS).length) throw new Error('JCF crime table changed shape');
  const divisions = Object.fromEntries(chart.data.map((row) => [String(row[0]).trim(), Object.fromEntries(Object.entries(cols).map(([k, at]) => [k, years.map((y) => +row[at[y]] || 0)]))]));
  if (!divisions['Grand Total']) throw new Error('JCF crime table has no Grand Total row');
  return { years, period: ((/Serious Crimes Report for ([^<]+?) and comparative/i.exec(html) || [])[1] || '').trim(), divisions };
}
export const jcfCrime = async () => ({ ...parseJcf(await getText('https://jcf.gov.jm/stats-2/')), fetched: new Date().toISOString() });

// This year's counts for the census area a parish belongs to, as rates beside Jamaica's.
export function areaCrime(crime, parishText) {
  const area = AREAS.find((a) => a.re.test(parishText || ''));
  if (!crime?.divisions || !area) return null;
  const all = crime.divisions['Grand Total'];
  const sum = (k, i) => area.divisions.reduce((s, d) => s + (crime.divisions[d]?.[k]?.[i] || 0), 0);
  const rows = CRIMES.map(([k, label]) => {
    const cur = sum(k, 1); const rate = (cur / area.pop) * 1e5; const nat = (all[k][1] / JAMAICA) * 1e5;
    return { k, label, cur, prev: sum(k, 0), rate, nat, ratio: nat ? rate / nat : null };
  });
  return { area: area.name, rows, divisions: area.divisions.length > 1 ? area.divisions.map((name) => ({ name, ...crime.divisions[name] })) : [] };
}

// One line a buyer can act on: murders and shootings against the Jamaica rate, and break-ins when they stand out.
export function crimeVerdict(a) {
  const get = (k) => a.rows.find((r) => r.k === k);
  const m = get('murder'); const s = get('shooting'); const b = get('breakin');
  const violent = (m.rate + s.rate) / (m.nat + s.nat);
  let level = violent <= 0.75 ? 'good' : violent <= 1.25 ? 'ok' : 'bad';
  let label = `Murders and shootings ${violent <= 0.75 ? 'below' : violent <= 1.25 ? 'near' : 'above'} the Jamaica rate (${violent.toFixed(1)}×)`;
  if (b.ratio >= 1.5) { label += ` · break-ins ${b.ratio.toFixed(1)}×`; if (level === 'good') level = 'warn'; }
  return { level, label, violent };
}

const OUTLETS = /\s-\s(Jamaica Gleaner|Jamaica Observer|Radio Jamaica News(?: Online)?|Jamaica Star|nationwideradiojm\.com|Nationwide 90FM|TVJ[^-]*|Loop (?:News )?Jamaica|Jamaica Information Service|CVM ?TV|Our Today|IRIE FM)$/i;
const CRIME_WORDS = /murder|kill|shot|shoot|gun|robb|stab|chop|slain|homicide|break-?in|burgl|invasion|abduct|kidnap|rape|extort|machete|attack|wounded|violen|heist|firearm/i;
// Google News matches whole articles, so keep Jamaican outlets and headlines that are about a crime.
export function crimeHeadlines(items, now = Date.now()) {
  return items.map((it) => ({ outlet: (OUTLETS.exec(it.title) || [])[1], title: it.title.replace(OUTLETS, ''), t: Date.parse(it.pubDate), link: it.link }))
    .filter((it) => it.outlet && now - it.t < 366 * 864e5 && CRIME_WORDS.test(it.title))
    .sort((a, b) => b.t - a.t)
    .map(({ outlet, title, t, link }) => ({ outlet, title, date: new Date(t).toISOString().slice(0, 10), link }));
}
// "Jamaica" in the query keeps places like Bath from matching Bath, Maine.
export async function crimeNews(place) {
  const q = `"${place}" Jamaica (murder OR murdered OR shooting OR shot OR robbery OR robbed OR stabbed OR killed OR gunmen OR break-in OR burglary) when:1y`;
  return crimeHeadlines(parseRSS(await getText(`https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en`)));
}
