"""Nightly: forecast JSE stocks 63 trading days (~3 months) ahead with Timestral, score Edge v1/v2, purged Chance Up /
Chance Up (net of spread) / Chance +20%, signals, events, and alerts. Writes compact data/forecasts.json.

Speedups:
 - Reuses yesterday's Timestral quantiles for stocks that had zero volume today (unchanged price) and age <= 5 days
   (typically skips ~45-60% of Timestral calls on JSE). Set REUSE_Q=1 to refresh non-Timestral layers without re-running
   Timestral; set FORCE_TS=1 to force full Timestral inference on every symbol.
 - Stores 9 compact quantiles (1/5/10/25/50/75/90/95/99%) and 130-day history (~60% smaller JSON for mobile load).
"""
import json, os, sys, time
import numpy as np
import pandas as pd

sys.path.insert(0, 'scripts')
from tslib import (
    is_pref, load_history, load_fundamentals, fundamental_series, forecast, hype, health,
    LEVELS, COMPACT_LEVELS, COMPACT_IDX, MODEL_ID, FEATS, FEAT_NAMES,
)

H = 63
STEPS = list(range(2, H, 3)) + [H - 1]  # every 3rd trading day, 0-based step index, always incl. the last
close, vol = load_history()
idx = close.index
ff = close.ffill()
last = idx[-1]
syms = []
for s in close.columns:
    c = close[s].dropna()
    if len(c) >= 120 and c.index[-1] >= idx[-10] and ff[s].iloc[-1] > 0:
        syms.append(s)
FUND = load_fundamentals()
feats = {s: fundamental_series(FUND.get(s), ff[s], idx) for s in syms}

# ---- load previous forecasts.json to skip redundant Timestral calls on zero-volume/unchanged stocks ----
prev_out = {}
if os.path.exists('data/forecasts.json'):
    try:
        prev_out = json.load(open('data/forecasts.json', encoding='utf-8'))
    except Exception:
        prev_out = {}
prev_stocks = prev_out.get('stocks') or {}
prev_levels = prev_out.get('levels') or []
prev_asof = pd.Timestamp(prev_out['asof']) if prev_out.get('asof') else None
cache_age = int((last - prev_asof).days) if prev_asof is not None else 999
REUSE_ALL = os.environ.get('REUSE_Q') == '1'
FORCE_TS = os.environ.get('FORCE_TS') == '1'


def _extract_compact_q(raw_q, levels_in):
    """Ensure cached q rows match COMPACT_LEVELS (downsamples legacy 21-level caches cleanly)."""
    if not raw_q or len(raw_q) != len(STEPS):
        return None
    if len(levels_in) == len(COMPACT_LEVELS) and np.allclose(levels_in, COMPACT_LEVELS):
        return raw_q
    if len(levels_in) == len(LEVELS) and np.allclose(levels_in, LEVELS):
        return [[row[j] for j in COMPACT_IDX] for row in raw_q]
    return None


q_by_sym = {}
todo_syms = []
for s in syms:
    ps = prev_stocks.get(s)
    cq = _extract_compact_q(ps.get('q'), prev_levels) if ps else None
    unchanged = (vol[s].iloc[-1] == 0) and ps and ps.get('close') and abs(float(ps['close']) / float(ff[s].iloc[-1]) - 1.0) < 1e-4
    # Reuse cached Timestral quantiles when REUSE_Q=1 or when stock didn't trade today & cache is fresh (<= 7 calendar days)
    if not FORCE_TS and cq is not None and (REUSE_ALL or (unchanged and cache_age <= 7)):
        q_by_sym[s] = cq
    else:
        todo_syms.append(s)

t = time.time()
if todo_syms:
    ctx, covs = [], []
    for s in todo_syms:
        a = idx.get_loc(close[s].first_valid_index())
        ctx.append(ff[s].iloc[a:].values)
        cv = feats[s].iloc[a:][FEATS].values.T.copy(); cv[3] = cv[3] / 4.0
        covs.append(cv)
    Q = forecast(ctx, H, cov_list=covs)  # company financial health feeds in as past covariates
    for i, s in enumerate(todo_syms):
        q_by_sym[s] = [[round(float(Q[i][j, ci]), 4) for ci in COMPACT_IDX] for j in STEPS]
    print(f'forecast {len(todo_syms)} stocks in {time.time() - t:.1f}s (reused {len(q_by_sym) - len(todo_syms)} unchanged)')
