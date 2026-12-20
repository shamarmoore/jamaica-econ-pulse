from pathlib import Path
from unittest import mock
import contextlib
import io
import json
import shutil
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
import car_scraper as cs  # noqa: E402

PAGE = (ROOT / 'tests' / 'fixtures' / 'jacars_listing.html').read_text(encoding='utf-8')


class JaCarsParserTests(unittest.TestCase):
    def setUp(self):
        self.by_id = {x.id: x for x in cs.parse_jacars(PAGE)}

    def test_parts_ads_are_dropped_and_the_rest_kept_in_page_order(self):
        self.assertEqual(list(self.by_id), ['jc:1000001', 'jc:1000002', 'jc:1000004', 'jc:1000005'])

    def test_a_listing_becomes_the_app_car_item_shape(self):
        self.assertEqual(self.by_id['jc:1000001'], cs.Listing(
            src='JaCars', id='jc:1000001', url='https://www.jacars.net/adv/1000001_honda-civic-1-5l-2019/',
            title='Honda Civic 1,5L 2019', price=3_250_000, year=2019, where='Kingston', posted='2 hours ago',
            model='civic', lhd=False, promoted=True))

    def test_left_hand_drive_is_read_from_the_description(self):
        self.assertTrue(self.by_id['jc:1000002'].lhd)
        self.assertFalse(self.by_id['jc:1000002'].promoted)

    def test_missing_or_foreign_prices_are_none(self):
        self.assertIsNone(self.by_id['jc:1000004'].price)
        self.assertIsNone(self.by_id['jc:1000005'].price)
        self.assertEqual(self.by_id['jc:1000004'].model, 'gt86')

    def test_seller_details_never_reach_the_output(self):
        self.assertNotIn('Seller', json.dumps([vars(x) for x in self.by_id.values()]))

    def test_a_page_without_listing_data_says_so(self):
        with self.assertRaisesRegex(ValueError, 'No __NEXT_DATA__'):
            cs.parse_jacars('<html><body><p>Just a moment...</p></body></html>')
        with self.assertRaisesRegex(ValueError, 'no adverts list'):
            cs.parse_jacars('<script id="__NEXT_DATA__" type="application/json">{"props": {}}</script>')

    def test_command_line_prints_json(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            cs.main(['parse', 'jacars', str(ROOT / 'tests' / 'fixtures' / 'jacars_listing.html')])
        rows = json.loads(out.getvalue())
        self.assertEqual([r['id'] for r in rows], list(self.by_id))
        self.assertEqual(rows[0]['price'], 3_250_000)


def response(url, html, status=200):
    return cs.HttpResponse(url=url, html_content=html, status=status)


class FakeSession:
    pages = {}
    fetched = []

    def __init__(self, **options):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def fetch(self, url):
        FakeSession.fetched.append(url)
        return FakeSession.pages[url]


CIVIC = 'https://www.jacars.net/cars/honda/civic/right-hand-drive---1/'
CARD = """
<article itemscope itemtype="https://schema.org/Product">
  <meta itemProp="name" content="Honda Civic 1,5L 2019">
  <article><span>VIP</span><span>Seller</span></article>
  <div itemProp="offers" itemscope itemtype="http://schema.org/Offer">
    <meta content="JMD" itemProp="priceCurrency">
    <meta itemProp="price" content="JA$3,250,000">
  </div>
  <p>2 hours ago<!-- --> <br>Kingston</p>
  <a href="/adv/1000001_honda-civic-1-5l-2019/" itemProp="url">Details</a>
</article>
"""


class JaCarsLayoutTests(unittest.TestCase):
    def test_relocated_json_still_takes_priority_over_cards(self):
        moved = PAGE.replace('"initialState"', '"anotherWrapper"')
        self.assertEqual(cs.parse_jacars(moved + CARD), cs.parse_jacars(PAGE))

    def test_missing_or_changed_scripts_fall_back_to_product_cards(self):
        expected = cs.parse_jacars(PAGE)[0]
        for script in ('', '<script id="__NEXT_DATA__">{"results":[]}</script>',
                       PAGE.replace('price_without_currency', 'new_price_field'),
                       '<script>self.__next_f.push([1,"broken)</script>'):
            with self.subTest(script=script), contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(cs.parse_jacars(script + CARD), [expected])

    def test_multiple_cards_do_not_share_prices_or_metadata(self):
        second = CARD.replace('1000001', '1000002').replace('JMD', 'USD').replace('VIP', '')
        third = CARD.replace('1000001', '1000003').replace('JA$3,250,000', '')
        with contextlib.redirect_stderr(io.StringIO()):
            rows = cs.parse_jacars(CARD + second + third)
            self.assertTrue(cs.listing_data(CARD + '<a href="?page=2">More</a>')['next_page'])
            self.assertFalse(cs.listing_data(CARD)['next_page'])
        self.assertEqual([x.price for x in rows], [3_250_000, None, None])
        self.assertFalse(rows[1].promoted)
        self.assertNotIn('Seller', str(rows))

    def test_rejects_incomplete_or_ambiguous_results(self):
        for page in (CARD + '<a href="/adv/2000002_other/">Another car</a>',
                     CARD + CARD.split('<p>')[0], CARD.replace('/adv/', 'https://example.org/adv/'),
                     CARD.replace('JA$3,250,000', '3,250,000 or 100,000 monthly'),
                     CARD.replace('itemProp="price"', 'itemProp="deposit"')):
            with self.subTest(page=page), self.assertRaises(ValueError):
                cs.parse_jacars(page)


class JaCarsRscParserTests(unittest.TestCase):
    def test_parses_nextjs_app_router_rsc_chunks(self):
        listing = {
            'next_page': 2,
            'fast_filters': ['x' * 7000],
            'adverts': [
                {'id': 2531657, 'title': 'Honda Civic 1,6L 2020', 'description': '', 'currency': 'JMD',
                 'price_without_currency': '2950000', 'published': '3 days ago',
                 'url': '/adv/2531657_honda-civic-1-6l-2020/', 'location': 'Kingston',
                 'ad_type': {'type': 'regular'}},
                {'id': 2531658, 'title': 'Toyota GT86 2,0L 2015', 'description': 'Clean RHD', 'currency': 'JMD',
                 'price_without_currency': '3800000', 'published': 'Yesterday',
                 'url': '/adv/2531658_toyota-gt86-2-0l-2015/', 'location': 'St. Catherine',
                 'ad_type': {'type': 'premium'}},
            ],
        }
        record = ['$', 'component', None, {'state': {'queries': [{'state': {'data': listing}}]}}]
        stream = '0:{"next_page":null}\n1a:' + json.dumps(record) + '\n'
        cut = stream.index('Honda') + 2
        html = ''.join(f'<script>self.__next_f.push([1,{json.dumps(chunk)}])</script>'
                       for chunk in (stream[:cut], stream[cut:]))
        self.assertEqual(cs.listing_data(html)['next_page'], 2)
        items = cs.parse_jacars(html)
        self.assertEqual([x.id for x in items], ['jc:2531657', 'jc:2531658'])
        self.assertEqual(items[0].price, 2_950_000)
        self.assertEqual(items[0].model, 'civic')
        self.assertEqual(items[1].model, 'gt86')
        self.assertTrue(items[1].promoted)

    def test_invalid_streamed_adverts_are_rejected(self):
        for payload in ('1a:{"adverts":[{}]}', '1a:{"adverts":[{"id":1}'):
            with self.assertRaises(ValueError):
                cs.parse_jacars(f'<script>self.__next_f.push([1,{json.dumps(payload)}])</script>')


class JaCarsFetchTests(unittest.TestCase):
    def setUp(self):
        FakeSession.fetched = []
        patches = [mock.patch.object(cs, 'PlainHttpSession', FakeSession), mock.patch.object(cs.time, 'sleep')]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)
        self.snapshot = Path(tempfile.mkdtemp()) / 'cars.json'
        self.addCleanup(shutil.rmtree, self.snapshot.parent)

    def run_fetch(self):
        cs.main(['fetch', 'jacars', '--model', 'civic', '--output', str(self.snapshot)])

    def test_pages_are_followed_until_the_last_and_only_the_searched_model_is_kept(self):
        FakeSession.pages = {
            CIVIC: response(CIVIC, PAGE.replace('"next_page":null', '"next_page":2')),
            CIVIC + '?page=2': response(CIVIC + '?page=2', PAGE.replace('10000', '20000')),
        }
        self.run_fetch()
        snapshot = json.loads(self.snapshot.read_text(encoding='utf-8'))
        self.assertEqual(FakeSession.fetched, [CIVIC, CIVIC + '?page=2'])
        self.assertEqual([x['id'] for x in snapshot['items']],
                         ['jc:1000001', 'jc:1000002', 'jc:1000005', 'jc:2000001', 'jc:2000002', 'jc:2000005'])
        self.assertEqual(snapshot['source'], 'JaCars')
        self.assertTrue(all(len(x['date']) == 10 for x in snapshot['items']), 'every fixture wording becomes a date')

    def test_posted_wording_becomes_a_calendar_date(self):
        now = cs.datetime(2026, 11, 16, 9, tzinfo=cs.JAMAICA)
        cases = {'2 hours ago': '2026-11-16', 'Just now': '2026-11-16', 'yesterday': '2026-11-15',
                 '3 days ago': '2026-11-13', 'a week ago': '2026-11-09', '12 November': None}
        self.assertEqual({k: cs.posted_date(k, now) for k in cases}, cases)

    def test_a_blocked_or_challenged_run_keeps_the_last_snapshot(self):
        self.snapshot.write_text('previous', encoding='utf-8')
        for blocked in (response(CIVIC, 'Forbidden', status=403),
                        response(CIVIC, '<html><p>Just a moment...</p></html>'),
                        response('https://www.jacars.net/login/', PAGE)):
            FakeSession.pages = {CIVIC: blocked}
            with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
                self.run_fetch()
            self.assertEqual(self.snapshot.read_text(encoding='utf-8'), 'previous')
        self.assertEqual(list(self.snapshot.parent.iterdir()), [self.snapshot])

    def test_no_matches_keeps_the_last_snapshot(self):
        self.snapshot.write_text('previous', encoding='utf-8')
        FakeSession.pages = {CIVIC: response(CIVIC, PAGE.replace('Civic', 'Accord'))}
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
            self.run_fetch()
        self.assertEqual(self.snapshot.read_text(encoding='utf-8'), 'previous')

    def test_a_failed_second_search_keeps_the_last_snapshot(self):
        self.snapshot.write_text('previous', encoding='utf-8')
        gt86 = 'https://www.jacars.net/cars/toyota/gt86/right-hand-drive---1/'
        FakeSession.pages = {CIVIC: response(CIVIC, PAGE), gt86: response(gt86, 'Unavailable', 503)}
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
            cs.main(['fetch', 'jacars', '--output', str(self.snapshot)])
        self.assertEqual(self.snapshot.read_text(encoding='utf-8'), 'previous')


if __name__ == '__main__':
    unittest.main()
