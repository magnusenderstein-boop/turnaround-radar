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
    pos_52w = safe_div(price - w52l, w52h - w52l)
    near_52w_low = bool(pos_52w is not None and pos_52w <= 0.28)
    hist_list = [round(float(x), 2) for x in close.iloc[-130:].tolist()]

    info = {}
    try:
        info = t.info or {}
    except Exception:
        pass

    name = info.get("shortName") or info.get("longName") or symbol
    currency = info.get("currency") or "SEK"
    exchange = info.get("exchange") or ""
    mcap = info.get("marketCap")
    ev = info.get("enterpriseValue")
    pe = info.get("trailingPE") or info.get("forwardPE")
    cr = info.get("currentRatio")
    analyst_target = info.get("targetMeanPrice")
    analyst_count = info.get("numberOfAnalystOpinions")
    rec_key = info.get("recommendationKey")
    rec_mean = info.get("recommendationMean")
    roa = info.get("returnOnAssets")
    roa_pct = roa * 100.0 if roa is not None else None
    analyst_upside = ((float(analyst_target) / price - 1.0) * 100.0) if (analyst_target and price > 0) else None

    bs = getattr(t, "balance_sheet", None)
    inc = getattr(t, "income_stmt", None)
    cf = getattr(t, "cashflow", None)

    rev_now, rev_prev = get_row_values(inc, ["Total Revenue", "Operating Revenue"])
    gp_now, gp_prev = get_row_values(inc, ["Gross Profit"])
    op_now, op_prev = get_row_values(inc, ["Operating Income", "EBIT"])

    rev_growth = None
    if rev_now is not None and rev_prev and rev_prev > 0:
        rev_growth = (rev_now / rev_prev - 1.0) * 100.0
    elif info.get("revenueGrowth") is not None:
        rev_growth = float(info["revenueGrowth"]) * 100.0

    ps = safe_div(mcap, rev_now)
    if ps is not None and ps <= 0:
        ps = None
    evs = None
    if ps is not None and ev is not None and mcap and mcap > 0:
        evs = (float(ev) / float(mcap)) * ps
        if evs <= 0:
            evs = None

    gm_trend = ((gp_now / rev_now - gp_prev / rev_prev) * 100.0) if (gp_now is not None and gp_prev is not None and rev_now and rev_prev) else None
    om_trend = ((op_now / rev_now - op_prev / rev_prev) * 100.0) if (op_now is not None and op_prev is not None and rev_now and rev_prev) else None

    eq_now, _ = get_row_values(bs, ["Stockholders Equity", "Total Equity Gross Minority Interest", "Common Stock Equity"])
    assets_now, _ = get_row_values(bs, ["Total Assets"])
    solidity = safe_div(eq_now, assets_now)
    if solidity is not None:
        solidity *= 100.0

    inv_now, inv_prev = get_row_values(bs, ["Inventory"])
    inv_trend = ((inv_now / inv_prev - 1.0) * 100.0) if (inv_now is not None and inv_prev) else None
    debt_now, debt_prev = get_row_values(bs, ["Total Debt", "Long Term Debt"])
    debt_trend = ((debt_now / debt_prev - 1.0) * 100.0) if (debt_now is not None and debt_prev) else None

    ocf_now, _ = get_row_values(cf, ["Operating Cash Flow", "Total Cash From Operating Activities"])
    ocf_flag = ("positive" if ocf_now > 0 else "negative") if ocf_now is not None else None

    fcf_now, _ = get_row_values(cf, ["Free Cash Flow"])
    if fcf_now is None and ocf_now is not None:
        capex_now, _ = get_row_values(cf, ["Capital Expenditure", "Purchase Of PPE"])
        if capex_now is not None:
            fcf_now = ocf_now - abs(capex_now)
    fcf_flag = ("positive" if fcf_now > 0 else "negative") if fcf_now is not None else None

    return {
        "ticker": symbol,
        "name": name,
        "currency": currency,
        "exchange": exchange,
        "mcap": clean(mcap),
        "price": clean(price),
        "w52h": clean(w52h),
        "w52l": clean(w52l),
        "dropPct": clean(drop_pct),
        "mom3": clean(mom3),
        "mom6": clean(mom6),
        "mom12": clean(mom12),
        "rsi14": clean(rsi14),
        "aboveMA50": above_ma50,
        "ema9Turning": ema9_turning,
        "distMA200": clean(dist_ma200),
        "bbPctB": clean(bb_pct_b),
        "cmf20": clean(cmf20),
        "volAccumRatio": clean(vol_accum),
        "avgTurnoverM": clean(avg_turnover_m),
        "near52wLow": near_52w_low,
        "hist": hist_list,
        "ps": clean(ps),
        "evs": clean(evs),
        "pe": clean(pe),
        "solidity": clean(solidity),
        "cr": clean(cr),
        "ocfFlag": ocf_flag,
        "fcf": clean(fcf_now),
        "fcfFlag": fcf_flag,
        "revGrowth": clean(rev_growth),
        "gmTrend": clean(gm_trend),
        "omTrend": clean(om_trend),
        "invTrend": clean(inv_trend),
        "debtTrend": clean(debt_trend),
        "analystTarget": clean(analyst_target),
        "analystUpside": clean(analyst_upside),
        "analystCount": int(analyst_count) if analyst_count else None,
        "recKey": rec_key,
        "recMean": clean(rec_mean),
        "roaPct": clean(roa_pct),
    }


