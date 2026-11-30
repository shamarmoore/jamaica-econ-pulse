"""Purged walk-forward probability models for 3-month JSE outcomes (dividends included):
 - chanceUp    : P(total return > 0) from walk-forward Edge v2 z-score, Timestral median, speculation (hype) & fair-value MoS
 - chanceUpNet : P(total return after quoted bid/ask spread & fees > 0) — cost-aware profit odds (highest AUC & Brier skill)
 - plus20      : P(total return >= +20%) adding realized volatility and lognormal distance-to-+20% (z20)

Every out-of-sample probability uses strict 63-day purging (tr.t + 1 + HOLD + 1 <= T) and strictly walk-forward Edge v2
inputs, so neither factor selection nor return horizons can leak across dates. Works from data/ts_hist.json directly
(no forecast_backtest_rows.csv required). Writes data/chance_model.json.
"""
import json, sys, warnings
import numpy as np
import pandas as pd

warnings.filterwarnings('ignore')
sys.path.insert(0, 'scripts')

UP_FEATS = ['zs', 'fcast', 'hype', 'mos']
UP_NET_FEATS = ['zs', 'net', 'fcast', 'hype', 'spread']
PLUS20_FEATS = ['zs', 'fcast', 'vol63', 'z20', 'mos', 'hype']
L2_LAM = 40.0
MIN_TRAIN_DATES = 8
MIN_POS = 15


def logit_l2_fit(X, y, lam=L2_LAM, iters=45):
    X = np.asarray(X, dtype=float)
    y = np.asarray(y, dtype=float)
    mu = X.mean(axis=0)
    sd = X.std(axis=0)
    sd[sd == 0] = 1.0
    Xs = np.column_stack([np.ones(len(X)), (X - mu) / sd])
    w = np.zeros(Xs.shape[1])
    reg = np.diag([0.0] + [lam] * X.shape[1])
    for _ in range(iters):
        p = 1.0 / (1.0 + np.exp(-np.clip(Xs @ w, -20.0, 20.0)))
        W = np.clip(p * (1.0 - p), 1e-6, 0.25)
        H = Xs.T @ (Xs * W[:, None]) + reg
        w -= np.linalg.solve(H, Xs.T @ (p - y) + reg @ w)
    return w, mu, sd


def predict_model(mdl, X):
    X = np.asarray(X, dtype=float)
    w = np.asarray(mdl['w'], dtype=float)
    mu = np.asarray(mdl['mu'], dtype=float)
    sd = np.asarray(mdl['sd'], dtype=float)
    Xs = np.column_stack([np.ones(len(X)), (X - mu) / sd]) if X.ndim == 2 else np.concatenate([[1.0], (X - mu) / sd])
    return 1.0 / (1.0 + np.exp(-np.clip(Xs @ w, -20.0, 20.0)))


def auc(y, p):
    y = np.asarray(y, dtype=float)
    p = np.asarray(p, dtype=float)
    order = np.argsort(p)
    r = np.empty(len(p))
    r[order] = np.arange(1, len(p) + 1)
    n1 = y.sum()
    n0 = len(y) - n1
    return float((r[y == 1].sum() - n1 * (n1 + 1) / 2) / (n1 * n0)) if n1 > 0 and n0 > 0 else 0.5


def calib(df, label):
    return [[round(float(g.p.mean()) * 100), round(float(g[label].mean()) * 100), int(len(g))]
            for _, g in df.groupby(pd.qcut(df.p, 5, duplicates='drop'))]


def top10(df):
    return df.groupby('t', group_keys=False).apply(lambda g: g.nlargest(10, 'p'))


