"""Offline verification tests for Forecast v3 models, compact forecasts.json schema, and walk-forward invariants."""
import json, os, sys, unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, 'scripts'))


class TestForecastV3(unittest.TestCase):
    def test_edge_v2_schema_and_walk_forward(self):
        e2 = json.load(open(os.path.join(ROOT, 'data/edge_v2.json'), encoding='utf-8'))
        self.assertEqual(e2['model']['mode'], 'ic_shrink_z')
        self.assertTrue(len(e2['model']['sigWeights']) >= 10)
        res = e2['results']
        self.assertGreater(res['full']['walk']['annNet'], res['old_theme_buckets']['walk']['annNet'])
        self.assertGreater(res['full']['keepWalk']['annNet'], res['full']['walk']['annNet'])
        self.assertGreaterEqual(res['full']['keepCommon']['annNet'], res['v1']['honest']['annNet'])

    def test_chance_model_purged_v2(self):
        cm = json.load(open(os.path.join(ROOT, 'data/chance_model.json'), encoding='utf-8'))
        self.assertEqual(cm['version'], 2)
        self.assertGreater(cm['upNet']['testAUC'], 0.60)
        self.assertGreater(cm['upNet']['skill'], 0.03)
        self.assertTrue(cm['upNet']['show'])
        self.assertTrue(cm['plus20']['show'])
        self.assertGreater(cm['plus20']['testAUC'], 0.55)
        self.assertGreater(cm['plus20']['skill'], 0.005)

    def test_forecasts_json_compact_and_complete(self):
        fc = json.load(open(os.path.join(ROOT, 'data/forecasts.json'), encoding='utf-8'))
        self.assertEqual(fc['levels'], [0.01, 0.05, 0.1, 0.25, 0.5, 0.75, 0.9, 0.95, 0.99])
        self.assertIn('chanceUpNetInfo', fc)
        self.assertIn('edge2Info', fc)
        self.assertIn('v2Keep', fc['edge2Info']['compare'])
        scored = [s for s in fc['stocks'].values() if s.get('edge2')]
        self.assertGreater(len(scored), 50)
        sample = scored[0]
        self.assertEqual(len(sample['q']), len(fc['steps']))
        self.assertEqual(len(sample['q'][0]), len(fc['levels']))
        self.assertLessEqual(len(sample['hist']), 130)
        self.assertIn('chanceUp', sample)
        self.assertIn('chanceUpNet', sample)
        self.assertIn('chance20', sample)


if __name__ == '__main__':
    unittest.main()
