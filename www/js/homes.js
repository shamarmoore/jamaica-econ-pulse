// Home buying: NHT + co-applicant financing maths, property listing scrapers, and commute estimates.
// Rules and limits are defaults the user can edit in the app (NHT changes them from time to time).
import { getText, getJSON, htmlToText, decodeEntities } from './util.js';

// ---------- NHT defaults (NHT booklet, July 2025; income bands from NHT policy effective July 2023) ----------
export const NHT_DEFAULTS = {
  limitSingle: 9000000, limitSingleSpecial: 12000000, specialPriceCap: 14000000, limitJoint: 17000000,
  bands: [[30000.99, 0], [42000.99, 2], [100000.99, 4], [Infinity, 5]], // weekly income ceiling → rate %
  maxTerm: 40, maxAge: 70, lotSingle: 5000000, lotJoint: 7000000,
  ltv: 95, ltvLow: 98, // NHT lends up to 95% of price/valuation; 98% for contributors under J$30,000/wk buying at or below J$14M (July 2025)
};
export const FIN_DEFAULTS = {
  myIncome: '', myAge: 25, myNht: true,
  coOn: false, coIncome: '', coAge: 25, coNht: true,
  savings: '', ratio: 35, legalPct: 2, gctPct: 15, regPct: 0.25, stampJ: 2500, lenderPct: 2, otherJ: 100000, bankLTV: 90, bankTerm: 30, bankRate: null,
  landLTV: 70, landRateAdd: 2, landTerm: 15,
  minMin: 25, maxMin: 50, traffic: 1.4, work: '43 Half Way Tree Road, Kingston, Jamaica',
};

export const pmt = (P, ratePct, years) => { if (P <= 0) return 0; const r = ratePct / 1200; const n = years * 12; return r ? (P * r) / (1 - (1 + r) ** -n) : P / n; };
export const pv = (M, ratePct, years) => { if (M <= 0) return 0; const r = ratePct / 1200; const n = years * 12; return r ? (M * (1 - (1 + r) ** -n)) / r : M * n; };
const num = (v) => { const n = parseFloat(String(v ?? '').replace(/[,\s$J]/g, '')); return Number.isFinite(n) ? n : 0; };

export function nhtRate(weeklyIncome, bands = NHT_DEFAULTS.bands) {
  for (const [cap, r] of bands) if (weeklyIncome <= cap) return r;
  return bands[bands.length - 1][1];
}

// One financing scenario for a home or lot at price P.
// mode: 'bank' | 'nht' (you alone) | 'bankco' | 'nhtco' (you + co-applicant on the loan)
export const JOINT = (mode) => mode === 'bankco' || mode === 'nhtco';
export const USES_NHT = (mode) => mode === 'nht' || mode === 'nhtco';
export function scenario(P, f, mode, { land = false, nht = NHT_DEFAULTS, bankRateLive = 7.6 } = {}) {
  nht = { ...NHT_DEFAULTS, ...nht };
  const me = { inc: num(f.myIncome), age: num(f.myAge) || 25, nht: !!f.myNht };
  const co = { inc: num(f.coIncome), age: num(f.coAge) || 25, nht: !!f.coNht };
  const people = JOINT(mode) && f.coOn ? [me, co] : [me];
  const income = people.reduce((s, p) => s + p.inc, 0);
  const cap = (income * num(f.ratio)) / 100; // max total monthly housing payment
  const bankRate = (num(f.bankRate) || bankRateLive) + (land ? num(f.landRateAdd) : 0);
  const oldest = Math.max(...people.map((p) => p.age)); const youngest = Math.min(...people.map((p) => p.age));
  const bankTerm = Math.max(5, Math.min(land ? num(f.landTerm) || 15 : num(f.bankTerm) || 30, num(nht.maxAge) - oldest));
  const ltv = (land ? num(f.landLTV) : num(f.bankLTV)) / 100;
  let nhtLoan = 0; let nhtRatePct = 0; let nhtTerm = 0; const notes = [];
  if (USES_NHT(mode)) {
    const contributors = people.filter((p) => p.nht);
    if (!contributors.length) notes.push('No NHT contributor selected.');
    else {
      const avgWeekly = (contributors.reduce((s, p) => s + p.inc, 0) / contributors.length) * 12 / 52;
      nhtRatePct = nhtRate(avgWeekly, nht.bands);
      nhtTerm = Math.max(5, Math.min(num(nht.maxTerm), num(nht.maxAge) - youngest));
      let limit;
      if (land) limit = contributors.length >= 2 ? num(nht.lotJoint) : num(nht.lotSingle);
      else if (contributors.length >= 2) limit = num(nht.limitJoint);
      else limit = P <= num(nht.specialPriceCap) ? num(nht.limitSingleSpecial) : num(nht.limitSingle);
      // NHT never lends the full price: at least a 5% deposit (2% for lower-income buyers of homes ≤ J$14M)
      const low = avgWeekly <= nht.bands[0][0] && P <= num(nht.specialPriceCap);
      const maxPct = (low ? num(nht.ltvLow) || 98 : num(nht.ltv) || 95) / 100;
      // each contributor borrows what they can afford in their own right (NHT policy)
      const afford = contributors.reduce((s, p) => s + pv((p.inc * num(f.ratio)) / 100, nhtRatePct, nhtTerm), 0);
      nhtLoan = Math.max(0, Math.min(limit, afford, P * maxPct));
      if (nhtLoan === afford && afford < limit) notes.push('NHT amount capped by what your income can repay.');
      else if (nhtLoan === P * maxPct) notes.push(`NHT covers up to ${Math.round(maxPct * 100)}% of the price; the rest is your deposit.`);
    }
  }
  const nhtPay = pmt(nhtLoan, nhtRatePct, nhtTerm || 1);
  let bankLoan = 0;
  if (nhtLoan < P) {
    const room = Math.max(0, P * ltv - nhtLoan);
    const affordBank = pv(Math.max(0, cap - nhtPay), bankRate, bankTerm);
    bankLoan = Math.max(0, Math.min(room, affordBank));
  }
  const bankPay = pmt(bankLoan, bankRate, bankTerm);
  const deposit = Math.max(0, P - nhtLoan - bankLoan);
  const legal = (P * num(f.legalPct ?? 2)) / 100; const legalGct = (legal * num(f.gctPct ?? 15)) / 100;
  const govt = (P * num(f.regPct ?? 0.25)) / 100 + num(f.stampJ ?? 2500);
  const lender = ((nhtLoan + bankLoan) > 0 ? (bankLoan * num(f.lenderPct ?? 2)) / 100 : 0) + ((nhtLoan + bankLoan) > 0 ? num(f.otherJ ?? 100000) : 0);
  const closing = legal + legalGct + govt + lender;
  const cash = deposit + closing;
  const monthly = nhtPay + bankPay;
  const share = income ? (monthly / income) * 100 : null;
  const savings = num(f.savings);
  let verdict = 'unknown';
  if (income) {
    const cashOk = savings ? cash <= savings : null;
    if ((cashOk ?? true) && share <= num(f.ratio) + 0.5) verdict = cashOk === null ? 'check' : 'yes';
    else if (share <= num(f.ratio) + 10 && (savings ? cash <= savings * 1.25 : true)) verdict = 'stretch';
    else verdict = 'no';
  }
  return { mode, P, nhtLoan, nhtRatePct, nhtTerm, nhtPay, bankLoan, bankRate, bankTerm, bankPay, deposit, closing, legal: legal + legalGct, govt, lender, cash, monthly, share, verdict, notes, income,
    totalInterest: nhtPay * nhtTerm * 12 + bankPay * bankTerm * 12 - nhtLoan - bankLoan };
}