def build_dataset():
    sys.argv = sys.argv[:1]
    import factor_study as fs, edge_v2 as e2
    D, df, scores_by_t = e2.walk_scores(fs)
    rows = []
    for T, sc in scores_by_t.items():
        g = df[df.t == T].set_index('sym')
        sc_idx = sc.set_index('sym')
        d = fs.idx[T]
        for s in sc_idx.index:
            if s not in g.index:
                continue
            r = g.loc[s]
            if pd.isna(r.fwd):
                continue
            vol63 = -float(r.lowvol) if pd.notna(r.lowvol) else np.nan
            if pd.isna(vol63) or vol63 <= 0:
                continue
            sp = float(r.spread) if pd.notna(r.spread) else e2.UNKNOWN_SPREAD
            exp = float(sc_idx.at[s, 'exp'])
            net = float(sc_idx.at[s, 'net'])
            zs = float(sc_idx.at[s, 'zs'])
            fcast = float(r.fcast) if pd.notna(r.fcast) else 0.0
            mos = float(fs.MOS_REL.at[d, s]) if s in fs.MOS_REL.columns and pd.notna(fs.MOS_REL.at[d, s]) else 0.0
            hype_s = float(r.hype) / 100.0 if pd.notna(r.hype) else 0.0
            sig63 = max(vol63 * np.sqrt(e2.HOLD), 0.03)
            z20 = (exp - 0.20) / sig63
            fwd = float(r.fwd)
            net_fwd = fwd - sp - 2.0 * e2.FEE
            rows.append({
                't': int(T), 'date': d, 'sym': s,
                'zs': zs, 'net': net, 'fcast': float(np.clip(fcast, -0.5, 0.5)),
                'vol63': float(np.clip(vol63, 0.005, 0.12)),
                'z20': float(np.clip(z20, -6.0, 2.0)),
                'mos': float(np.clip(mos, -1.0, 2.0)),
                'hype': float(np.clip(hype_s, 0.0, 1.0)),
                'spread': float(np.clip(sp, 0.0, 0.15)),
                'fwd': fwd, 'net_fwd': net_fwd,
                'up': float(fwd > 0), 'up_net': float(net_fwd > 0), 'big': float(fwd >= 0.20),
            })
    return pd.DataFrame(rows).dropna(), e2.HOLD


def walk_eval(cdf, cols, target, hold):
    """Purged expanding walk-forward evaluation, then final model fit on all rows."""
    preds = []
    for T in sorted(cdf.t.unique()):
        tr = cdf[cdf.t + 1 + hold + 1 <= T]
        if tr.t.nunique() < MIN_TRAIN_DATES or tr[target].sum() < MIN_POS:
            continue
        te = cdf[cdf.t == T]
        w, mu, sd = logit_l2_fit(tr[cols].values, tr[target].values)
        p = predict_model({'w': w, 'mu': mu, 'sd': sd}, te[cols].values)
        preds.append(te.assign(p=p, base=float(tr[target].mean())))
    ev = pd.concat(preds, ignore_index=True)
    w_all, mu_all, sd_all = logit_l2_fit(cdf[cols].values, cdf[target].values)
    brier = float(((ev.p - ev[target]) ** 2).mean())
    brier_base = float(((ev.base - ev[target]) ** 2).mean())
    skill = 1.0 - brier / brier_base if brier_base > 0 else 0.0
    mdl = {'features': cols, 'w': [round(float(x), 4) for x in w_all],
           'mu': [round(float(x), 5) for x in mu_all], 'sd': [round(float(x), 5) for x in sd_all]}
    return mdl, ev, brier, brier_base, skill