else:
    print(f'reused all {len(q_by_sym)} cached Timestral forecasts in {time.time() - t:.1f}s')

# future trading dates (weekdays; JSE holidays are ignored, so dates can be a day or two early)
fut = pd.bdate_range(last + pd.Timedelta(days=1), periods=H)
bt = {}
try:
    bt = json.load(open('data/forecast_backtest.json', encoding='utf-8'))
except Exception:
    pass


def fund_summary(f):
    if not f:
        return None
    qs = sorted(f.get('quarters', {}).items())
    flat = [(fy, i + 1, v) for fy, vs in qs for i, v in enumerate(vs) if v]
    divs = f.get('dividends', [])[-4:]
    return {'name': f.get('name'), 'fyeMonth': (f.get('fye') or {}).get('month'), 'shares': f.get('shares'),
            'lastQuarters': [[f'FY{fy} Q{q}', v] for fy, q, v in flat[-8:]], 'dividends': divs}


out = {'asof': str(last.date()), 'made': pd.Timestamp.utcnow().isoformat(timespec='minutes'), 'model': MODEL_ID.split('/')[-1], 'horizon': H,
       'levels': COMPACT_LEVELS.tolist(), 'steps': [i + 1 for i in STEPS], 'dates': [str(fut[i].date()) for i in STEPS],
       'calibration': bt.get('calibration'), 'backtest': {k: bt.get(k) for k in ('origins', 'cases', 'from', 'to', 'basis', 'horizons', 'compare', 'target10', 'target20', 'target30', 'hype')} if bt else None,
       'inputs': ['price history'] + [FEAT_NAMES[k] for k in FEATS],
       'stocks': {}}
for s in syms:
    if s not in q_by_sym:
        continue
    c = close[s].dropna()
    hist = c.iloc[-130:]   # fanChart uses last 120; trims JSON payload by ~50%
    v = vol[s]
    out['stocks'][s] = {
        'close': float(ff[s].iloc[-1]),
        'q': q_by_sym[s],
        'hist': [[str(d.date()), round(float(x), 4)] for d, x in hist.items()],
        'vol20': round(float(v.iloc[-20:].mean())),
        'hype': hype(close, vol, s),
        'health': None if is_pref(s) else health(feats[s].iloc[-1]),
        'pref': is_pref(s),
        'fund': fund_summary(FUND.get(s)),
    }

# ---- single shared import of factor_study for Edge v1, Signals, Odds, Track Record, Edge v2, Chance, Alerts ----
fs = None
try:
    import factor_study as fs
    study = json.load(open('data/factor_study.json', encoding='utf-8'))
    chosen = study['h63']['chosen']
    edge = fs.edge_today(chosen)
    for s_, e in edge.items():
        if s_ in out['stocks']:
            out['stocks'][s_]['edge'] = e
    b = study['h63']['blends']['edge']
    out['edgeInfo'] = {'labels': {k: fs.FEATURE_LABELS.get(k, k) for k in chosen}, 'signs': chosen, 'period': study['period'], 'split': study['h63']['split'],
                       'oos': b['portfolio_oos_cost1pct'], 'all': b['portfolio_all_cost1pct'], 'oosIC': b['oosIC'], 'top5': study.get('top5'), 'byYear': study.get('byYear')}
    print('EDGE', sorted(((v['score'], k) for k, v in edge.items()), reverse=True)[:8])
except Exception as e:
    print('edge score skipped:', e)

# ---- per-stock signals, market regime and tested verdicts for each idea ----
try:
    import signals as sg
    sigs, regime, sect = sg.compute()
    for s_, x in sigs.items():
        if s_ in out['stocks']:
            out['stocks'][s_]['signals'] = x
    out['regime'] = regime
    if os.path.exists('data/idea_tests.json'):
        out['ideas'] = json.load(open('data/idea_tests.json', encoding='utf-8'))
    print('SIGNALS', len(sigs), 'stocks; regime', json.dumps(regime)[:300])