export const MODES = (f) => ['bank', 'nht'].concat(f.coOn ? ['bankco', 'nhtco'] : []);
export function bestScenario(P, f, opts) {
  const modes = MODES(f);
  const rank = { yes: 0, check: 1, stretch: 2, no: 3, unknown: 4 };
  return modes.map((m) => scenario(P, f, m, opts)).sort((a, b) => (rank[a.verdict] - rank[b.verdict]) || (a.cash - b.cash) || (a.monthly - b.monthly))[0];
}

// ---------- Locality gazetteer + built-in centroids for Jamaica communities & Kingston zones ----------
export const PREFERRED = /(st\.?\s*thomas|bull\s*bay|seven\s*mile|eight\s*mile|nine\s*mile|ten\s*mile|eleven\s*mile|yallahs|albion|grants\s*pen|cane\s*river|rest\s*haven|lyss?ons|morant\s*bay|white\s*horses|pamphret|llandewey|cedar\s*valley)/i;
const PLACES = {
  'St. Thomas': [
    'Yallahs', 'Albion', 'Morant Bay', 'Easington', 'Pamphret', 'Lyssons', 'Llandewey', 'White Horses',
    'Poormans Corner', 'Cambridge Hill', 'Golden Grove', 'Bath', 'Seaforth', 'Port Morant', 'Trinityville',
    'Spring Garden', 'Mount George', 'Font Hill', 'Heartease', 'Leith Hall', 'Retreat', 'East Prospect',
    'Prospect', 'Lloyds', 'Eleven Mile', 'Grants Pen', 'Bowden', 'Hampton Court', 'Pear Tree River',
    'Bull Bay', 'Cedar Valley', 'Phillipsfield', 'Danvers Pen', 'Norris', 'Sunning Hill', 'Airy Castle',
    'Duckenfield', 'Dalvey', 'Manchioneal', 'Hordley', 'Belvedere', 'Barking Lodge', 'Pera', 'Spring Bank',
  ],
  'St. Andrew': [
    'Bull Bay', 'Seven Mile', 'Eight Mile', 'Nine Mile', 'Ten Mile', 'Eleven Mile', 'Harbour View', 'Rest Haven',
    'Cane River', 'Papine', 'Mona Heights', 'Mona', 'Hope Pastures', 'Hope Flats', 'Barbican', 'Constant Spring',
    'Red Hills', 'Coopers Hill', 'Golden Meadows', 'Stony Hill', 'Golden Spring', 'Salisbury Plain',
    'Brandon Hill', 'Mount Airy', 'Padmore', 'Belvedere', 'Bellevue', 'Meadowbrook', 'Meadowvale',
    'Duhaney Park', 'Half Way Tree', 'Cherry Gardens', 'Cherry Hill', 'Norbrook', 'Jacks Hill', 'Millsborough',
    'Beverly Hills', 'Billy Dunn', 'Acadia', 'Birdsucker', 'Drumblair', 'Trafalgar Park', 'Seymour Lands',
    'Oaklands', 'Eastwood Park', 'Gordon Town', 'Irish Town', 'Woodford', 'Newcastle', 'Content Gap',
    'Kintyre', 'August Town', 'Liguanea', 'Havendale', 'Molynes', 'Washington Gardens', 'Patrick City',
    'Pembroke Hall', 'Queensborough', 'Cassava Piece', 'Whitehall', 'Sterling Castle', 'Chancery Hall',
    'Swain Spring', 'Waterloo', 'New Kingston', 'Forest Hills', 'Lawrence Tavern', 'Mavis Bank',
    'Mannings Hill', 'Smokey Vale', 'Shortwood', 'Belmont', 'Graham Heights', 'Plantation Heights',
    'Manor Park', 'Hughenden', 'Arcadia', 'Upper Rock Spring', 'Mountain View', 'Elletson Road',
    'Cross Roads', 'Kencot', 'Boulevard', 'Marverley', 'Cooreville Gardens', 'Seaview Gardens', 'Waterhouse',
    'Olympic Gardens', 'Tower Hill', 'Six Miles', 'Waltham Park', 'Hagley Park', 'Cassia Park',
    'Maxfield Park', 'Whitfield Town', 'Hope Road', 'Old Hope Road', 'Grants Pen',
  ],
  Kingston: [
    'Rockfort', 'Port Royal', 'Rae Town', 'Allman Town', 'Franklyn Town', 'Vineyard Town', 'Downtown Kingston',
    'Rollington Town', 'Bournemouth', 'Trench Town', 'Jones Town', 'Denham Town', 'Ocean Boulevard', 'Waterfront',
  ],
  'St. Catherine': [
    'Greater Portmore', 'Portmore Pines', 'Portmore', 'Braeton', 'Naggo Head', 'Portsmouth',
    'Independence City', 'Cumberland', 'Passagefort', 'Bayside', 'Daytona', 'Waterford', 'Edgewater',
    'Bridgeport', 'Gregory Park', 'Hellshire', 'Southboro', 'Westchester', 'Garveymeade', 'Silverstone',
    'Newland', 'Caribbean Estates', 'Phoenix Park', 'Caymanas', 'Central Village', 'Spanish Town',
    'Ensom City', 'Ensom Pen', 'Keystone', 'Hamilton Gardens', 'Eltham Park', 'Eltham View', 'Eltham',
    'Greendale', 'Sydenham', 'Lauriston', 'Horizon Park', 'St. Jago', 'Twickenham Park', 'Twickenham Heights',
    'Union Estate', 'Villa Palm', 'Cedar Manor', 'Westmore Gardens', 'Avon Park', 'Tryall Heights',
    'Leiba Gardens', 'Bellevue Heights', 'Ferry', 'Innswood', 'Angels', 'Willowdene', 'Old Harbour Bay',
    'Old Harbour', 'New Harbour Village', 'Marlie Mount', 'Marlie Acres', 'Colbeck', 'Bushy Park', 'Gutters',
    'Sligoville', 'Linstead', 'Bog Walk', 'Ewarton', 'Lluidas Vale', 'Glengoffe', 'Guys Hill', 'Kitson Town',
    'Point Hill', 'Commodore', 'Buxton Town', 'Shenton', 'Time And Patience', 'Above Rocks', 'Riversdale',
    'Troja', 'Treadways', 'Harkers Hall', 'Jacks Hall', 'Moxam Mountain', 'Mount Royal Estate',
    'Christian Gardens', 'Christian Pen', 'Frazers Content',
  ],
};
// Verified centroids for Kingston postal zones (OSM Nominatim misplaces most Kingston zones onto Downtown!)
// and key communities so commute times resolve accurately and instantly without hitting Nominatim rate limits.
const KNOWN_COORDS = {
  'Kingston 1': [17.9722, -76.7935], 'Kingston 2': [17.9768, -76.7657], 'Kingston 3': [17.9848, -76.7723],
  'Kingston 4': [17.9837, -76.7833], 'Kingston 5': [18.0052, -76.7863], 'Kingston 6': [18.0194, -76.7680],
  'Kingston 7': [18.0088, -76.7541], 'Kingston 8': [18.0496, -76.7931], 'Kingston 9': [18.0834, -76.7961],
  'Kingston 10': [18.0108, -76.7923], 'Kingston 11': [18.0095, -76.8260], 'Kingston 12': [17.9845, -76.8050],
  'Kingston 13': [17.9945, -76.8145], 'Kingston 14': [17.9790, -76.8020], 'Kingston 15': [17.9722, -76.7935],
  'Kingston 16': [17.9785, -76.7750], 'Kingston 17': [17.9556, -76.7199], 'Kingston 19': [18.0445, -76.8195],
  'Kingston 20': [18.0275, -76.8425],
  // St. Thomas
  'Bull Bay': [17.9374, -76.6631], 'Seven Mile': [17.9520, -76.6950], 'Eight Mile': [17.9465, -76.6780],
  'Nine Mile': [17.9390, -76.6640], 'Ten Mile': [17.9325, -76.6510], 'Eleven Mile': [17.9260, -76.6390],
  Albion: [17.8853, -76.6053], Yallahs: [17.8736, -76.5621], 'White Horses': [17.8731, -76.4751],
  'Morant Bay': [17.8821, -76.4116], Lyssons: [17.8790, -76.3783], 'Port Morant': [17.8944, -76.3076],
  Seaforth: [17.9411, -76.4593], Bath: [17.9474, -76.3502], 'Golden Grove': [17.9278, -76.2736],
  Trinityville: [17.9623, -76.5247], Llandewey: [17.9511, -76.6119], 'Cedar Valley': [17.9956, -76.5868],
  'East Prospect': [17.8780, -76.3950], Prospect: [17.8780, -76.3950], Pamphret: [17.8765, -76.5120],
  Easington: [17.9045, -76.5690], Bowden: [17.8835, -76.3220], Phillipsfield: [17.8860, -76.3520],
  // St. Catherine
  Portmore: [17.9718, -76.8738], 'Greater Portmore': [17.9555, -76.8830], Braeton: [17.9550, -76.8941],
  'Naggo Head': [17.9611, -76.8909], Portsmouth: [17.9799, -76.8642], Hellshire: [17.9045, -76.9065],
  Waterford: [17.9810, -76.8755], Bridgeport: [17.9595, -76.8685], Edgewater: [17.9690, -76.8605],
  'Gregory Park': [17.9915, -76.8750], 'Independence City': [17.9845, -76.8885], Cumberland: [17.9895, -76.8895],
  'Portmore Pines': [17.9615, -76.8795], 'Caribbean Estates': [17.9571, -76.9159],
  'Phoenix Park': [17.9541, -76.9287], Caymanas: [18.0170, -76.9015], 'Spanish Town': [17.9957, -76.9541],
  'Ensom City': [18.0083, -76.9603], 'Ensom Pen': [18.0083, -76.9603], Keystone: [18.0192, -76.9346],
  'Hamilton Gardens': [18.0017, -76.8834], 'Twickenham Park': [18.0005, -76.9315],
  'Twickenham Heights': [18.0005, -76.9315], 'Union Estate': [18.0020, -76.9250], 'Villa Palm': [18.0110, -76.9730],
  Angels: [18.0275, -76.9685], 'Bellevue Heights': [17.9990, -77.0224], 'Old Harbour': [17.9384, -77.1134],
  'Old Harbour Bay': [17.9085, -77.1055], 'Bushy Park': [17.9445, -77.0640], Linstead: [18.1366, -77.0304],
  'Bog Walk': [18.1029, -77.0058], Ewarton: [18.1781, -77.0844], Sligoville: [18.0952, -76.9403],
  Glengoffe: [18.1451, -76.8895], 'Point Hill': [18.0876, -77.1052], Commodore: [18.1368, -77.0205],
  'Time And Patience': [18.1711, -77.0167],
  // Kingston & St. Andrew
  'Half Way Tree': [18.0119, -76.7969], 'New Kingston': [18.0052, -76.7863], Liguanea: [18.0194, -76.7680],
  Barbican: [18.0309, -76.7755], 'Constant Spring': [18.0496, -76.7931], 'Manor Park': [18.0555, -76.7945],
  Norbrook: [18.0605, -76.7845], 'Cherry Gardens': [18.0465, -76.7745], 'Stony Hill': [18.0834, -76.7961],
  'Golden Spring': [18.0970, -76.8062], 'Salisbury Plain': [18.0760, -76.8260], Woodford: [18.0679, -76.7416],
  'Red Hills': [18.0517, -76.8433], Mona: [18.0088, -76.7541], 'Mona Heights': [18.0140, -76.7495],
  'Hope Pastures': [18.0265, -76.7525], Papine: [18.0168, -76.7422], 'Harbour View': [17.9556, -76.7199],
  Havendale: [18.0445, -76.8195], Meadowbrook: [18.0410, -76.8145], 'Duhaney Park': [18.0275, -76.8425],
  'Gordon Town': [18.0375, -76.7165], 'Irish Town': [18.0680, -76.7195], 'Mavis Bank': [18.0455, -76.6635],
  'Lawrence Tavern': [18.1285, -76.8295], 'Vineyard Town': [17.9848, -76.7723],
  'Rollington Town': [17.9768, -76.7657], 'Allman Town': [17.9837, -76.7833],
  'Franklyn Town': [17.9785, -76.7750], 'Trench Town': [17.9845, -76.8050],
  'Downtown Kingston': [17.9722, -76.7935], 'Ocean Boulevard': [17.9640, -76.7920],
  Rockfort: [17.9655, -76.7435], 'Port Royal': [17.9369, -76.8408],
  'Belvedere|St. Andrew': [18.1237, -76.8514], 'Grants Pen|St. Thomas': [17.8780, -76.5930],
  'Grants Pen|St. Andrew': [18.0390, -76.7905],
};
const PLACE_ALIASES = [
  [/\blysons\b/gi, 'Lyssons'],
  [/\bunions\s+estate\b/gi, 'Union Estate'],
  [/\bcaribbean\s+estate\b/gi, 'Caribbean Estates'],
  [/\bredhills\b/gi, 'Red Hills'],
  [/\bharker'?s\s+hall\b/gi, 'Harkers Hall'],
  [/\bjack'?s\s+hill\b/gi, 'Jacks Hill'],
  [/\bpoor\s*man'?s\s+corner\b/gi, 'Poormans Corner'],
  [/\bst\.?\s*jago\b/gi, 'St. Jago'],
  [/\bkgn\.?\s*(\d{1,2})\b/gi, 'Kingston $1'],
];
function normalizeLocText(s) {
  let t = String(s || '');
  for (const [re, rep] of PLACE_ALIASES) t = t.replace(re, rep);
  return t;
}
function cleanStreetPart(s) {
  return normalizeLocText(s)
    .replace(/\b(?:P\.?O\.?|P\.?A\.?|Post Office)\b\.?/gi, '')
    .replace(/\b(?:VOL\.?\s*\d+|FOL\.?\s*\d+|D\.?P\.?\s*\d+)\b/gi, '')
    .replace(/\b(?:Ph(?:ase)?|Village)\s*\d+\b/gi, '')
    .replace(/\s+/g, ' ')
    .replace(/^[\s,.\-]+|[\s,.\-]+$/g, '');
}
function stripProximity(desc) {
  // Ignore marketing proximity claims like "10 mins from Half Way Tree" or "close to Manor Park"
  return normalizeLocText(desc).replace(/\b(?:minutes?|mins?|km|miles?|drive|away|close|near|nearby|adjacent|opposite|from|to)\s+(?:from|to|of)?\s*[A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2}/gi, ' ');
}
const PLACE_LIST = Object.entries(PLACES)
  .flatMap(([parish, names]) => names.map((n) => ({ n, parish, re: new RegExp(`\\b${n.replace(/\./g, '\\.?').replace(/\s+/g, '\\s*')}\\b`, 'i') })))
  .sort((a, b) => b.n.length - a.n.length); // longest name wins (e.g. "Greater Portmore" before "Portmore")
const PARISH_RE = [['St. Thomas', /st\.?\s*thomas/i], ['St. Catherine', /st\.?\s*cath|portmore|spanish town/i], ['St. Andrew', /st\.?\s*andrew|kingston\s*\d|kgn\s*\d|corp(orate)?\s*area/i], ['Kingston', /\bkingston\b/i]];

const PARISH_OF = (s) => (/st\.?\s*thomas/i.test(s) ? ['St. Thomas'] : /st\.?\s*cath/i.test(s) ? ['St. Catherine'] : /kingston|st\.?\s*andrew/i.test(s) ? ['St. Andrew', 'Kingston'] : null);
function lookupCoord(place, parish) {
  return KNOWN_COORDS[`${place}|${parish}`] || KNOWN_COORDS[place] || null;
}
function matchPlace(text, strictParishes) {
  const norm = normalizeLocText(text);
  for (const p of PLACE_LIST) {
    if ((!strictParishes || strictParishes.includes(p.parish)) && p.re.test(norm)) {
      return { place: p.n, parish: p.parish, query: `${p.n}, ${p.parish}, Jamaica`, precision: 'community', coords: lookupCoord(p.n, p.parish) };
    }
  }
  return null;
}
export function locate(text, hintParish, strictParishes = null) {
  const hit = matchPlace(text, strictParishes);
  if (hit) return hit;
  const norm = normalizeLocText(text);
  const k = /\bkingston\s*(\d{1,2})\b/i.exec(norm);
  if (k) {
    const z = `Kingston ${+k[1]}`;
    return { place: z, parish: 'Kingston/St. Andrew', query: `${z}, Jamaica`, precision: 'zone', coords: lookupCoord(z, 'St. Andrew') };
  }
  const parish = hintParish || (PARISH_RE.find(([, re]) => re.test(norm)) || [])[0];
  return parish ? { place: parish, parish, query: null, precision: 'parish', coords: null } : { place: null, parish: null, query: null, precision: 'none', coords: null };
}

// ---------- Listing scrapers ----------
function moneyFrom(text, fx) {
  const t = String(text).replace(/,/g, '');
  const m = /(US\$|USD\s?\$?|J\$|JMD\s?\$?|\$)\s?(\d+(?:\.\d+)?)\s*(K|M|mil|million|B)?\b/i.exec(t);
  if (!m) return null;
  let v = parseFloat(m[2]); const unit = (m[3] || '').toLowerCase();
  if (unit === 'k') v *= 1e3; else if (unit === 'm' || unit.startsWith('mil')) v *= 1e6; else if (unit === 'b') v *= 1e9;
  const usd = /us/i.test(m[1]);
  if (usd) v *= fx || 158;
  return v >= 300000 ? Math.round(v) : null; // ignore implausible values (e.g. "$35.00")
}
const typeOf = (t) => (/\b(lot|land|acre|acres|development land|farm)\b/i.test(t) && !/\b(bed|bdrm|house|townhouse|apartment|apt|villa|cottage)\b/i.test(t) ? 'land' : 'house');

async function propertyAdsJa(fxRate) {
  const out = [];
  for (const parish of [1, 13, 2]) {
    let url = `https://www.propertyadsja.com/search.asp?SearchListingType=1&SearchParish=${parish}`;
    for (let page = 0; page < 6 && url; page++) {
      const h = await getText(url);
      for (const m of h.matchAll(/<a href="(https:\/\/www\.propertyadsja\.com\/[A-Z0-9]{3,6})"[^>]*title="([^"]+)"[\s\S]{0,1200}?<span>\s*((?:JMD|USD)\$[\d.,]+[KMB]?)\s*<\/span>/g)) {
        const title = decodeEntities(m[2]);
        if (!/for sale/i.test(title)) continue;
        const [what, where = ''] = title.split(/\s+For Sale\s+-\s+/i);
        out.push({ src: 'PropertyAdsJa', id: `pa:${m[1].slice(-6)}`, url: m[1], title: what.trim(), where: where.replace(/,\s*Jamaica$/i, '').trim(), price: moneyFrom(m[3], fxRate), priceText: m[3], type: typeOf(what) });
      }
      const next = /<a[^>]+href="([^"]*(?:search\.asp|[?&]page=\d+)[^"]*)"[^>]*>\s*(?:Next|&raquo;|»)/i.exec(h);
      url = next ? new URL(decodeEntities(next[1]), 'https://www.propertyadsja.com/search.asp').href : null;
    }
  }
  return out;
}

const MLS_PARISHES = ['St. Thomas', 'St. Catherine', 'Kingston & St. Andrew'];
const MLS_TYPES = [
  ['House', 'house', 40],
  ['Residential Lot', 'land', 40],
  ['Townhouse', 'house', 25],
  ['Apartment', 'house', 25],
];

function flipParishFirst(raw, fallbackParish) {
  const parts = String(raw || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (parts.length >= 2 && /kingston|st\.?\s*(?:andrew|thomas|catherine)/i.test(parts[0])) {
    return `${parts.slice(1).join(', ')}, ${parts[0]}`;
  }
  return parts.length ? parts.join(', ') : fallbackParish;
}

function parseMlsCards(html, parish, kind, fxRate, site) {
  const out = [];
  for (const c of html.split('property_list_colm').slice(1)) {
    if (/contract_badge[^>]*>[^<]*(?:under contract|sold|pending)/i.test(c)) continue;
    const u = site === 'cb'
      ? /href="(https:\/\/www\.cbjamaica\.com\/[^"]+?\/(MLS-\d+))"/i.exec(c)
      : /href="(https:\/\/www\.century21jm\.com\/[^"]+?\/(MLS-\d+))"/i.exec(c);
    if (!u) continue;
    const priceText = htmlToText(((site === 'cb'
      ? /class="price_text">([\s\S]*?)<\/span>/i
      : /class="property_list_price_title">([\s\S]*?)<\/h4>/i).exec(c) || [])[1] || '');
    const locRaw = htmlToText(((site === 'cb'
      ? /class="prop_title">([\s\S]*?)<\/span>/i
      : /class="prop_location_texts">([\s\S]*?)<\/span>/i).exec(c) || [])[1] || '');
    const subtype = htmlToText(((site === 'cb'
      ? /class="prop_type_text">([\s\S]*?)<\/h2>/i
      : /class="property_list_nature_title">([\s\S]*?)<\/h3>/i).exec(c) || [])[1] || '') || (kind === 'land' ? 'Residential Lot' : 'House');
    const desc = htmlToText((/<h2 class="prop_type_text">[\s\S]*?<\/h2>\s*<p>([\s\S]*?)<\/p>/i.exec(c) || [])[1] || '');
    const beds = (/(\d+)\s*<i[^>]*fa-bed/i.exec(c) || [])[1];
    const baths = (/(\d+)\s*<i[^>]*fa-bath/i.exec(c) || [])[1];
    const spec = [beds ? `${beds} Bed` : '', baths ? `${baths} Bath` : ''].filter(Boolean).join(', ');
    const where = flipParishFirst(locRaw, parish);
    const title = spec ? `${spec} ${subtype}` : subtype;
    const price = moneyFrom(priceText, fxRate);
    out.push({
      src: 'Jamaica MLS', id: `mls:${u[2]}`, url: u[1], title, desc, where,
      price, priceText: priceText || 'Price on request',
      type: kind === 'land' ? 'land' : typeOf(`${subtype} ${desc}`),
      parishHint: parish.includes('Kingston') ? 'St. Andrew' : parish,
    });
  }
  return out;
}

