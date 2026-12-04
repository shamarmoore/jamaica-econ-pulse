"""Edge v2: a second pick ranking that runs next to the original Edge score (factor_study.py) and never replaces it.

Differences from v1:
 - pullback signals use the bid/ask midpoint, so a last trade that happened to hit the bid does not look like a dip
 - signals are grouped into themes (THEMES); each theme gets one vote, weighted by how well it ranked stocks before
 - signs and weights are refit every quarter from rows whose 3-month outcome was already known (walk-forward)
 - adds Timestral's 3-month forecast and company announcements (dividend changes and notices, share issues, insiders)
 - ranks by expected 3-month excess return minus the stock's round-trip cost (quoted spread + fees)
Back-tests buy at the closing ask, sell at the closing bid, pay fees on top and include dividends.

  python scripts/edge_v2.py      -> data/edge_v2.json (live model + back-tests) and data/test_registry.json
  today(out, fs)                 -> stocks[sym].edge2 and edge2Info in forecasts.json (called by forecast.py)
"""
import glob, json, os, sys, warnings
import numpy as np
import pandas as pd
from scipy.stats import spearmanr

sys.path.insert(0, 'scripts')
warnings.filterwarnings('ignore')

HOLD, STEP, OFFSET = 63, 21, 17   # same 21-day grid as backtest_ts.py's forecast origins (130 + 21k)
FEE = 0.005                       # per side, on top of the quoted spread
UNKNOWN_SPREAD = 0.06
MIN_TRAIN_DATES = 12
OVERLAP = np.sqrt(HOLD / STEP)    # 63-day outcomes sampled every 21 days overlap, so t-stats shrink by this
SELECT_T = 1.5                    # smooth James-Stein shrinkage starts above 1.5; old hard cutoff was 2.0
TOP = 10
KEEP_RANK = 15                    # hold-buffer rank: buy top 10, hold until rank drops below 15 to cut spread churn
MIN_TRADED = 0.5
OUT = 'data/edge_v2.json'
TS_CACHE = 'data/ts_hist.json'
TS_ROWS = 'data/forecast_backtest_rows.csv'
LOG = 'data/picks_log_v2.json'

THEMES = {
    'trend': ['mom63', 'mom126', 'mom12_1', 'hi52'],
    'pullback': ['rev5m', 'rev21m', 'bbm'],
    'value': ['ey', 'dy', 'iv_ddm', 'iv_epv', 'bs_bp', 'bs_fcfy', 'bs_ocfy'],
    'earnings': ['growth', 'q_yoy', 'accel', 'fresh_beat', 'no_weak_results'],
    'quality': ['stable', 'noloss', 'divpayer', 'lowvol', 'lottery', 'calm', 'bs_roe', 'bs_lowdebt', 'bs_netcash', 'bs_cashq', 'bs_margin', 'bs_eq_assets'],
    'trading': ['small', 'turnover', 'turn_surge', 'volsurge', 'illiq'],
    'events': ['div_chg', 'div_notice', 'share_issue', 'insider_net'],
    'forecast': ['fcast'],
}
THEME_LABELS = {'trend': 'Price trend', 'pullback': 'Recent pullback (quote midpoint)', 'value': 'Cheap vs profits & dividends',
                'earnings': 'Profit growth & results', 'quality': 'Steady, sound business', 'trading': 'Size & trading activity',
                'events': 'Company announcements', 'forecast': 'Timestral 3-month forecast'}
EXTRA_LABELS = {'rev5m': 'Pulled back in the last week (midpoint)', 'rev21m': 'Pulled back in the last month (midpoint)',
                'bbm': 'Below its 20-day average (midpoint)', 'calm': 'Low speculation (calm trading)',
                'div_chg': 'Dividend raised vs a year ago', 'div_notice': 'Board to consider a dividend',
                'share_issue': 'Recent rights issue or new shares', 'insider_net': 'Insiders buying more than selling',
                'fcast': 'Timestral 3-month forecast'}

# Each variant switches one upgrade off. 'full' is the version that ships; the rest show what each upgrade adds.
VARIANTS = {
    'full': {},
    'no_forecast': {'drop': ['forecast']},
    'no_events': {'drop': ['events']},
    'no_spread': {'spread': False},
    'last_trade_pullback': {'pullback': ['rev5', 'rev21']},
    'equal_theme_weights': {'equal': True},
    'old_theme_buckets': {'legacy_themes': True},
    'flat_v1_signals': {'flat': True},
}