except Exception as e:
    print('signals skipped:', repr(e)[:200])

# ---- Edge v2: walk-forward, IC-shrunk, cost-aware ranking (scored before Chance so Chance uses live Edge v2 inputs) ----
try:
    import edge_v2
    edge_v2.today(out, fs)
    print('EDGE V2', [k for _, k in sorted((v['edge2']['rank'], k) for k, v in out['stocks'].items() if (v.get('edge2') or {}).get('rank'))[:10]])
except Exception as e:
    print('edge v2 skipped:', repr(e)[:200])

# ---- Chance Up, Chance Up (net of spread), and Chance +20% (purged walk-forward L2 logistic models) ----
try:
    import chance_model as cm_mod, edge_v2 as e2_mod
    cm = json.load(open('data/chance_model.json', encoding='utf-8'))
    mid_i = out['levels'].index(0.5)
    p20 = cm.get('plus20')
    pnet = cm.get('upNet')
    if cm.get('version') == 2:
        for s_, st in out['stocks'].items():
            e2 = st.get('edge2')
            if not e2:
                continue
            med = float(np.clip(st['q'][-1][mid_i] / st['close'] - 1.0, -0.5, 0.5))
            hype_s = float(np.clip(((st.get('hype') or {}).get('score') or 0.0) / 100.0, 0.0, 1.0))
            iv = (st.get('signals') or {}).get('intrinsic') or {}
            mos = float(np.clip((iv.get('mos') or 0.0) / 100.0, -1.0, 2.0)) if iv.get('mos') is not None else 0.0
            sp = (e2['spread'] / 100.0) if e2.get('spread') is not None else e2_mod.UNKNOWN_SPREAD
            sp = float(np.clip(sp, 0.0, 0.15))
            liq = (st.get('signals') or {}).get('liquidity') or {}
            vol63 = float(np.clip((liq.get('vol63') or 2.0) / 100.0, 0.005, 0.12))
            exp_r = float(e2.get('exp', 0.0)) / 100.0
            net_r = float(e2.get('net', 0.0)) / 100.0
            zs = float(e2.get('zs', 0.0))
            sig63 = max(vol63 * np.sqrt(H), 0.03)
            z20 = float(np.clip((exp_r - 0.20) / sig63, -6.0, 2.0))
            feat_map = {'zs': zs, 'net': net_r, 'fcast': med, 'vol63': vol63, 'z20': z20, 'mos': mos, 'hype': hype_s, 'spread': sp}
            st['chanceUp'] = round(float(cm_mod.predict_model(cm, [feat_map[k] for k in cm['features']])) * 100)
            if pnet and pnet.get('show'):
                st['chanceUpNet'] = round(float(cm_mod.predict_model(pnet, [feat_map[k] for k in pnet['features']])) * 100)
            if p20 and p20.get('show'):
                st['chance20'] = round(float(cm_mod.predict_model(p20, [feat_map[k] for k in p20['features']])) * 100, 1)
    else:
        w = cm['w']
        for s_, st in out['stocks'].items():
            if st.get('edge'):
                med = float(np.clip(st['q'][-1][mid_i] / st['close'] - 1, -0.5, 0.5))
                st['chanceUp'] = round(100 / (1 + np.exp(-(w[0] + w[1] * st['edge']['score'] / 100 + w[2] * med))))
                if p20 and p20['show']:
                    v = p20['w']
                    st['chance20'] = round(100 / (1 + np.exp(-(v[0] + v[1] * st['edge']['score'] / 100 + v[2] * med))), 1)
    out['chanceInfo'] = {k: cm[k] for k in ('baseUp', 'testAUC', 'skill', 'testCalib', 'top10UpRate', 'top10Mean', 'allMean', 'from', 'to', 'split', 'cases', 'basis') if k in cm}
    out['chanceUpNetInfo'] = {k: pnet[k] for k in ('show', 'baseRate', 'testAUC', 'skill', 'testCalib', 'top10Rate', 'allRate', 'top10MeanNet', 'from', 'to', 'split', 'cases') if k in pnet} if pnet else None
    out['chance20Info'] = {k: p20[k] for k in ('show', 'baseRate', 'testAUC', 'skill', 'testCalib', 'top10Rate', 'allRate', 'from', 'to', 'split', 'cases') if k in p20} if p20 else None
    print('CHANCE UP', sorted(((st['chanceUp'], k) for k, st in out['stocks'].items() if 'chanceUp' in st), reverse=True)[:8])
    print('CHANCE UP NET', sorted(((st['chanceUpNet'], k) for k, st in out['stocks'].items() if 'chanceUpNet' in st), reverse=True)[:8])
    print('CHANCE +20%', sorted(((st['chance20'], k) for k, st in out['stocks'].items() if 'chance20' in st), reverse=True)[:8])