async function runMlsSite(site, fxRate) {
  const base = site === 'cb' ? 'https://www.cbjamaica.com/property-search' : 'https://www.century21jm.com/property-search';
  const jobs = MLS_PARISHES.flatMap((parish) => MLS_TYPES.map(([pt, kind, limit]) => ({ parish, pt, kind, limit })));
  const out = []; let i = 0; let ok = 0; let firstErr = null;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (i < jobs.length) {
      const { parish, pt, kind, limit } = jobs[i++];
      const url = `${base}?rent_sale=sale&parish=${encodeURIComponent(parish)}&property_type=${encodeURIComponent(pt)}&range=L&limit=${limit}`;
      try {
        const h = await getText(url, 25000);
        ok++;
        out.push(...parseMlsCards(h, parish, kind, fxRate, site));
      } catch (e) { if (!firstErr) firstErr = e; }
    }
  }));
  if (!ok && firstErr) throw firstErr;
  return out;
}

async function jamaicaMls(fxRate) {
  try {
    const items = await runMlsSite('cb', fxRate);
    if (items.length) return items;
  } catch (_) { /* fall back to Century 21 */ }
  return runMlsSite('c21', fxRate);
}

async function jamaicaRepo(fxRate) {
  const j = await getJSON('https://www.jamaicarepo.com/data/all-properties.json', 20000);
  const rows = Array.isArray(j) ? j : (j?.properties || []);
  const out = [];
  for (const x of rows) {
    const parish = String(x.parish || '').trim();
    if (!/kingston|st\.?\s*andrew|st\.?\s*thomas|st\.?\s*catherine/i.test(parish)) continue;
    if (/under contract|under offer|sold/i.test(x.status || '')) continue;
    const rawType = String(x.type || '').trim();
    if (/commercial|industrial|office/i.test(rawType) && !/residential|land|lot|apartment|house/i.test(rawType)) continue;
    const cur = String(x.currency || 'JMD').toUpperCase();
    const rawPrice = Number(x.price_raw);
    const price = Number.isFinite(rawPrice) && rawPrice > 0
      ? Math.round(cur === 'USD' ? rawPrice * (fxRate || 158) : rawPrice)
      : moneyFrom(x.price_text || '', fxRate);
    const cashOnly = /cash only/i.test(x.status || '');
    const lender = x.lender ? `${x.lender} Repo` : 'Bank Repo';
    const desc = String(x.description || '').trim();
    const isLand = /\b(lot|land)\b/i.test(rawType) || /^vacant land/i.test(desc);
    out.push({
      src: 'JamaicaRepo',
      id: `jr:${x.id || `${parish}:${x.address}`}`,
      url: new URL(x.page || '/property.html', 'https://www.jamaicarepo.com').href,
      title: `${rawType || 'Property'} (${lender}${cashOnly ? ' · Cash Only' : ''})`,
      desc,
      where: x.address ? `${x.address}, ${parish}` : parish,
      price: price && price >= 300000 ? price : null,
      priceText: x.price_text ? `${x.price_text} (${x.lender || 'Repo'})` : 'Private treaty',
      type: isLand ? 'land' : typeOf(`${rawType} ${desc}`),
      parishHint: parish,
      date: x.as_at || null,
    });
  }
  return out;
}