class Data:
    """Price, quote, announcement and forecast frames on factor_study's calendar, built once per process."""

    def __init__(self, fs):
        self.fs = fs
        idx, syms = fs.idx, fs.syms
        bid, ask = {}, {}
        for f in sorted(glob.glob('data/detail/*.json')):
            for d, v in json.load(open(f, encoding='utf-8')).items():
                for s, q in (v.get('b') or {}).items():
                    if q and q[0] and q[1] and q[1] >= q[0] > 0:
                        bid.setdefault(s, {})[pd.Timestamp(d)] = q[0]; ask.setdefault(s, {})[pd.Timestamp(d)] = q[1]
        self.BID = pd.DataFrame(bid).reindex(index=idx, columns=syms)
        self.ASK = pd.DataFrame(ask).reindex(index=idx, columns=syms)
        import tslib
        for s, day, k in tslib.splits():   # quotes before a split on the same footing as the split-adjusted closes
            if s in self.BID.columns:
                for F in (self.BID, self.ASK):
                    F.loc[F.index < day, s] /= k
        mid = (self.BID + self.ASK) / 2
        self.SPR = (self.ASK - self.BID) / mid
        self.MID = mid.ffill(limit=5)
        self.SPR20 = self.SPR.rolling(20, min_periods=5).median()
        self.HYPE = self._hype_frame(fs.P, fs.V)
        self._events()
        self.FC = self._forecasts()

    @staticmethod
    def _hype_frame(P, V):
        """Vectorized point-in-time speculation score 0–100 (matches tslib.hype without per-stock loops)."""
        r_log = np.log(P.where(P > 0)).diff()
        sd120 = r_log.rolling(120, min_periods=40).std().replace(0, 1e-6)
        v5 = V.rolling(5, min_periods=1).mean()
        v60 = V.where(V > 0).shift(5).rolling(60, min_periods=1).median()
        vr = (v5 / v60).where(v60 > 0, np.where(v5 > 0, 5.0, 0.0))
        move10 = np.log(P.where(P > 0) / P.shift(10).where(P.shift(10) > 0))
        z10 = move10 / (sd120 * np.sqrt(10))
        above50 = P / P.rolling(50, min_periods=20).mean() - 1
        thin60 = (V == 0).rolling(60, min_periods=20).mean()
        p_vol = ((np.log2(vr.clip(lower=1e-3)) - 0.5) / 2.5).clip(0, 1)
        p_spk = ((z10.abs() - 1.0) / 2.5).clip(0, 1)
        p_str = ((above50 - 0.08) / 0.4).clip(0, 1)
        p_thn = ((thin60 - 0.2) / 0.5).clip(0, 1)
        return 100 * (0.35 * p_vol + 0.30 * p_spk + 0.20 * p_str + 0.15 * p_thn)

    def _events(self):
        import events as EV, insiders as INS
        fs = self.fs; idx, syms, N = fs.idx, fs.syms, fs.N
        col = {s: i for i, s in enumerate(syms)}
        chg = np.full((N, len(syms)), np.nan); notice = np.zeros((N, len(syms))); issue = np.zeros((N, len(syms)))
        after = lambda d: int(idx.searchsorted(pd.Timestamp(d), side='right'))   # notices count from the next trading day
        prev = {}
        for e in EV.archive_events():
            s = e['sym']
            if e['kind'] == 'dividend':
                ref = EV.reference_dividend(prev.get(s, []), e) if e.get('amt') else None
                if e.get('amt'):
                    prev.setdefault(s, []).append(e)
                if s in col and ref and ref > 0:
                    a = after(e['date']); chg[a:a + 63, col[s]] = np.clip(e['amt'] / ref - 1, -1, 2)
            elif e['kind'] == 'divcons' and s in col:
                a = after(e['date']); notice[a:a + 21, col[s]] = 1
            elif e['kind'] == 'raise' and s in col:
                a = after(e['date']); issue[a:a + 126, col[s]] = 1
        net = np.zeros((N, len(syms)))
        for e in INS.events():
            if e['sym'] in col and not e.get('skip') and e.get('who') != 'company' and e.get('side') in ('buy', 'sell'):
                a = after(e['date'])
                if a < N:
                    net[a, col[e['sym']]] += 1 if e['side'] == 'buy' else -1
        self.EVT = {'div_chg': pd.DataFrame(chg, index=idx, columns=syms), 'div_notice': pd.DataFrame(notice, index=idx, columns=syms),
                    'share_issue': pd.DataFrame(issue, index=idx, columns=syms),
                    'insider_net': pd.DataFrame(net, index=idx, columns=syms).rolling(63, min_periods=1).sum()}

    def _forecasts(self):
        """Timestral's middle 3-month forecast at each back-test origin. The CSV only exists on back-test runs, so a
        compact copy is kept in data/ts_hist.json for the other nights."""
        cache = {}
        if os.path.exists(TS_CACHE):
            cache = json.load(open(TS_CACHE, encoding='utf-8'))
        if os.path.exists(TS_ROWS):
            r = pd.read_csv(TS_ROWS, usecols=['date', 'sym', 'p1_63'])
            for d, g in r.groupby('date'):
                cache[d] = {s: round(float(v), 4) for s, v in zip(g.sym, g.p1_63) if pd.notna(v)}
            json.dump(cache, open(TS_CACHE, 'w'), separators=(',', ':'))
        if not cache:
            return pd.DataFrame(index=self.fs.idx, columns=self.fs.syms, dtype=float)
        fc = pd.DataFrame(cache).T
        fc.index = pd.to_datetime(fc.index)
        return fc.reindex(columns=self.fs.syms).reindex(self.fs.idx).ffill(limit=STEP - 1)

    def extra(self, t, live, fcast=None):
        M = self.MID
        f = pd.DataFrame(index=live)
        f['rev5m'] = -(M.iloc[t][live] / M.iloc[t - 5][live] - 1)
        f['rev21m'] = -(M.iloc[t][live] / M.iloc[t - 21][live] - 1)
        w = M.iloc[t - 19:t + 1][live]
        f['bbm'] = -(M.iloc[t][live] - w.mean()) / w.std().replace(0, np.nan)
        for k, F in self.EVT.items():
            f[k] = F.iloc[t][live]
        f['hype'] = self.HYPE.iloc[t][live]
        f['calm'] = -f['hype']
        f['fcast'] = (fcast.reindex(live) if fcast is not None else self.FC.iloc[t][live]).clip(-0.5, 0.5)
        f['spread'] = self.SPR20.iloc[t][live]
        return f