except Exception as e:
    print('chance model skipped:', repr(e)[:200])

# ---- upside vs downside: which tested band each stock sits in today, and whether it carries a "trap" tag ----
try:
    import asymmetry as asy
    _A = (out.get('ideas') or {}).get('asymmetry')
    _traps = asy.traps_today(fs)
    if _A:
        for s_, st in out['stocks'].items():
            if st.get('edge'):
                st['odds'] = {'band': asy.band_of(st['edge']['rank']), 'tags': _traps.get(s_, [])}
        print('ODDS', {k: (v['all'] or {}).get('win') for k, v in _A['bands'].items()}, 'tagged', sum(1 for st in out['stocks'].values() if (st.get('odds') or {}).get('tags')))
except Exception as e:
    print('odds skipped:', repr(e)[:200])

# ---- live track record: log tonight's picks and score every earlier night's picks ----
try:
    import track_record as tr
    out['track'] = tr.update(out, fs)
    print('TRACK', json.dumps({k: out['track'][k] for k in ('since', 'daysLogged', 'soFar', 'completed', 'firstFullResult')}))
except Exception as e:
    print('track record skipped:', repr(e)[:200])

# ---- actionable corporate events (dividends, splits, take-overs, rights issues, suspensions) ----
try:
    import events as evm
    _H = json.load(open('data/jse_history.json', encoding='utf-8'))['dates']; _ks = sorted(_H)[-30:]

    def _px(sym):
        for k in reversed(_ks):
            v = _H[k].get(sym)
            if v and v[0] > 0:
                return float(v[0])
        return None

    out['events'] = evm.live_opportunities(out, _px, out.get('ideas', {}))
    print('EVENTS', len(out['events']), [(e['sym'], e['kind'], e['tested']['action']) for e in out['events'][:8]])
except Exception as e:
    print('events skipped:', repr(e)[:200])

# ---- alerts for the phone's background check (tested rules only; matched against positions on the device) ----
try:
    import alerts as al
    _A = al.build(out, fs)
    out['setups'] = _A['setups']
    print('ALERTS', {'weak': list(_A['weak']), 'events': [e['id'] for e in _A['events']], 'setups': [x['sym'] for x in _A['setups']], 'news': len(_A['news'])})
except Exception as e:
    print('alerts skipped:', repr(e)[:200])

json.dump(out, open('data/forecasts.json', 'w', encoding='utf-8'), separators=(',', ':'))
mid_i = out['levels'].index(0.5)
lo_i = out['levels'].index(0.1)
hi_i = out['levels'].index(0.9)
print('FORECASTS', len(out['stocks']), 'stocks as of', out['asof'], f'({os.path.getsize("data/forecasts.json") // 1024} KB)')
top = sorted(out['stocks'].items(), key=lambda kv: -(kv[1]['q'][-1][mid_i] / kv[1]['close']))[:5]
for s, x in top:
    print(s, x['close'], '→ median', x['q'][-1][mid_i], '10–90%:', x['q'][-1][lo_i], x['q'][-1][hi_i], 'hype', (x['hype'] or {}).get('score'))