const GLEANER_CATS = ['559-sale-house-apts-corp-area', '571-sale-lots-res-comm-kgn', '562-sale-houses-apts-island', '574-sale-lots-res-comm-islan', '560-sale-houses-apts-st-cth', '572-sale-lots-res-comm-st-c'];
async function gleaner(fxRate) {
  const out = [];
  const res = await Promise.allSettled(GLEANER_CATS.map((c) => getText(`https://www.gleanerclassifieds.com/marketplace/category/550-real-estate-for-sale/${c}`)));
  if (res.every((r) => r.status === 'rejected')) {
    throw new Error(`Gleaner Classifieds: ${res[0].reason?.message || res[0].reason || 'failed'}`);
  }
  res.forEach((r, i) => {
    if (r.status !== 'fulfilled') return;
    for (const b of r.value.split('<div id="advert_').slice(1)) {
      const link = /<h4><a href="([^"]+)">([\s\S]*?)<\/a>/.exec(b); if (!link) continue;
      const title = htmlToText(link[2]); const desc = htmlToText((/class="description[^"]*">([\s\S]*?)<\/span>/.exec(b) || [])[1] || '');
      const priceRaw = htmlToText((/sr_ad_price">([\s\S]*?)<\/span>/.exec(b) || [])[1] || '');
      const date = (/datetime="([^"]+)"/.exec(b) || [])[1];
      const price = moneyFrom(priceRaw, fxRate) ?? moneyFrom(`${title} ${desc}`, fxRate);
      const cat = GLEANER_CATS[i];
      out.push({ src: 'Gleaner Classifieds', id: `gc:${(/_(\d+)$/.exec(link[1]) || [])[1] || link[1]}`, url: link[1], title, desc, where: '', price, priceText: priceRaw || '—',
        type: /lots/.test(cat) ? 'land' : typeOf(`${title} ${desc}`), parishHint: /corp-area|kgn/.test(cat) ? 'St. Andrew' : /st-c/.test(cat) ? 'St. Catherine' : null, date: date ? date.slice(0, 10) : null });
    }
  });
  return out;
}