def build_rows(D):
    fs = D.fs
    df = fs.run(HOLD, STEP, OFFSET)
    parts = []
    for t, g in df.groupby('t'):
        e = D.extra(t, list(g.sym))
        parts.append(pd.concat([g.set_index('sym'), e], axis=1).reset_index().rename(columns={'index': 'sym'}))
    df = pd.concat(parts, ignore_index=True)
    df['ex'] = df.fwd.clip(upper=1.0) - df.groupby('t').fwd.transform(lambda x: x.clip(upper=1.0).mean())
    return df


def zcols(df, feats):
    return pd.DataFrame({k: df.groupby('t')[k].transform(z) for k in feats if k in df}, index=df.index)


def z(x):
    return (x.rank(pct=True) - 0.5).fillna(0)


def themes_for(variant):
    v = VARIANTS[variant]
    th = {k: list(ks) for k, ks in THEMES.items() if k not in v.get('drop', [])}
    if 'pullback' in v:
        th['pullback'] = v['pullback']
    if v.get('flat'):
        import factor_study as fs
        th = {'all': [k for k in fs.FEATURE_LABELS if k != 'bm_proxy_pe_low']}
    return th


def _ic(x, y):
    m = x.notna() & y.notna()
    vc = x[m].value_counts()
    if m.sum() < 15 or len(vc) < 2 or m.sum() - vc.iloc[0] < 3:   # a yes/no flag needs at least 3 stocks off the common value
        return np.nan
    return spearmanr(x[m], y[m]).correlation


def _tstat(ics):
    ics = np.asarray([i for i in ics if pd.notna(i)])
    if len(ics) < 8 or ics.std() == 0:
        return np.nan, len(ics)
    return ics.mean() / (ics.std() / np.sqrt(len(ics))) / OVERLAP, len(ics)


def fit(train, Z, themes, equal=False, legacy_themes=False):
    """Signs, James-Stein IC-shrunk signal weights, theme shares and z-score return calibration from known rows."""
    by_t = list(train.groupby('t'))
    signs, stats, raw_w = {}, {}, {}
    thresh = 2.0 if legacy_themes else SELECT_T
    for th, ks in themes.items():
        for k in ks:
            if k not in train:
                continue
            ics = [_ic(g[k], g.fwd) for _, g in by_t]
            tt, n = _tstat(ics)
            if pd.isna(tt):
                continue
            ic_m = float(np.nanmean(ics))
            stats[k] = {'ic': round(ic_m, 3), 't': round(float(tt), 2), 'n': n}
            if abs(tt) >= thresh:
                signs[k] = int(np.sign(ic_m))
                # Smooth James-Stein shrinkage: dampens marginal signals instead of a hard t=2 cliff
                shrink = max(0.0, (abs(tt) - 1.0) / abs(tt))
                raw_w[k] = float(ic_m * shrink)
    TS = theme_scores(Z.loc[train.index], themes, signs)
    if legacy_themes or equal:
        raw = {}
        for th in TS:
            ics = [_ic(TS.loc[g.index, th], g.fwd) for _, g in by_t]
            m = np.nanmean(ics) if np.isfinite(ics).any() else np.nan
            if pd.notna(m) and m > 0:
                raw[th] = m
        if not raw:
            weights = {}
        elif equal:
            weights = {th: 1 / len(raw) for th in raw}
        else:
            tot = sum(raw.values())
            weights = {th: 0.5 / len(raw) + 0.5 * v / tot for th, v in raw.items()}
        sig_weights = {}
        raw_blend = blend(TS, weights)
        pct = raw_blend.groupby(train.t).rank(pct=True) - 0.5
        ex = train.ex
        m = ex.notna()
        b = float(np.cov(pct[m], ex[m])[0, 1] / pct[m].var()) if weights and pct[m].var() > 0 else 0.0
        buckets = [[int(lo * 100), int(lo * 100 + 20), round(float(ex[(pct + 0.5 > lo) & (pct + 0.5 <= lo + 0.2)].mean()) * 100, 2)] for lo in np.arange(0, 1, 0.2)]
        return {'signs': signs, 'weights': {k: round(float(v), 4) for k, v in weights.items()}, 'sigWeights': sig_weights,
                'mode': 'legacy', 'slope': round(b, 4), 'buckets': buckets, 'stats': stats, 'trainDates': len(by_t)}

    tot = sum(abs(v) for v in raw_w.values()) or 1.0
    sig_weights = {k: round(float(v / tot), 5) for k, v in raw_w.items()}
    # Theme weights = share of total |signal weight| in each theme (for clear UI display; no forced equal floor for sparse themes)
    weights = {th: round(float(sum(abs(sig_weights[k]) for k in ks if k in sig_weights)), 4)
               for th, ks in themes.items() if any(k in sig_weights for k in ks)}
    sc = sum(Z.loc[train.index, k].fillna(0) * w for k, w in sig_weights.items()) if sig_weights else pd.Series(0.0, index=train.index)
    zs = sc.groupby(train.t).transform(lambda s: (s - s.mean()) / (s.std() or 1.0)).clip(-3, 3)
    pct = sc.groupby(train.t).rank(pct=True)
    ex = train.ex
    m = ex.notna()
    # Calibrate expected excess return on cross-sectional z-score so top-decile conviction isn't compressed like uniform rank
    b = float(np.cov(zs[m], ex[m])[0, 1] / zs[m].var()) if sig_weights and zs[m].var() > 0 else 0.0
    buckets = [[int(lo * 100), int(lo * 100 + 20), round(float(ex[(pct > lo) & (pct <= lo + 0.2)].mean()) * 100, 2)] for lo in np.arange(0, 1, 0.2)]
    return {'signs': signs, 'weights': weights, 'sigWeights': sig_weights, 'mode': 'ic_shrink_z',
            'slope': round(b, 4), 'buckets': buckets, 'stats': stats, 'trainDates': len(by_t)}


