"""The back-test report: returns by year, and whether the gain survives without its 3 biggest winners."""
import json, os, sys, tempfile, unittest
from unittest import mock

import numpy as np
import pandas as pd

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, 'scripts'))
import edge_v2
import test_registry

IDX = pd.bdate_range('2024-01-01', '2026-12-31')
QUARTERS = ['2024-01-02', '2024-04-02', '2024-07-02', '2024-10-01', '2025-01-02', '2025-04-01', '2025-07-01', '2025-10-01']


def sim_of(per_by_year, mkt=0.0):
    """One sequence of 3-month periods, each holding the same stocks with that year's returns, against a flat market."""
    rows = []
    for d in QUARTERS:
        p = per_by_year[d[:4]]
        rows.append({'t': IDX.get_loc(pd.Timestamp(d)), 'seq': 0, 'ret': float(np.mean(list(p.values()))), 'mkt': mkt, 'per': p})
    return pd.DataFrame(rows)


class TestRobust(unittest.TestCase):
    def test_two_winners_carrying_the_gain_fail_the_check(self):
        sim = sim_of({'2024': {'A': 0.30, 'B': 0.25, 'C': 0.0, 'D': -0.02, 'E': -0.02},
                      '2025': {'A': 0.20, 'B': 0.20, 'C': -0.01, 'D': -0.03, 'E': -0.03}})
        r = edge_v2.robust(sim, IDX, 63)
        self.assertEqual(r['top3'], ['A', 'B', 'C'])
        self.assertEqual(sorted(r['byYear']), ['2024', '2025'])
        self.assertGreater(r['byYear']['2024']['ret'], 40)
        self.assertEqual(r['byYear']['2024']['periods'], 4)
        self.assertLess(r['annNetWithoutTop3'], 0)
        self.assertLess(r['byYearWithoutTop3']['2025'], 0)
        self.assertIs(r['everyYearWithoutTop3'], False)

    def test_a_gain_spread_over_many_stocks_passes(self):
        p = {'A': 0.30, 'B': 0.05, 'C': 0.04, 'D': 0.03, 'E': 0.03}
        r = edge_v2.robust(sim_of({'2024': p, '2025': p}), IDX, 63)
        self.assertGreater(r['annNetWithoutTop3'], 0)
        self.assertIs(r['everyYearWithoutTop3'], True)

    def test_a_period_holding_only_the_top3_counts_as_the_market(self):
        p = {'A': 0.30, 'B': 0.20, 'C': 0.10}
        r = edge_v2.robust(sim_of({'2024': p, '2025': p}, mkt=0.02), IDX, 63)
        self.assertAlmostEqual(r['byYearWithoutTop3']['2024'], round((1.02 ** 4 - 1) * 100, 1))
        self.assertIs(r['everyYearWithoutTop3'], False)


class TestRegistryGate(unittest.TestCase):
    def verdict(self, survives):
        walk = {'periods': 12, 't': 3.5, 'avgExcess': 4.0, 'firstHalf': 3.0, 'secondHalf': 5.0,
                'robust': {'everyYearWithoutTop3': survives}}
        with tempfile.TemporaryDirectory() as d, mock.patch.object(test_registry, 'PATH', os.path.join(d, 'reg.json')):
            test_registry.update({'made': '2026-12-04', 'results': {'full': {'walk': walk}}})
            tests = json.load(open(test_registry.PATH, encoding='utf-8'))['tests']
        return next(t['verdict'] for t in tests if t['id'] == 'edge_v2/full')

    def test_an_edge_that_rests_on_three_stocks_is_not_proven(self):
        self.assertEqual(self.verdict(False), 'not proven')

    def test_an_edge_that_survives_without_them_passes(self):
        self.assertEqual(self.verdict(True), 'edge')


if __name__ == '__main__':
    unittest.main()