export async function listings(fxRate) {
  const res = await Promise.allSettled([jamaicaMls(fxRate), propertyAdsJa(fxRate), jamaicaRepo(fxRate), gleaner(fxRate)]);
  const items = res.flatMap((x) => (x.status === 'fulfilled' ? x.value : []));
  const errors = res.filter((x) => x.status === 'rejected').map((x) => String(x.reason?.message || x.reason));
  if (!items.length) throw new Error(errors.join('; ') || 'No listings found');
  for (const it of items) {
    const parts = (it.where || '').split(',').map((s) => s.trim()).filter(Boolean);
    const parishPart = parts.slice(1).join(', ');
    const strict = PARISH_OF(parishPart) || (it.parishHint ? PARISH_OF(it.parishHint) : null);
    const hint = it.parishHint || (strict && strict[0]);
    // Priority: exact community in `where`, then `title`, then `where`/`title` Kingston zone (upgraded if `desc` names a community), then cleaned `desc`
    let loc = matchPlace(it.where || '', strict) || matchPlace(it.title || '', strict);
    if (!loc) {
      const zoneLoc = locate(`${it.where || ''} ${it.title || ''}`, hint, strict);
      const descPlace = it.desc ? matchPlace(stripProximity(it.desc), strict) : null;
      loc = descPlace || zoneLoc;
    }
    if (it.where && loc.precision !== 'community' && loc.precision !== 'zone') {
      // Pick the most informative non-lot, non-parish segment from `where` (e.g. "Belvedere", "Woodford", "Golden Spring")
      const candidate = parts.map(cleanStreetPart).find((seg) => seg.length >= 3 && !/^(?:strata\s+)?lots?\b|^apt\.?\b|^unit\b|^jamaica$|^kingston\s*(?:[\/&]|and)\s*st\.?\s*andrew$/i.test(seg) && !(PARISH_OF(seg) && seg.split(/\s+/).length <= 3));
      const cleanParish = (parishPart || hint || '').replace(/Kingston\s*(?:\/|&|and)\s*St\.?\s*Andrew/i, 'St. Andrew').replace(/,\s*Jamaica$/i, '').trim();
      if (candidate && cleanParish) {
        loc = { place: candidate, parish: (strict && strict[0]) || cleanParish, query: `${candidate}, ${cleanParish}, Jamaica`, precision: 'street', coords: lookupCoord(candidate, (strict && strict[0]) || cleanParish) };
      }
    }
    if (strict && !loc.parish) loc.parish = strict[0];
    Object.assign(it, { loc, preferred: PREFERRED.test(`${it.where} ${it.title} ${it.desc || ''}`) });
  }
  const seen = new Set();
  return { items: items.filter((x) => (seen.has(x.id) ? false : seen.add(x.id))), errors, fetched: new Date().toISOString() };
}

