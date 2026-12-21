import json
import math
import os
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime
from urllib import request, error

import yfinance as yf

# ---- INSTÄLLNINGAR ----
SERVER_URL = "https://turnaround-radar.onrender.com/api/import"
IMPORT_KEY = os.environ.get("IMPORT_KEY", "")
OUTPUT_FILE = "radar_data.json"
TICKERS_FILE = "tickers.txt"
MAX_WORKERS = 6
CHUNK_SIZE = 100


def load_tickers(path=TICKERS_FILE):
    if not os.path.exists(path):
        print(f"Hittade inte {path}, använder liten reservlista.")
        return ["ABB.ST", "VOLV-B.ST", "ELUX-B.ST", "NOVO-B.CO", "AAPL", "MSFT"]
    with open(path, "r", encoding="utf-8") as f:
        seen = set()
        out = []
        for line in f:
            s = line.strip()
            if s and not s.startswith("#") and s not in seen:
                seen.add(s)
                out.append(s)
        return out


def clean(val):
    if val is None:
        return None
    try:
        f = float(val)
        if math.isnan(f) or math.isinf(f):
            return None
        return round(f, 4)
    except (TypeError, ValueError):
        return None


def safe_div(a, b):
    try:
        if a is None or b is None:
            return None
        b = float(b)
        if b == 0:
            return None
        return float(a) / b
    except Exception:
        return None


def ema(series, span):
    return series.ewm(span=span, adjust=False).mean()


def cutler_rsi(close, period=14):
    if len(close) < period + 1:
        return None
    delta = close.diff()
    gain = delta.clip(lower=0).rolling(period).mean()
    loss = (-delta.clip(upper=0)).rolling(period).mean()
    last_gain = gain.iloc[-1]
    last_loss = loss.iloc[-1]
    if last_loss == 0:
        return 100.0 if last_gain > 0 else 50.0
    rs = last_gain / last_loss
    return float(100.0 - (100.0 / (1.0 + rs)))


def get_row_values(df, candidates):
    if df is None or df.empty:
        return None, None
    for name in candidates:
        if name in df.index:
            row = df.loc[name].dropna()
            if len(row) >= 2:
                return float(row.iloc[0]), float(row.iloc[1])
            elif len(row) == 1:
                return float(row.iloc[0]), None
    return None, None


def collect_ticker(symbol):
    t = yf.Ticker(symbol)
    hist_df = t.history(period="1y", interval="1d", repair=True)
    if hist_df is None or len(hist_df) < 60:
        return None

    close = hist_df["Close"].dropna()
    high = hist_df["High"].reindex(close.index).fillna(close)
    low = hist_df["Low"].reindex(close.index).fillna(close)
    vol = hist_df["Volume"].reindex(close.index).fillna(0)

    if len(close) < 60:
        return None

    price = float(close.iloc[-1])
    w52h = float(high.max())
    w52l = float(low.min())
    drop_pct = ((1.0 - price / w52h) * 100.0) if w52h > 0 else None

    def mom(days):
        if len(close) > days and close.iloc[-1 - days] > 0:
            return (price / float(close.iloc[-1 - days]) - 1.0) * 100.0
        return None

    mom3 = mom(63)
    mom6 = mom(126)
    mom12 = mom(min(252, len(close) - 1))
    rsi14 = cutler_rsi(close, 14)

    sma50 = float(close.rolling(50).mean().iloc[-1]) if len(close) >= 50 else None
    ema21_s = ema(close, 21)
    ema9_s = ema(close, 9)
    ema21 = float(ema21_s.iloc[-1])
    above_ma50 = bool(sma50 is not None and price > sma50 and price > ema21)
    ema9_turning = bool(
        (len(ema9_s) >= 3 and ema9_s.iloc[-1] > ema9_s.iloc[-3])
        or (ema9_s.iloc[-1] > ema21_s.iloc[-1])
    )

    sma200 = float(close.rolling(200).mean().iloc[-1]) if len(close) >= 200 else None
    dist_ma200 = ((price / sma200 - 1.0) * 100.0) if sma200 and sma200 > 0 else None

    bb_pct_b = None
    if len(close) >= 20:
        c20 = close.iloc[-20:]
        m20 = float(c20.mean())
        s20 = float(c20.std(ddof=0))
        if s20 > 0:
            bb_pct_b = (price - (m20 - 2 * s20)) / (4 * s20)

    cmf20 = None
    if len(close) >= 20:
        h20 = high.iloc[-20:]
        l20 = low.iloc[-20:]
        c20 = close.iloc[-20:]
        v20 = vol.iloc[-20:]
        hl = (h20 - l20).replace(0, float("nan"))
        mfm = ((c20 - l20) - (h20 - c20)) / hl
        vsum = float(v20.sum())
        if vsum > 0:
            cmf20 = float((mfm.fillna(0) * v20).sum() / vsum)

    vol_accum = None
    if len(close) >= 21:
        chg = close.diff().iloc[-20:]
        v20 = vol.iloc[-20:]
        up_v = float(v20[chg > 0].sum())
        dn_v = float(v20[chg < 0].sum())
        if dn_v > 0:
            vol_accum = up_v / dn_v

    avg_turnover_m = float((close.iloc[-20:] * vol.iloc[-20:]).mean()) / 1_000_000.0 if len(close) >= 20 else None
    pos_52w = safe_div(price -