def theme_scores(Z, themes, signs, sig_weights=None):
    out = {}
    for th, ks in themes.items():
        sel = [k for k in ks if k in signs and k in Z]
        if sel:
            if sig_weights:
                w = {k: abs(sig_weights.get(k, 0.0)) for k in sel}
                wt = sum(w.values()) or len(sel)
                out[th] = sum(Z[k] * signs[k] * (w[k] if sum(w.values()) > 0 else 1.0) for k in sel) / wt
            else:
                out[th] = sum(Z[k] * signs[k] for k in sel) / len(sel)
    return pd.DataFrame(out, index=Z.index)


def blend(TS, weights):
    return sum(TS[th] * w for th, w in weights.items() if th in TS) if weights else pd.Series(0.0, index=TS.index)


def score(g, Zg, model, themes, spread=True):
    """Rank one day's stocks. Returns a frame with score (0–100), zs, exp/cost/net (fractions) and theme percentiles."""
    sw = model.get('sigWeights') or {}
    TS = theme_scores(Zg, themes, model['signs'], sw or None)
    if model.get('mode') == 'ic_shrink_z' and sw:
        b = sum(Zg[k].fillna(0) * w for k, w in sw.items() if k in Zg)
        zs = ((b - b.mean()) / (b.std() or 1.0)).clip(-3, 3)
        pct = b.rank(pct=True)
        exp = model['slope'] * zs
    else:
        b = blend(TS, model['weights'])
        zs = ((b - b.mean()) / (b.std() or 1.0)).clip(-3, 3)
        pct = b.rank(pct=True)
        exp = model['slope'] * (pct - 0.5)
    cost = g.spread.fillna(UNKNOWN_SPREAD) + 2 * FEE
    out = pd.DataFrame({'sym': g.sym.values, 'score': (pct * 100).values, 'zs': zs.values, 'exp': exp.values,
                        'cost': cost.values, 'net': (exp - cost).values, 'traded': g.traded.values}, index=g.index)
    out['key'] = out.net if spread else out.score
    for th in TS:
        out['th_' + th] = (TS[th].rank(pct=True) * 100).values
    return out


def walk(df, Z, variant, return_scores=False):
    """Quarterly walk-forward: at each date the model is the latest one fit on rows whose outcome was already known."""
    v = VARIANTS[variant]; themes = themes_for(variant)
    dates = sorted(df.t.unique())
    ranks, scores_by_t, model, fit_at = {}, {}, None, None
    for T in dates:
        known = df.t + 1 + HOLD + 1 <= T
        if df[known].t.nunique() < MIN_TRAIN_DATES:
            continue
        if model is None or T - fit_at >= HOLD:
            model, fit_at = fit(df[known], Z, themes, v.get('equal', False), v.get('legacy_themes', False)), T
        g = df[df.t == T]
        s = score(g, Z.loc[g.index], model, themes, v.get('spread', True))
        ranks[T] = list(s.sort_values('key', ascending=False).sym)
        if return_scores:
            scores_by_t[T] = s
    return (ranks, scores_by_t) if return_scores else ranks


def walk_scores(fs=None):
    """Return (D, df, scores_by_t) from the strictly walk-forward 'full' Edge v2 model (used by chance_model.py)."""
    if fs is None:
        import factor_study as fs
    D = Data(fs)
    df = build_rows(D)
    feats = sorted({k for ks in THEMES.values() for k in ks} | set(fs.FEATURE_LABELS) | {'rev5', 'rev21'})
    Z = zcols(df, feats)
    _, scores_by_t = walk(df, Z, 'full', return_scores=True)
    return D, df, scores_by_t


def v1_ranks(df, Z, chosen):
    e = sum(Z[k] * s for k, s in chosen.items())
    return {t: list(df.loc[g.index].assign(e=e[g.index]).sort_values('e', ascending=False).sym) for t, g in df.groupby('t')}


def _quote(D, side, d, s):
    """Closing ask (buy) or bid (sell) on day d; when the quote is missing, the close moved by the stock's usual spread."""
    q = (D.ASK if side == 'buy' else D.BID).iloc[d][s]
    if q > 0:
        return q
    sp = D.SPR20.iloc[d][s]
    sp = sp if pd.notna(sp) else UNKNOWN_SPREAD
    return D.fs.P.iloc[d][s] * (1 + sp if side == 'buy' else 1 - sp)