// ---------- Geocoding (OpenStreetMap Nominatim with query-cleanup fallback) + drive time (OSRM) ----------
const NOMINATIM_HEADERS = { 'User-Agent': 'JAEconPulse/1.4 (personal budgeting app)' };
async function nominatim(q) {
  const j = await getJSON(`https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=jm&q=${encodeURIComponent(q)}`, 20000, NOMINATIM_HEADERS);
  return j?.[0] ? [+j[0].lat, +j[0].lon] : null;
}
export async function geocode(q) {
  const direct = await nominatim(q);
  if (direct) return direct;
  // Simplify estate/phase/postal suffixes and retry once if the stripped query differs
  const parts = String(q || '').split(',').map((s) => s.trim());
  if (parts.length >= 2) {
    const simpler = cleanStreetPart(parts[0]).replace(/\b(?:Estate|Estates|Gardens|Heights|Manor|Village|Court|Close|Avenue|Ave|Drive|Dr|Road|Rd)\b/gi, '').replace(/\s+/g, ' ').trim();
    const parish = parts[1].replace(/Kingston\s*(?:\/|&|and)\s*St\.?\s*Andrew/i, 'St. Andrew').trim();
    const alt = simpler.length >= 3 ? `${simpler}, ${parish}, Jamaica` : null;
    if (alt && alt.toLowerCase() !== String(q).toLowerCase()) {
      await new Promise((r) => setTimeout(r, 1100));
      return nominatim(alt);
    }
  }
  return null;
}
export async function driveTimes(from, points) {
  // OSRM table: minutes from `from` to each point (free-flow). Batches of 90.
  const out = [];
  for (let i = 0; i < points.length; i += 90) {
    const batch = points.slice(i, i + 90);
    const coords = [from, ...batch].map(([la, lo]) => `${lo.toFixed(5)},${la.toFixed(5)}`).join(';');
    const j = await getJSON(`https://router.project-osrm.org/table/v1/driving/${coords}?sources=0&annotations=duration,distance`, 30000);
    batch.forEach((_, k) => out.push({ min: j.durations?.[0]?.[k + 1] != null ? j.durations[0][k + 1] / 60 : null, km: j.distances?.[0]?.[k + 1] != null ? j.distances[0][k + 1] / 1000 : null }));
  }
  return out;
}

