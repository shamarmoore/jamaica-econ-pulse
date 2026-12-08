// Home buying: NHT + co-applicant financing maths, property listing scrapers, and commute estimates.
// Rules and limits are defaults the user can edit in the app (NHT changes them from time to time).
import { getText, getJSON, htmlToText } from './util.js';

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

export const BAKERY = { name: 'National Bakery', address: 'National Baking Company, 43 Half Way Tree Road, Kingston', coords: [18.0015, -76.7921], placeId: 'ChIJY48TV7s_244RQDdUHMDjL4I' };
export function directionsUrl(from, to = BAKERY) {
  const dest = typeof to === 'string' ? { address: to } : to;
  const q = new URLSearchParams({ api: '1', origin: Array.isArray(from) ? from.map((n) => n.toFixed(5)).join(',') : from, destination: dest.address, travelmode: 'driving' });
  if (dest.placeId) q.set('destination_place_id', dest.placeId);
  return `https://www.google.com/maps/dir/?${q}`;
}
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
    'Cross Roads', 'Kencot', 'Maverley', 'Glendale', 'Cooreville Gardens', 'Seaview Gardens', 'Waterhouse',
    'Olympic Gardens', 'Tower Hill', 'Six Miles', 'Waltham Park', 'Hagley Park', 'Cassia Park',
    'Maxfield Park', 'Whitfield Town', 'Hope Road', 'Old Hope Road', 'Grants Pen',
  ],
  Kingston: [
    'Rockfort', 'Port Royal', 'Rae Town', 'Allman Town', 'Franklyn Town', 'Vineyard Town', 'Downtown Kingston',
    'Rollington Town', 'Norman Gardens', 'Bournemouth', 'Trench Town', 'Jones Town', 'Denham Town', 'Ocean Boulevard', 'Waterfront',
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
  'East Prospect': [17.8704, -76.3490], Prospect: [17.8704, -76.3490], Pamphret: [17.8765, -76.5120],
  Easington: [17.9216, -76.5894], Bowden: [17.8835, -76.3220], Phillipsfield: [17.9025, -76.3051],
  // St. Catherine
  Portmore: [17.9718, -76.8738], 'Greater Portmore': [17.9415, -76.9065], Braeton: [17.9550, -76.8941],
  'Naggo Head': [17.9611, -76.8909], Portsmouth: [17.9799, -76.8642], Hellshire: [17.9045, -76.9065],
  Waterford: [17.9810, -76.8755], Bridgeport: [17.9595, -76.8685], Edgewater: [17.9690, -76.8605],
  'Gregory Park': [17.9915, -76.8750], 'Independence City': [17.9845, -76.8885], Cumberland: [17.9895, -76.8895],
  'Portmore Pines': [17.9615, -76.8795], 'Caribbean Estates': [17.9571, -76.9159],
  'Phoenix Park': [17.9541, -76.9287], Caymanas: [18.0170, -76.9015], 'Spanish Town': [17.9957, -76.9541],
  'Ensom City': [18.0083, -76.9603], 'Ensom Pen': [18.0083, -76.9603], Keystone: [18.0192, -76.9346],
  'Hamilton Gardens': [18.0017, -76.8834], 'Twickenham Park': [18.0005, -76.9315],
  'Twickenham Heights': [18.0005, -76.9315], 'Union Estate': [18.0020, -76.9250], 'Villa Palm': [17.9838, -76.9407],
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
  'Belvedere|St. Andrew': [18.1237, -76.8514], 'Grants Pen|St. Thomas': [17.9065, -76.6273],
  'Grants Pen|St. Andrew': [18.0390, -76.7905],
  // St. Thomas (OpenStreetMap, checked 2026-12-06)
  'Cambridge Hill': [17.9387, -76.6237], 'Spring Garden': [17.9262, -76.4232], 'Font Hill': [17.9435, -76.5143],
  Heartease: [17.9039, -76.5806], 'Leith Hall': [17.8746, -76.3394], Retreat: [17.8739, -76.3672],
  Lloyds: [17.9014, -76.5496], 'Hampton Court': [17.8965, -76.2713], 'Pear Tree River': [17.9187, -76.3204],
  'Danvers Pen': [17.9346, -76.4780], Norris: [17.9157, -76.5792], 'Sunning Hill': [17.9505, -76.3828],
  'Airy Castle': [17.9197, -76.3448], Dalvey: [17.9153, -76.2172], Hordley: [17.9482, -76.2665],
  'Belvedere|St. Thomas': [17.8753, -76.4353], 'Barking Lodge': [17.8953, -76.2819], Pera: [17.8862, -76.2895],
  'Spring Bank': [17.9632, -76.3299],
  // St. Andrew (OpenStreetMap, checked 2026-12-06)
  'Rest Haven': [17.9459, -76.6872], 'Brandon Hill': [18.1489, -76.8117], 'Mount Airy': [18.1217, -76.7785],
  Padmore: [18.0834, -76.8438], Bellevue: [18.0180, -76.6826], 'Jacks Hill': [18.0500, -76.7566],
  Millsborough: [18.0320, -76.7649], 'Beverly Hills': [18.0092, -76.7662], 'Billy Dunn': [18.0385, -76.7703],
  Acadia: [18.0357, -76.7842], Birdsucker: [18.0357, -76.7739], Drumblair: [18.0265, -76.7892],
  'Eastwood Park': [18.0127, -76.7990], Newcastle: [18.0730, -76.7129], 'Content Gap': [18.0447, -76.6877],
  Kintyre: [18.0105, -76.7389], 'August Town': [17.9891, -76.7369], Molynes: [18.0226, -76.8177],
  'Washington Gardens': [18.0202, -76.8418], 'Patrick City': [18.0326, -76.8373], 'Pembroke Hall': [18.0304, -76.8279],
  Queensborough: [18.0405, -76.8231], 'Cassava Piece': [18.0452, -76.7968], Whitehall: [18.0394, -76.8061],
  'Sterling Castle': [18.0601, -76.8376], 'Chancery Hall': [18.0556, -76.8170], 'Swain Spring': [18.0661, -76.8406],
  Waterloo: [18.0274, -76.7914], 'Mannings Hill': [18.0829, -76.8130], 'Smokey Vale': [18.0636, -76.8141],
  Shortwood: [18.0523, -76.7786], Belmont: [18.1450, -76.8431], 'Graham Heights': [18.0382, -76.7752],
  'Plantation Heights': [18.0399, -76.8569], Hughenden: [18.0324, -76.8167], 'Mountain View': [17.9851, -76.7652],
  'Elletson Road': [17.9794, -76.7781], 'Cross Roads': [17.9935, -76.7877], Kencot: [18.0024, -76.7957],
  'Cooreville Gardens': [18.0229, -76.8476], 'Seaview Gardens': [18.0037, -76.8411], Waterhouse: [18.0302, -76.8439],
  'Waltham Park': [18.0020, -76.8179], 'Hagley Park': [18.0013, -76.8204], 'Cassia Park': [18.0236, -76.8055],
  'Maxfield Park': [17.9993, -76.8089], 'Whitfield Town': [17.9909, -76.8099], 'Hope Road': [18.0168, -76.7854],
  'Old Hope Road': [18.0112, -76.7711], Maverley: [18.0261, -76.8277], Glendale: [18.0291, -76.8245],
  // Kingston (OpenStreetMap, checked 2026-12-06)
  'Denham Town': [17.9800, -76.8001], 'Norman Gardens': [17.9784, -76.7598],
  // St. Catherine (OpenStreetMap, checked 2026-12-06)
  Daytona: [17.9530, -76.9182], Westchester: [17.9744, -76.8749], Garveymeade: [17.9689, -76.8767],
  Silverstone: [17.9639, -76.8991], Newland: [17.9669, -76.8890], 'Central Village': [17.9985, -76.9162],
  'Eltham Park': [18.0248, -76.9641], 'Eltham View': [18.0167, -76.9642], Eltham: [18.0167, -76.9642],
  Greendale: [18.0015, -76.9456], Sydenham: [17.9825, -76.9906], Lauriston: [18.0057, -76.9487],
  'Horizon Park': [17.9853, -76.9772], 'St. Jago': [18.0388, -76.9441], 'Cedar Manor': [17.9861, -76.8846],
  Ferry: [18.0253, -76.8757], Innswood: [17.9961, -76.9945], Willowdene: [17.9946, -76.9816],
  'New Harbour Village': [17.9300, -77.1047], 'Marlie Mount': [17.9452, -77.1019], 'Marlie Acres': [17.9436, -77.1052],
  Colbeck: [17.9914, -77.1222], Gutters: [17.9477, -77.0686], 'Lluidas Vale': [18.1292, -77.1458],
  'Guys Hill': [18.2472, -76.9968], 'Kitson Town': [18.0179, -77.0548], Shenton: [18.1160, -77.0026],
  'Above Rocks': [18.1078, -76.8755], Riversdale: [18.1646, -76.9653], Troja: [18.2055, -76.9240],
  Treadways: [18.1749, -77.0385], 'Harkers Hall': [18.1437, -76.9156], 'Christian Gardens': [17.9981, -76.8920],
  'Christian Pen': [17.9974, -76.8880],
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
  [/\bmarverley\b/gi, 'Maverley'],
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
function matchZone(text) {
  const k = /\bkingston\s*(\d{1,2})\b/i.exec(normalizeLocText(text));
  const z = k && `Kingston ${+k[1]}`;
  return z && KNOWN_COORDS[z] ? { place: z, parish: 'Kingston/St. Andrew', query: null, precision: 'zone', coords: KNOWN_COORDS[z] } : null;
}
// "Lot 6B Old Stony Hill Road" -> "Old Stony Hill Road". House numbers are dropped: OpenStreetMap matches them on other roads.
const STREET_RE = /\b\d+[A-Za-z]?\s+((?:[A-Z][a-z']+\s+){1,3}(?:Avenue|Ave|Road|Rd|Drive|Dr|Boulevard|Blvd|Street|Lane|Close|Crescent|Way|Terrace|Path|Court|Circle|Mews))\b/;
export function locate(it) {
  const parts = (it.where || '').split(',').map((s) => s.trim()).filter(Boolean);
  const parishPart = parts.slice(1).join(', ');
  const strict = PARISH_OF(parishPart) || (it.parishHint ? PARISH_OF(it.parishHint) : null);
  const hint = it.parishHint || (strict && strict[0]);
  const all = `${it.where || ''} ${it.title || ''} ${it.desc || ''}`;
  const zone = matchZone(all);
  let loc = matchPlace(it.where || '', strict) || matchPlace(it.title || '', strict) || (it.desc ? matchPlace(stripProximity(it.desc), strict) : null) || zone;
  if (!loc && it.where) {
    // Pick the most informative non-lot, non-parish segment from `where` (e.g. "Belvedere", "Woodford", "Golden Spring")
    const candidate = parts.map(cleanStreetPart).find((seg) => seg.length >= 3 && !/^(?:strata\s+)?lots?\b|^apt\.?\b|^unit\b|^jamaica$|^kingston\s*(?:[\/&]|and)\s*st\.?\s*andrew$/i.test(seg) && !(PARISH_OF(seg) && seg.split(/\s+/).length <= 3));
    const cleanParish = (parishPart || hint || '').replace(/Kingston\s*(?:\/|&|and)\s*St\.?\s*Andrew/i, 'St. Andrew').replace(/,\s*Jamaica$/i, '').trim();
    if (candidate && cleanParish) loc = { place: candidate, parish: (strict && strict[0]) || cleanParish, query: `${candidate}, ${cleanParish}, Jamaica`, precision: 'street', coords: null };
  }
  if (!loc) {
    const parish = hint || (PARISH_RE.find(([, re]) => re.test(normalizeLocText(all))) || [])[0];
    loc = { place: parish || null, parish: parish || null, query: null, precision: parish ? 'parish' : 'none', coords: null };
  }
  if (loc.precision === 'community' && loc.coords) loc.query = null; // a stored, checked point needs no lookup
  if (!loc.coords && zone) loc.coords = zone.coords; // unmapped community: start from its postal zone
  const street = (STREET_RE.exec(it.where || '') || STREET_RE.exec(it.desc || '') || [])[1];
  const qParish = PARISH_OF(loc.parish || '')?.[0];
  if (street && loc.coords && qParish) Object.assign(loc, { query: `${street}, ${qParish}, Jamaica`, street });
  if (strict && !loc.parish) loc.parish = strict[0];
  return loc;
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

export function parseMlsCards(html, parish, kind, fxRate, site) {
  const out = [];
  for (const c of html.split('property_list_colm').slice(1)) {
    if (/contract_badge[^>]*>[^<]*(?:under (?:contract|offer)|sold|pending)/i.test(c)) continue; // keep only homes still open to offers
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
    });
  }
  return out;
}

// The parent "real estate for sale" page lists every sub-category; each ad's footer names its own.
export function parseGleanerHomes(html, fxRate) {
  const out = [];
  for (const b of String(html).split('<div id="advert_').slice(1)) {
    const link = /<h4><a href="([^"]+)">([\s\S]*?)<\/a>/.exec(b); if (!link) continue;
    const cat = htmlToText((/class="time-stamp">([^<|]*)/.exec(b) || [])[1] || '');
    if (/N\.?\s*CST/i.test(cat)) continue; // North Coast is outside the three parishes this list covers
    const head = htmlToText(link[2]); const desc = htmlToText((/class="description[^"]*">([\s\S]*?)<\/span>/.exec(b) || [])[1] || '');
    const priceRaw = htmlToText((/sr_ad_price">([\s\S]*?)<\/span>/.exec(b) || [])[1] || '');
    const date = (/datetime="([^"]+)"/.exec(b) || [])[1];
    out.push({ src: 'Gleaner Classifieds', id: `gc:${(/_(\d+)$/.exec(link[1]) || [])[1] || link[1]}`, url: link[1], title: head || desc.slice(0, 70) || 'Property for sale', desc, where: '',
      price: moneyFrom(priceRaw, fxRate) ?? moneyFrom(`${head} ${desc}`, fxRate), priceText: priceRaw || '—',
      type: /\bLOTS?\b/i.test(cat) ? 'land' : typeOf(`${head} ${desc}`), parishHint: /CORP|KGN/i.test(cat) ? 'St. Andrew' : /ST\.?\s*C/i.test(cat) ? 'St. Catherine' : null, date: date ? date.slice(0, 10) : null });
  }
  return out;
}
const gleaner = async (fxRate) => parseGleanerHomes(await getText('https://www.gleanerclassifieds.com/marketplace/category/550-real-estate-for-sale'), fxRate);

export async function listings(fxRate) {
  const res = await Promise.allSettled([jamaicaMls(fxRate), jamaicaRepo(fxRate), gleaner(fxRate)]);
  const items = res.flatMap((x) => (x.status === 'fulfilled' ? x.value : []));
  const errors = res.filter((x) => x.status === 'rejected').map((x) => String(x.reason?.message || x.reason));
  if (!items.length) throw new Error(errors.join('; ') || 'No listings found');
  for (const it of items) Object.assign(it, { loc: locate(it), preferred: PREFERRED.test(`${it.where} ${it.title} ${it.desc || ''}`) });
  const seen = new Set();
  return { items: items.filter((x) => (seen.has(x.id) ? false : seen.add(x.id))), errors, fetched: new Date().toISOString() };
}

// ---------- Geocoding (OpenStreetMap Nominatim with query-cleanup fallback) + drive time (OSRM) ----------
const NOMINATIM_HEADERS = { 'User-Agent': 'JAEconPulse/1.4 (personal budgeting app)' };
export const km = (a, b) => { const r = Math.PI / 180; const h = Math.sin((b[0] - a[0]) * r / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin((b[1] - a[1]) * r / 2) ** 2; return 12742 * Math.asin(Math.sqrt(h)); };
// OpenStreetMap often answers with a shop, an office or a same-named road in another parish ("43 Half Way Tree Road"
// came back as 43 Molynes Road), so take only a place, estate or street near the listing, or in the query's parish.
export function pickPlace(results, q, near) {
  const want = (PARISH_OF(q) || []).map((p) => p.replace('St.', 'Saint'));
  const hit = (results || []).find((r) => /^(place|boundary|landuse|highway)$/.test(r.class)
    && (near ? km(near, [+r.lat, +r.lon]) <= 5 : !want.length || want.some((p) => String(r.display_name).includes(p))));
  return hit ? [+hit.lat, +hit.lon] : null;
}
async function nominatim(q, near) {
  return pickPlace(await getJSON(`https://nominatim.openstreetmap.org/search?format=json&limit=5&countrycodes=jm&q=${encodeURIComponent(q)}`, 20000, NOMINATIM_HEADERS), q, near);
}
export async function geocode(q, near = null) {
  const direct = await nominatim(q, near);
  if (direct) return direct;
  // Simplify estate/phase/postal suffixes and retry once if the stripped query differs
  const parts = String(q || '').split(',').map((s) => s.trim());
  if (parts.length >= 2) {
    const simpler = cleanStreetPart(parts[0]).replace(/\b(?:Estate|Estates|Gardens|Heights|Manor|Village|Court|Close|Avenue|Ave|Drive|Dr|Road|Rd)\b/gi, '').replace(/\s+/g, ' ').trim();
    const parish = parts[1].replace(/Kingston\s*(?:\/|&|and)\s*St\.?\s*Andrew/i, 'St. Andrew').trim();
    const alt = simpler.length >= 3 ? `${simpler}, ${parish}, Jamaica` : null;
    if (alt && alt.toLowerCase() !== String(q).toLowerCase()) {
      await new Promise((r) => setTimeout(r, 1100));
      return nominatim(alt, near);
    }
  }
  return null;
}
export async function driveTimes(work, points) {
  // OSRM table: minutes from each point to `work` (free-flow), the way the commute and the directions link run. Batches of 90.
  const out = [];
  for (let i = 0; i < points.length; i += 90) {
    const batch = points.slice(i, i + 90);
    const coords = [work, ...batch].map(([la, lo]) => `${lo.toFixed(5)},${la.toFixed(5)}`).join(';');
    const j = await getJSON(`https://router.project-osrm.org/table/v1/driving/${coords}?destinations=0&annotations=duration,distance`, 30000);
    batch.forEach((_, k) => out.push({ min: j.durations?.[k + 1]?.[0] != null ? j.durations[k + 1][0] / 60 : null, km: j.distances?.[k + 1]?.[0] != null ? j.distances[k + 1][0] / 1000 : null }));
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
