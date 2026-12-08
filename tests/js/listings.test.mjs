import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseGleanerHomes, parseMlsCards, locate, pickPlace, directionsUrl, driveTimes, BAKERY } from '../../www/js/homes.js';
import { priceOrder, listedAgo } from '../../www/js/util.js';

test('Gleaner house ads: North Coast skipped, parish taken from the category, price from the text', () => {
  const ads = parseGleanerHomes(readFileSync(new URL('../fixtures/gleaner_real_estate.html', import.meta.url), 'utf8'), 157);
  assert.deepEqual(ads.map((a) => a.id), ['gc:63712', 'gc:63707', 'gc:63692', 'gc:63677']);
  assert.deepEqual(ads.map((a) => a.parishHint), ['St. Andrew', 'St. Andrew', 'St. Andrew', 'St. Catherine']);
  assert.equal(ads[0].price, 36000000);
  assert.match(ads[0].title, /^Large one bedroom/, 'an ad with no heading is titled from its text');
  assert.equal(locate(ads[3]).place, 'Greater Portmore');
});

test('a community with a checked map point needs no lookup', () => {
  const loc = locate({ where: 'Bull Bay, St. Thomas', title: '3 bed house' });
  assert.equal(loc.place, 'Bull Bay');
  assert.equal(loc.precision, 'community');
  assert.equal(loc.query, null);
  assert.equal(loc.coords.length, 2);
  assert.equal(locate({ where: 'Marverley, St. Andrew', title: 'House' }).place, 'Maverley');
});

test('a street in the ad is looked up, starting from the postal zone', () => {
  const zone = locate({ where: 'Kingston 10, Kingston & St. Andrew', title: 'Apartment' });
  assert.equal(zone.precision, 'zone');
  const loc = locate({ where: 'Strata Lot 68, Apt. 803, 20 South Avenue, Kingston 10, St. Andrew', title: 'Apartment' });
  assert.equal(loc.street, 'South Avenue');
  assert.equal(loc.query, 'South Avenue, St. Andrew, Jamaica');
  assert.deepEqual(loc.coords, zone.coords);
});

test('an ad that only names a parish gets no map point', () => {
  const loc = locate({ where: 'St. Catherine', title: 'House for sale' });
  assert.equal(loc.precision, 'parish');
  assert.equal(loc.coords, null);
  assert.equal(locate({ where: '', title: 'Lovely home', desc: 'Close to Portmore Mall' }).precision, 'parish', '"close to" is not "in"');
});

test('a lookup is kept only when it is a place near the expected point, or in the right parish', () => {
  const q = 'Hope Pastures, St. Andrew, Jamaica'; const near = [18.0, -76.8];
  const r = (cls, lat, lon, name) => ({ class: cls, lat: String(lat), lon: String(lon), display_name: name });
  assert.equal(pickPlace([r('place', 18.2, -76.8, 'Hope Pastures, Saint Andrew, Jamaica')], q, near), null, '22 km away');
  assert.equal(pickPlace([r('amenity', 18.001, -76.8, 'A shop, Saint Andrew, Jamaica')], q, near), null, 'a shop is not a place');
  assert.deepEqual(pickPlace([r('amenity', 18.001, -76.8, 'A shop'), r('highway', 18.01, -76.79, 'Hope Pastures Drive, Saint Andrew')], q, near), [18.01, -76.79]);
  assert.deepEqual(pickPlace([r('place', 18.03, -76.75, 'Hope Pastures, Saint Andrew, Jamaica')], q, null), [18.03, -76.75]);
  assert.equal(pickPlace([r('place', 17.99, -76.95, 'Hope Pastures, Saint Catherine, Jamaica')], q, null), null);
});

test('directions go to National Bakery by its Google place, or to a typed work address', () => {
  const u = new URL(directionsUrl([18.0123456, -76.7654321]));
  assert.equal(u.origin + u.pathname, 'https://www.google.com/maps/dir/');
  assert.equal(u.searchParams.get('api'), '1');
  assert.equal(u.searchParams.get('origin'), '18.01235,-76.76543');
  assert.equal(u.searchParams.get('destination'), BAKERY.address);
  assert.equal(u.searchParams.get('destination_place_id'), BAKERY.placeId);
  assert.equal(u.searchParams.get('travelmode'), 'driving');
  const w = new URL(directionsUrl('Bushy Park, St. Catherine, Jamaica', 'Digicel, 14 Ocean Boulevard, Kingston'));
  assert.equal(w.searchParams.get('origin'), 'Bushy Park, St. Catherine, Jamaica');
  assert.equal(w.searchParams.get('destination'), 'Digicel, 14 Ocean Boulevard, Kingston');
  assert.equal(w.searchParams.has('destination_place_id'), false);
});

test('price sorting puts ads without a price last, both ways', () => {
  const ads = [{ price: 5 }, { price: null }, { price: 2 }, { price: 9 }, {}];
  assert.deepEqual([...ads].sort(priceOrder(1)).map((a) => a.price), [2, 5, 9, null, undefined]);
  assert.deepEqual([...ads].sort(priceOrder(-1)).map((a) => a.price), [9, 5, 2, null, undefined]);
});

test('MLS homes under offer or under contract are left out', () => {
  const ads = parseMlsCards(readFileSync(new URL('../fixtures/cb_search.html', import.meta.url), 'utf8'), 'St. Catherine', 'house', 157, 'cb');
  assert.deepEqual(ads.map((a) => a.id), ['mls:MLS-104696'], 'the fixture holds one Under Offer, one Under Contract and one open card');
});

test('listing age reads in calendar days, from the ad or from when the app first saw it', () => {
  const now = new Date(2026, 11, 7, 23, 0).getTime();
  assert.equal(listedAgo('2026-12-07', 0, now), 'posted today', 'still today at 11 pm');
  assert.equal(listedAgo('2026-12-06 00:00:00.0', 0, now), 'posted yesterday');
  assert.equal(listedAgo('2026-12-01', 0, now), 'posted 6 days ago');
  assert.equal(listedAgo('2026-11-09', 0, now), 'posted 4 weeks ago');
  assert.equal(listedAgo('2026-06-30', 0, now), 'posted 5 months ago');
  assert.equal(listedAgo('2026-12-09', 0, now), 'posted today', 'a date ahead of the clock is not negative');
  assert.equal(listedAgo(null, new Date(2026, 11, 5, 9).getTime(), now), 'first seen 2 days ago');
  assert.equal(listedAgo('soon', new Date(2026, 11, 5, 9).getTime(), now), 'first seen 2 days ago', 'an unreadable date falls back');
  assert.equal(listedAgo(null, 1, now), '', 'already listed when tracking began: age unknown');
  assert.equal(listedAgo(null, undefined, now), '');
});

test('drive time is the trip from the home to work, the way the directions link runs', async () => {
  // fake OSRM table: a trip from coordinate i to coordinate j takes 10i + j minutes, so the two directions differ
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = new URL(url); const n = u.pathname.split(';').length;
    const pick = (k) => (u.searchParams.get(k) ?? [...Array(n).keys()].join(';')).split(';').map(Number);
    const durations = pick('sources').map((i) => pick('destinations').map((j) => 60 * (10 * i + j)));
    return new Response(JSON.stringify({ durations, distances: durations }));
  };
  try {
    const r = await driveTimes(BAKERY.coords, [[17.9718, -76.8738], [17.8736, -76.5621]]);
    assert.deepEqual(r.map((x) => x.min), [10, 20]);
  } finally { globalThis.fetch = real; }
});