// ---------- Analyst jobs (CaribbeanJobs) ----------
export async function analystJobs() {
  const jobs = []; const seen = new Set();
  for (let page = 1; page <= 3; page++) {
    const h = await getText(`https://www.caribbeanjobs.com/analyst-jobs?PerPage=100${page > 1 ? `&Page=${page}` : ''}`);
    const cards = h.split('class="module job-result').slice(1);
    for (const c of cards) {
      const t = /<h2[^>]*>\s*<a[^>]*href='([^']+)'[^>]*>([\s\S]*?)<\/a>/.exec(c); if (!t) continue;
      const title = htmlToText(t[2]); if (!/analyst/i.test(title)) continue;
      const id = (/-Job-(\d+)\.aspx/.exec(t[1]) || [])[1]; if (!id || seen.has(id)) continue; seen.add(id);
      const company = htmlToText((/itemprop="hiringOrganization"[^>]*>([\s\S]*?)<\/a>/.exec(c) || [])[1] || '');
      const locA = /class="location">\s*<a href="\/([^/"]+)\/[^"]*">([\s\S]*?)<\/a>/.exec(c);
      const updated = htmlToText((/class="updated-time">([\s\S]*?)<\/li>/.exec(c) || [])[1] || '').replace(/^Updated\s*/i, '');
      const salary = htmlToText((/class="salary">([\s\S]*?)<\/li>/.exec(c) || [])[1] || '');
      const desc = htmlToText((/itemprop="description"[^>]*>([\s\S]*?)<\/p>/.exec(c) || [])[1] || '');
      jobs.push({ id, title, company, country: locA ? locA[1].replace(/-/g, ' ') : '', location: locA ? htmlToText(locA[2]) : '', updated, salary, desc, url: `https://www.caribbeanjobs.com${t[1]}` });
    }
    if (!/[?&]Page=\d+/.test(h) || cards.length < 20) break;
  }
  if (!jobs.length) throw new Error('No analyst jobs parsed');
  return { jobs, fetched: new Date().toISOString() };
}