def simulate(D, df, ranks, top=TOP, keep=None, lag=0, fee=FEE, honest=True):
    """Hold the top-N for 63 days in three interleaved sequences. When keep > top, existing holdings stay in the
    portfolio as long as they remain inside the top `keep` ranks (reduces bid/ask spread churn). New names are bought
    at the closing ask and exits sold at the closing bid; names kept into the next period are marked at the close."""
    fs = D.fs; P, TRI, N = fs.P, fs.TRI, fs.N
    keep = keep or top
    dates = sorted(t for t in df.t.unique() if t in ranks)
    elig = {t: set(g[g.traded >= MIN_TRADED].sym) for t, g in df.groupby('t')}
    rows = []
    for k in range(3):
        seq = [t for t in dates if (t - dates[0]) % HOLD == k * STEP] if dates else []
        picks, prev_hold = [], []
        for t in seq:
            e = t + 1 + lag
            # buyable = it had a seller's quote at the decision day's close (tomorrow's order book isn't known yet)
            ok = [s for s in ranks[t] if s in elig[t] and (not honest or D.ASK.iloc[t][s] > 0)] if e + HOLD < N else []
            if len(ok) < top:
                picks.append(None); prev_hold = []
                continue
            if keep > top and prev_hold:
                top_keep = set(ok[:keep])
                kept = [s for s in prev_hold if s in top_keep][:top]
                fill = [s for s in ok if s not in kept][:top - len(kept)]
                cur = kept + fill
            else:
                cur = ok[:top]
            picks.append(cur); prev_hold = cur
        for i, t in enumerate(seq):
            pk = picks[i]
            if pk is None:
                continue
            e = t + 1 + lag; x = e + HOLD
            prev = set(picks[i - 1] or []) if i else set()
            nxt = set(picks[i + 1] or []) if i + 1 < len(picks) else set()
            per = {}
            for s in pk:
                gross = TRI.iloc[x][s] / TRI.iloc[e][s]
                new, leaving = s not in prev, s not in nxt
                if honest and new:
                    gross *= P.iloc[e][s] / _quote(D, 'buy', e, s)
                if honest and leaving:
                    gross *= _quote(D, 'sell', x, s) / P.iloc[x][s]
                per[s] = min(gross - 1, 1.0) - fee * new - fee * leaving
            g = df[(df.t == t) & df.sym.isin(elig[t])]
            mk = float((TRI.iloc[x][g.sym] / TRI.iloc[e][g.sym] - 1).clip(upper=1.0).mean())
            rows.append({'t': t, 'seq': k, 'ret': float(np.mean(list(per.values()))), 'mkt': mk, 'per': per})
    return pd.DataFrame(rows)


def robust(sim, idx, hold):
    """Returns by the year the stocks were bought (each interleaved sequence compounded within the year, then averaged),
    and the same without the 3 stocks that added the most return over the market. A period holding only those 3 counts
    as the market. everyYearWithoutTop3: it still beat the market in every year without them."""
    ann = lambda a: (np.prod(1 + a) ** ((252 / hold) / len(a)) - 1) * 100

    def by_year(s):
        out = {}
        for y, g in s.groupby(idx[s.t.values].year):
            seqs = [(np.prod(1 + q.ret) - 1, np.prod(1 + q.mkt) - 1, len(q)) for _, q in g.groupby('seq')]
            out[str(y)] = {'ret': round(float(np.mean([r for r, _, _ in seqs])) * 100, 1),
                           'mkt': round(float(np.mean([m for _, m, _ in seqs])) * 100, 1),
                           'periods': round(float(np.mean([n for _, _, n in seqs])), 1)}
        return out

    contrib = {}
    for p, m in zip(sim.per, sim.mkt):
        for s, r in p.items():
            contrib[s] = contrib.get(s, 0.0) + (r - m) / len(p)
    c = pd.Series(contrib, dtype=float).sort_values(ascending=False)
    top3 = list(c.index[:3])
    rest = sim.assign(ret=[float(np.mean([r for s, r in p.items() if s not in top3])) if set(p) - set(top3) else m
                           for p, m in zip(sim.per, sim.mkt)])
    wo = by_year(rest)
    return {'byYear': by_year(sim), 'top3': top3,
            'top3Share': round(float(c.head(3).sum() / c.sum()) * 100) if c.sum() > 0 else None,
            'annNetWithoutTop3': round(float(np.mean([ann(g.ret.values) for _, g in rest.groupby('seq') if len(g) >= 2])), 1),
            'byYearWithoutTop3': {y: v['ret'] for y, v in wo.items()},
            'everyYearWithoutTop3': all(v['ret'] > v['mkt'] for v in wo.values())}