def upload_in_chunks(companies):
    if not IMPORT_KEY:
        print("Hoppar över uppladdning: IMPORT_KEY saknas.")
        return
    total = len(companies)
    last_run = datetime.now().isoformat(timespec="seconds")
    for start in range(0, total, CHUNK_SIZE):
        chunk = companies[start:start + CHUNK_SIZE]
        payload = {"lastRun": last_run, "companies": chunk}
        body = json.dumps(payload, ensure_ascii=False, allow_nan=False).encode("utf-8")
        req = request.Request(
            SERVER_URL,
            data=body,
            method="POST",
            headers={"Content-Type": "application/json", "X-Import-Key": IMPORT_KEY},
        )
        try:
            with request.urlopen(req, timeout=90) as resp:
                print(f"Batch {start + 1}–{start + len(chunk)}/{total}: {resp.status}")
        except error.HTTPError as e:
            print(f"[FEL] Batch {start + 1}–{start + len(chunk)}: {e.code} {e.read().decode('utf-8', errors='ignore')}")
        except Exception as e:
            print(f"[FEL] Batch {start + 1}–{start + len(chunk)}: {e}")


def main():
    tickers = load_tickers()
    print(f"Hämtar {len(tickers)} bolag via yfinance (max {MAX_WORKERS} trådar)...")
    companies = []
    done = 0
    with ThreadPoolExecutor(max_workers=MAX_WORKERS) as ex:
        futures = {ex.submit(collect_ticker, sym): sym for sym in tickers}
        for fut in as_completed(futures):
            sym = futures[fut]
            done += 1
            try:
                row = fut.result()
                if row:
                    companies.append(row)
            except Exception as e:
                print(f"  [FEL] {sym}: {e}")
            if done % 25 == 0 or done == len(tickers):
                print(f"  Framsteg: {done}/{len(tickers)} ({len(companies)} godkända)")

    payload = {
        "lastRun": datetime.now().isoformat(timespec="seconds"),
        "companies": companies,
    }
    body = json.dumps(payload, ensure_ascii=False, allow_nan=False).encode("utf-8")
    with open(OUTPUT_FILE, "wb") as f:
        f.write(body)
    print(f"Sparade {len(companies)} bolag till {OUTPUT_FILE}")

    upload_in_chunks(companies)


if __name__ == "__main__":
    main()