def main():
    cdf, hold = build_dataset()
    mdl_up, ev_up, b_up, bb_up, sk_up = walk_eval(cdf, UP_FEATS, 'up', hold)
    top_up = top10(ev_up)

    mdl_net, ev_net, b_net, bb_net, sk_net = walk_eval(cdf, UP_NET_FEATS, 'up_net', hold)
    top_net = top10(ev_net)

    mdl_20, ev_20, b_20, bb_20, sk_20 = walk_eval(cdf, PLUS20_FEATS, 'big', hold)
    top_20 = top10(ev_20)

    out = {
        'version': 2,
        'basis': 'purged walk-forward (63-day label gap) on strictly walk-forward Edge v2 inputs',
        **mdl_up,
        'inputs': ['Edge v2 z-score', 'Timestral 3-mo median', 'Speculation score (hype)', 'Fair-value margin of safety'],
        'cases': int(len(cdf)), 'oosCases': int(len(ev_up)),
        'from': str(cdf.date.min().date()), 'to': str(cdf.date.max().date()),
        'split': str(ev_up.date.min().date()),
        'baseUp': round(float(cdf.up.mean()) * 100, 1),
        'testAUC': round(auc(ev_up.up.values, ev_up.p.values), 3),
        'testBrier': round(b_up, 4), 'testBrierBase': round(bb_up, 4), 'skill': round(sk_up, 3),
        'testCalib': calib(ev_up, 'up'),
        'top10UpRate': round(float(top_up.up.mean()) * 100, 1),
        'top10Mean': round(float(top_up.fwd.clip(upper=1.0).mean()) * 100, 1),
        'allMean': round(float(ev_up.fwd.clip(upper=1.0).mean()) * 100, 1),
        'upNet': {
            **mdl_net,
            'inputs': ['Edge v2 z-score', 'Edge v2 net alpha', 'Timestral 3-mo median', 'Speculation score (hype)', 'Quoted bid/ask spread'],
            'cases': int(len(cdf)), 'oosCases': int(len(ev_net)),
            'from': str(cdf.date.min().date()), 'to': str(cdf.date.max().date()),
            'split': str(ev_net.date.min().date()),
            'baseRate': round(float(cdf.up_net.mean()) * 100, 1),
            'testAUC': round(auc(ev_net.up_net.values, ev_net.p.values), 3),
            'testBrier': round(b_net, 4), 'testBrierBase': round(bb_net, 4), 'skill': round(sk_net, 3),
            'show': bool(b_net < bb_net),
            'testCalib': calib(ev_net, 'up_net'),
            'top10Rate': round(float(top_net.up_net.mean()) * 100, 1),
            'allRate': round(float(ev_net.up_net.mean()) * 100, 1),
            'top10MeanNet': round(float(top_net.net_fwd.clip(upper=1.0).mean()) * 100, 1),
        },
        'plus20': {
            **mdl_20,
            'inputs': ['Edge v2 z-score', 'Timestral 3-mo median', '63-day volatility', 'Distance to +20% (z20)', 'Fair-value margin of safety', 'Speculation score (hype)'],
            'threshold': 20,
            'cases': int(len(cdf)), 'oosCases': int(len(ev_20)),
            'from': str(cdf.date.min().date()), 'to': str(cdf.date.max().date()),
            'split': str(ev_20.date.min().date()),
            'baseRate': round(float(cdf.big.mean()) * 100, 1),
            'testAUC': round(auc(ev_20.big.values, ev_20.p.values), 3),
            'testBrier': round(b_20, 4), 'testBrierBase': round(bb_20, 4), 'skill': round(sk_20, 3),
            'show': bool(b_20 < bb_20),
            'testCalib': calib(ev_20, 'big'),
            'top10Rate': round(float(top_20.big.mean()) * 100, 1),
            'allRate': round(float(ev_20.big.mean()) * 100, 1),
        },
    }
    json.dump(out, open('data/chance_model.json', 'w', encoding='utf-8'), indent=1)
    print('CHANCE V2', json.dumps({
        'up': {'auc': out['testAUC'], 'skill': out['skill'], 'top10': out['top10UpRate']},
        'upNet': {'auc': out['upNet']['testAUC'], 'skill': out['upNet']['skill'], 'top10': out['upNet']['top10Rate'], 'all': out['upNet']['allRate']},
        'plus20': {'auc': out['plus20']['testAUC'], 'skill': out['plus20']['skill'], 'top10': out['plus20']['top10Rate'], 'all': out['plus20']['allRate']},
    }))


if __name__ == '__main__':
    main()