def summary(sim, idx, frm=None):
    s = sim if frm is None else sim[sim.t >= frm]
    if len(s) < 3:
        return None
    ann = lambda a: (np.prod(1 + a) ** ((252 / HOLD) / len(a)) - 1) * 100
    per = [(ann(g.ret.values), ann(g.mkt.values)) for _, g in s.groupby('seq') if len(g) >= 2]
    ex = s.ret - s.mkt
    half = sorted(s.t.unique())[len(s.t.unique()) // 2]
    t = ex.mean() / (ex.std() / np.sqrt(len(ex))) / np.sqrt(3) if ex.std() > 0 else 0   # the 3 sequences overlap
    return {'from': str(idx[s.t.min()].date()), 'to': str(idx[s.t.max()].date()), 'periods': int(len(s) / 3 + 0.5),
            'annNet': round(float(np.mean([p[0] for p in per])), 1), 'annMarket': round(float(np.mean([p[1] for p in per])), 1),
            'avgExcess': round(float(ex.mean()) * 100, 2), 'beatPct': round(float((ex > 0).mean()) * 100), 't': round(float(t), 2),
            'firstHalf': round(float(ex[s.t < half].mean()) * 100, 2), 'secondHalf': round(float(ex[s.t >= half].mean()) * 100, 2),
            'worstPeriod': round(float(s.ret.min()) * 100, 1), 'robust': robust(s, idx, HOLD)}


def asymmetric_rank(sub):
    """Rank Edge v2 Top 20 calm, steady-profit stocks for high +20% upside asymmetry:
    50% Edge v2 net alpha + 30% fair-value margin of safety + 20% latest quarterly profit YoY."""
    c = sub[(sub.e2_rank <= 20) & (sub.hype < 45) & (sub.noloss >= -1)].copy()
    if len(c) < 3:
        c = sub[(sub.e2_rank <= 20) & (sub.hype < 45)].copy()
    if len(c) == 0:
        return pd.Series(dtype=float)
    sc = (0.50 * c.e2_net.rank(pct=True) + 0.30 * c.mos.fillna(0).rank(pct=True)
          + 0.20 * c.q_yoy.fillna(0).rank(pct=True))
    return sc.sort_values(ascending=False)


def asymmetric_study(D, df, sc_map, idx, y26, top=5, keep=8):
    """Honest walk-forward back-test of the Asymmetric Top 5 (hold until #8) over both 3-month (63d) and 6-month (126d)
    horizons, buying at closing ask and selling at closing bid with 0.5% fees each side and dividends included."""
    fs = D.fs; P, TRI, BID, ASK, V, N = fs.P, fs.TRI, D.BID, D.ASK, fs.V, fs.N
    all_t = sorted(sc_map.keys())
    out = {'top': top, 'keep': keep,
           'rule': 'Inside Edge v2 top 20 (liquid, calm hype < 45, at most 1 loss quarter): rank by 50% Edge v2 net alpha + 30% fair-value margin of safety + 20% profit YoY; buy top 5, hold until rank drops below #8'}
    for H in (63, 126):
        step_mult = H // STEP
        rows = []
        for k in range(step_mult):
            seq = [t for i, t in enumerate(all_t) if i % step_mult == k]
            picks, prev_hold = [], []
            for t in seq:
                e = t + 1
                if e + H >= N:
                    picks.append(None); prev_hold = []; continue
                sc_t = sc_map[t].set_index('sym')
                f = fs.features(t)
                traded = (V.iloc[t - 59:t + 1] > 0).mean()
                elig = [s for s in sc_t.index if s in f.index and traded[s] >= MIN_TRADED and ASK.iloc[t][s] > 0 and P.iloc[e][s] > 0]
                if len(elig) < 15:
                    picks.append(None); prev_hold = []; continue
                sub = f.loc[elig].copy()
                sub['e2_net'] = sc_t.loc[elig, 'net']
                sub['e2_rank'] = sc_t.loc[elig, 'net'].rank(ascending=False)
                sub['hype'] = D.HYPE.iloc[t][elig].fillna(0)
                sub['mos'] = fs.MOS_REL.iloc[t][elig].fillna(0)
                ranked = list(asymmetric_rank(sub).index)
                if len(ranked) < min(3, top):
                    picks.append(None); prev_hold = []; continue
                if keep > top and prev_hold:
                    kept = [s for s in prev_hold if s in set(ranked[:keep])][:top]
                    fill = [s for s in ranked if s not in kept][:top - len(kept)]
                    cur = kept + fill
                else:
                    cur = ranked[:top]
                picks.append(cur); prev_hold = cur
            for i, t in enumerate(seq):
                pk = picks[i]
                if not pk:
                    continue
                e = t + 1; x = e + H
                prev = set(picks[i - 1] or []) if i else set()
                nxt = set(picks[i + 1] or []) if i + 1 < len(picks) else set()
                rs, hit20, end20, loss15 = {}, [], [], []
                for s in pk:
                    gross = TRI.iloc[x][s] / TRI.iloc[e][s]
                    new, leaving = s not in prev, s not in nxt
                    ask_e = _quote(D, 'buy', e, s)
                    if new:
                        gross *= P.iloc[e][s] / ask_e
                    if leaving:
                        gross *= _quote(D, 'sell', x, s) / P.iloc[x][s]
                    nr = min(gross - 1, 1.5) - FEE * new - FEE * leaving
                    rs[s] = nr
                    hit20.append(bool((BID[s].iloc[e + 1:x + 1] >= ask_e * 1.20 / ((1 - FEE) ** 2)).any()))
                    end20.append(nr >= 0.20)
                    loss15.append(nr <= -0.15)
                g = df[(df.t == t) & (df.traded >= MIN_TRADED)]
                mk = float((TRI.iloc[x][g.sym] / TRI.iloc[e][g.sym] - 1).clip(-0.6, 1.0).mean())
                rows.append({'t': t, 'seq': k, 'ret': float(np.mean(list(rs.values()))), 'mkt': mk, 'per': rs,
                             'touch20': float(np.mean(hit20)), 'end20': float(np.mean(end20)), 'loss15': float(np.mean(loss15))})
        sim = pd.DataFrame(rows)
        if len(sim) < 3:
            continue
        ex = sim.ret - sim.mkt
        ann = lambda a: (np.prod(1 + a) ** ((252 / H) / len(a)) - 1) * 100
        per = [ann(g.ret.values) for _, g in sim.groupby('seq') if len(g) >= 2]
        mper = [ann(g.mkt.values) for _, g in sim.groupby('seq') if len(g) >= 2]
        t_stat = ex.mean() / (ex.std() / np.sqrt(len(ex))) / np.sqrt(step_mult) if ex.std() > 0 else 0
        half = sorted(sim.t.unique())[len(sim.t.unique()) // 2]
        s26 = sim[sim.t >= y26]
        out[f'h{H}'] = {
            'from': str(idx[sim.t.min()].date()), 'to': str(idx[sim.t.max()].date()),
            'periods': int(len(sim) / step_mult + 0.5),
            'annNet': round(float(np.mean(per)), 1), 'annMarket': round(float(np.mean(mper)), 1),
            'avgExcess': round(float(ex.mean()) * 100, 2),
            'posPct': round(float((sim.ret > 0).mean()) * 100),
            'beatPct': round(float((ex > 0).mean()) * 100),
            't': round(float(t_stat), 2),
            'firstHalf': round(float(ex[sim.t < half].mean()) * 100, 2),
            'secondHalf': round(float(ex[sim.t >= half].mean()) * 100, 2),
            'worstPeriod': round(float(sim.ret.min()) * 100, 1),
            'touch20Pct': round(float(sim.touch20.mean()) * 100, 1),
            'end20Pct': round(float(sim.end20.mean()) * 100, 1),
            'loss15Pct': round(float(sim.loss15.mean()) * 100, 1),
            'since2026Excess': round(float((s26.ret - s26.mkt).mean()) * 100, 1) if len(s26) else None,
            'robust': robust(sim, idx, H),
        }
    return out


def study():
    import factor_study as fs
    D = Data(fs)
    df = build_rows(D)
    feats = sorted({k for ks in THEMES.values() for k in ks} | set(fs.FEATURE_LABELS) | {'rev5', 'rev21'})
    Z = zcols(df, feats)
    idx = fs.idx
    v1 = json.load(open('data/factor_study.json', encoding='utf-8'))
    split = idx.get_loc(pd.Timestamp(v1['h63']['split']))
    y26 = int(idx.searchsorted(pd.Timestamp('2026-01-01')))   # no design choice looked at 2026; reported on its own
    r1 = v1_ranks(df, Z, v1['h63']['chosen'])
    s1 = simulate(D, df, r1)
    res = {'v1': {'close': summary(simulate(D, df, r1, honest=False, fee=0.01), idx, split),
                  'honest': summary(s1, idx, split), 'honestKeep': summary(simulate(D, df, r1, keep=KEEP_RANK), idx, split),
                  'honestSkipDay': summary(simulate(D, df, r1, lag=1), idx, split), 'since2026': summary(s1, idx, y26)}}
    full_sc = None
    for name in VARIANTS:
        if name == 'full':
            rk, full_sc = walk(df, Z, name, return_scores=True)
        else:
            rk = walk(df, Z, name)
        sim = simulate(D, df, rk)
        res[name] = {'walk': summary(sim, idx), 'common': summary(sim, idx, split)}
        if name == 'full':
            sim_k = simulate(D, df, rk, keep=KEEP_RANK)
            res[name]['keepWalk'] = summary(sim_k, idx)
            res[name]['keepCommon'] = summary(sim_k, idx, split)
            res[name]['keepSince2026'] = summary(sim_k, idx, y26)
            res[name]['honestSkipDay'] = summary(simulate(D, df, rk, lag=1), idx, split)
            res[name]['top5'] = summary(simulate(D, df, rk, top=5), idx, split)
            res[name]['since2026'] = summary(sim, idx, y26)
        print(name, json.dumps(res[name]))
    print('v1', json.dumps(res['v1']))
    asym = asymmetric_study(D, df, full_sc, idx, y26)
    print('ASYMMETRIC', json.dumps(asym))
    known = df.t + 1 + HOLD + 1 <= fs.N - 1
    model = fit(df[known], Z, THEMES)
    out = {'made': str(idx[-1].date()), 'hold': HOLD, 'fee': FEE, 'step': STEP, 'selectT': SELECT_T, 'keepRank': KEEP_RANK,
           'basis': 'buy at the closing ask, sell at the closing bid, 0.5% fees each side, dividends included, top 10 held 3 months (hold buffer: keep until #15)',
           'v1Split': str(idx[split].date()), 'model': model, 'themes': THEMES, 'results': res, 'asymmetric': asym,
           'forecastOrigins': int(D.FC.dropna(how='all').index.nunique()) if len(D.FC) else 0}
    json.dump(out, open(OUT, 'w', encoding='utf-8'), indent=1, default=float)
    import test_registry
    test_registry.update(out)
    return out


def today(out, fs):
    """Score every stock with the saved v2 model on the latest close. Writes into `out` (forecasts.json)."""
    S = json.load(open(OUT, encoding='utf-8'))
    model = S['model']
    D = Data(fs)
    t = fs.N - 1
    live = [s for s in fs.syms if fs.first[s] is not None and fs.idx.get_loc(fs.first[s]) <= t - 130 and fs.P[s].iloc[t] > 0
            and (fs.V[s].iloc[t - 59:t + 1] > 0).mean() >= 0.2]
    lv = out.get('levels') or []
    mid_i = lv.index(0.5) if 0.5 in lv else 10
    fc = pd.Series({s: st['q'][-1][mid_i] / st['close'] - 1 for s, st in out.get('stocks', {}).items() if st.get('q') and st.get('close')})
    f = pd.concat([fs.features(t).loc[live], D.extra(t, live, fc)], axis=1)
    f['t'] = t; f['sym'] = live
    f = f.reset_index(drop=True)
    Zt = zcols(f, [k for ks in THEMES.values() for k in ks])
    s = score(f, Zt, model, THEMES).set_index('sym')
    ranked = s[s.traded >= MIN_TRADED].sort_values('net', ascending=False)
    rank = {k: i + 1 for i, k in enumerate(ranked.index)}
    f_idx = f.set_index('sym')
    spread = f_idx.spread
    for k, r in s.iterrows():
        if k not in out['stocks']:
            continue
        out['stocks'][k]['edge2'] = {'score': round(float(r.score)), 'zs': round(float(r.zs), 3), 'rank': rank.get(k), 'of': len(ranked),
                                     'exp': round(float(r.exp) * 100, 1), 'cost': round(float(r.cost) * 100, 1), 'net': round(float(r.net) * 100, 1),
                                     'spread': None if pd.isna(spread[k]) else round(float(spread[k]) * 100, 1),
                                     'keep': bool(rank.get(k) and rank[k] <= KEEP_RANK),
                                     'themes': {th[3:]: round(float(r[th])) for th in s.columns if th.startswith('th_') and pd.notna(r[th])}}
    # ---- Asymmetric Top 5 (consistent 3-month & 6-month +20% shortlist + passive weekly limit-order zones) ----
    elig_syms = list(ranked.index)
    sub = f_idx.loc[elig_syms].copy()
    sub['e2_net'] = ranked['net']
    sub['e2_rank'] = pd.Series(rank)
    sub['hype'] = sub['hype'].fillna(0)
    sub['mos'] = fs.MOS_REL.iloc[t][elig_syms].fillna(0)
    asym_sc = asymmetric_rank(sub)
    asym_picks = []
    for ai, sym in enumerate(asym_sc.index[:8], start=1):
        if sym not in out['stocks']:
            continue
        px = float(fs.P[sym].iloc[t])
        bid = float(D.BID[sym].iloc[t]) if pd.notna(D.BID[sym].iloc[t]) and D.BID[sym].iloc[t] > 0 else None
        ask = float(D.ASK[sym].iloc[t]) if pd.notna(D.ASK[sym].iloc[t]) and D.ASK[sym].iloc[t] > 0 else None
        mid = float(D.MID[sym].iloc[t]) if pd.notna(D.MID[sym].iloc[t]) and D.MID[sym].iloc[t] > 0 else px
        dip5 = float(-sub.at[sym, 'rev5m']) * 100 if pd.notna(sub.at[sym, 'rev5m']) else None  # actual 5d % move
        mos_v = float(sub.at[sym, 'mos']) * 100 if pd.notna(sub.at[sym, 'mos']) else None
        qy_v = float(sub.at[sym, 'q_yoy']) * 100 if pd.notna(sub.at[sym, 'q_yoy']) else None
        sp_v = float(spread[sym]) * 100 if pd.notna(spread[sym]) else None
        lim_lo = round(bid, 2) if bid else round(px * (1 - (sp_v or 3.0) / 200), 2)
        lim_hi = round(mid, 2) if mid else round(px, 2)
        if lim_lo > lim_hi:
            lim_lo, lim_hi = lim_hi, lim_lo
        entry_note = ('Mild weekly pullback — good limit-order window' if dip5 is not None and dip5 <= -1.5
                      else 'Extended this week — rest a patient bid near midpoint' if dip5 is not None and dip5 >= 4.0
                      else 'Steady — use a limit order near bid/midpoint to save the spread')
        rec = {
            'rank': ai, 'sym': sym, 'band': 'buy' if ai <= 5 else 'keep',
            'score': round(float(asym_sc[sym]) * 100), 'edge2Rank': rank.get(sym),
            'net': round(float(ranked.at[sym, 'net']) * 100, 1),
            'mos': None if mos_v is None else round(mos_v, 0),
            'qYoy': None if qy_v is None else round(qy_v, 0),
            'hype': round(float(sub.at[sym, 'hype'])),
            'spread': None if sp_v is None else round(sp_v, 1),
            'close': round(px, 2), 'bid': None if bid is None else round(bid, 2), 'ask': None if ask is None else round(ask, 2),
            'limitLo': lim_lo, 'limitHi': lim_hi,
            'dip5d': None if dip5 is None else round(dip5, 1),
            'entryNote': entry_note,
        }
        asym_picks.append(rec)
        out['stocks'][sym]['asym'] = {'rank': ai, 'band': rec['band'], 'score': rec['score'], 'limitLo': lim_lo, 'limitHi': lim_hi, 'entryNote': entry_note}
    out['asymmetric'] = {
        'picks': asym_picks,
        'stats': S.get('asymmetric') or {},
    }
    labels = {**fs.FEATURE_LABELS, **EXTRA_LABELS}
    R = S['results']
    import test_registry
    reg = test_registry._load(test_registry.PATH, {}).get('summary', {})
    out['edge2Info'] = {
        'fitTo': S['made'], 'basis': S['basis'], 'v1Split': S['v1Split'], 'keepRank': KEEP_RANK,
        'themes': {th: {'label': THEME_LABELS[th], 'weight': model['weights'].get(th, 0),
                        'signals': [{'key': k, 'label': labels.get(k, k), 'sign': model['signs'][k], **model['stats'].get(k, {})} for k in ks if k in model['signs']]}
                   for th, ks in THEMES.items()},
        'calib': model['buckets'], 'slope': model['slope'],
        'compare': {'v1Close': R['v1']['close'], 'v1': R['v1']['honest'], 'v1Keep': R['v1'].get('honestKeep'),
                    'v2': R['full']['common'], 'v2Walk': R['full']['walk'],
                    'v2Keep': R['full'].get('keepCommon'), 'v2KeepWalk': R['full'].get('keepWalk'),
                    'v2KeepSince2026': R['full'].get('keepSince2026'),
                    'v1SkipDay': R['v1']['honestSkipDay'], 'v2SkipDay': R['full'].get('honestSkipDay'), 'v2Top5': R['full'].get('top5'),
                    'v1Since2026': R['v1'].get('since2026'), 'v2Since2026': R['full'].get('since2026')},
        'ablations': {k: R[k]['common'] for k in VARIANTS if k != 'full' and k in R},
        'registry': reg,
    }
    import track_record as tr
    out['edge2Info']['track'] = tr.update(out, fs, key='edge2', log=LOG)
    return out


if __name__ == '__main__':
    study()
