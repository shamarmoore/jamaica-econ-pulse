"""Which company an announcement is about: the same answer in every run, and a bare "JSE" is the exchange."""
import os, subprocess, sys, unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, 'scripts'))
import insiders as INS

FIND = "import sys; sys.path.insert(0, 'scripts'); import insiders as INS; print(INS.find_sym(sys.argv[1], sys.argv[2]))"
SEEDS = range(1, 7)


def find_with_seed(seed, title, text=''):
    """find_sym in a fresh process, so the string-hash seed (and with it any set order) differs per call."""
    env = {**os.environ, 'PYTHONHASHSEED': str(seed), 'PYTHONUTF8': '1'}
    return subprocess.run([sys.executable, '-c', FIND, title, text], cwd=ROOT, env=env, capture_output=True, text=True).stdout.strip()


class TestFindSym(unittest.TestCase):
    def test_the_first_symbol_mentioned_wins_in_every_run(self):
        got = {find_with_seed(s, 'Trading notice', 'NCBFG, TJH, CAR, CCC and WISYNCO shares traded today.') for s in SEEDS}
        self.assertEqual(got, {'NCBFG'})

    def test_two_listings_of_one_company_resolve_the_same_way_in_every_run(self):
        got = {find_with_seed(s, 'First Rock Real Estate Investments Limited (FIRSTROCK) - Dividend Consideration') for s in SEEDS}
        self.assertEqual(got, {'FIRSTROCKJMD'})

    def test_a_bare_jse_is_the_exchange_not_its_shares(self):
        self.assertIsNone(INS.find_sym('Test your investment appetite', 'Enter the JSE Virtual Stock Market Game and win prizes.'))
        self.assertEqual(INS.find_sym('Scotia Group Jamaica Limited, Dividend Payment',
                                      'SGJ advises that a Dividend Payment will be considered. JSE Dividend Pre-advice Letter'), 'SGJ')


if __name__ == '__main__':
    unittest.main()
