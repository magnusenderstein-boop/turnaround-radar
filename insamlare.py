#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
TURNAROUND RADAR – Lokal insamlare (hemmapumpen)
Hämtar svenska bolag via yfinance från din egen dator,
räknar ut TR-24-indikatorerna och skickar automatiskt till radarn.

Användning (i Terminal på din Mac):
  python3 -m pip install yfinance pandas requests
  python3 insamlare.py --upload
"""
import json
import os
import sys
import time

try:
    import yfinance as yf
    import pandas as pd
    import requests
except ImportError:
    print("Installera först:  python3 -m pip install yfinance pandas requests")
    sys.exit(1)

RADAR_URL = os.environ.get("RADAR_URL", "https://turnaround-radar.onrender.com")
IMPORT_KEY = os.environ.get("IMPORT_KEY", "tr24-import-K7pQ92xWl5vN")

SWEDEN_TICKERS = [
    "ABB.ST","ATCO-B.ST","ALFA.ST","ALIV-SDB.ST","ASSA-B.ST","AZN.ST","BOL.ST","BURE.ST","CAPETR.ST",
    "ELUX-B.ST","ENEA.ST","ERIC-B.ST","ESSITY-B.ST","EVO.ST","GETI-B.ST","HEXA-B.ST","HUSQ-B.ST",
    "INDU-C.ST","INVE-B.ST","KINV-B.ST","LATF-B.ST","NCC-B.ST","NDA-SE.ST","NIBE-B.ST","ORX-B.ST",
    "SAAB-B.ST","SAND.ST","SCA-B.ST","SEB-A.ST","SKA-B.ST","SKF-B.ST","SSAB-B.ST","SWED-A.ST",
    "SWMA.ST","TELIA.ST","TREL-B.ST","VOLV-B.ST","SINCH.ST","HM-B.ST","SSHF.ST","MMXD2.ST",
    "NOTE.ST","TOBII.ST","OPTI.ST","PNDX-B.ST","RAY-B.ST","CORE-M.ST","BEIJ-B.ST","BILI.ST",
    "EMBRAC-B.ST","EQT.ST","FABG.ST","FMLY-B.ST","HPOL-B.ST","INSTAL.ST","KLOV-B.ST","MDEV.ST",
    "MYCR.ST","NAXS.ST","PWR.ST","RROS.ST","SHOT.ST","SOLT.ST","THIN.ST","TRUE1.ST",
    "VITR.ST","SAGAX-STO.ST","SECITS-B.ST","MORAB.ST","AAK.ST","ACAD.ST","ADDT-B.ST","AFRY.ST",
    "ALIG.ST","ARCM.ST","COOR.ST","CATE.ST","EMILB.ST","G5EN.ST","IDPEN.ST","LEO-B.ST",
]

CHART_PAUSE = 0.4
INFO_PAUSE = 0.6

def ema(series, period):
    return series.ewm(span=period, adjust=False).mean()

def rsi14(closes):
    delta = closes.diff()
    gain = delta.clip(lower=0).tail(14).mean()
    loss = (-delta.clip(upper=0)).tail(14).mean()
    if loss == 0:
        return 100.0
    return 100 - 100 / (1 + gain / loss)

def build_record(ticker, hist):
    closes = hist["Close"].dropna()
    vols = hist["Volume"].fillna(0)
    if len(closes) < 60:
        raise ValueError("för kort historik")
    px = float(closes.iloc[-1])
    n = len(closes)
    w52h = float(closes.max())
    w52l = float(closes.min())

    def mom(days):
        ref = closes.iloc[max(0, n - 1 - min(days, n - 1))]
        return (px / ref - 1) * 100

    e9, e21, e50 = ema(closes, 9), ema(closes, 21), ema(closes, 50)
    ma50 = closes.tail(50).mean()
    ma200 = closes.tail(min(200, n)).mean()
    ema9_turning = bool(e9.iloc[-1] > e9.iloc[-3] or e9.iloc[-1] > e21.iloc[-1])
    above_ma50 = bool(px > ma50 and px > e21.iloc[-1])

    m20 = closes.tail(20).mean()
    sd20 = closes.tail(20).std()
    bb_pctb = ((px - (m20 - 2 * sd20)) / (4 * sd20)) if sd20 > 0 else 0.5

    cmf = 0.0
    if n >= 21 and len(vols) >= n:
        mfv_sum = vol_sum = 0.0
        for i in range(n - 20, n):
            hi, lo, cl = closes.iloc[i], closes.iloc[i - 1], closes.iloc[i]
            mfm = ((cl - lo) - (hi - cl)) / (hi - lo) if hi > lo else 0
            mfv_sum += mfm * vols.iloc[i]
            vol_sum += vols.iloc[i]
        cmf = mfv_sum / vol_sum if vol_sum > 0 else 0.0

    up = dn = 0.0
    for i in range(n - 20, n):
        if i > 0:
            ch = closes.iloc[i] - closes.iloc[i - 1]
            if ch > 0:
                up += vols.iloc[i]
            else:
                dn += vols.iloc[i]
    vol_accum = (up / dn) if dn > 0 else (2.0 if up > 0 else 1.0)

    avg_turnover_m = vols.tail(20).mean() * px / 1e6
    pos_in_range = (px - w52l) / (w52h - w52l) if w52h > w52l else 1.0

    return {
        "ticker": ticker,
        "currency": "SEK",
        "price": px,
        "w52h": w52h,
        "w52l": w52l,
        "dropPct": (1 - px / w52h) * 100 if w52h > 0 else 0,
        "mom3": mom(63), "mom6": mom(126), "mom12": mom(252),
        "rsi14": float(rsi14(closes)),
        "aboveMA50": above_ma50,
        "ema9Turning": ema9_turning,
        "distMA200": (px / ma200 - 1) * 100 if ma200 else None,
        "bbPctB": float(bb_pctb),
        "cmf20": float(cmf),
        "volAccumRatio": float(vol_accum),
        "avgTurnoverM": float(avg_turnover_m),
        "near52wLow": bool(pos_in_range <= 0.28),
        "hist": [round(float(x), 4) for x in closes.tail(130)],
    }

def build_fundamentals(tk):
    try:
        info = tk.info or {}
    except Exception as e:
        print("info-fel:", e)
        return {}

    def g(*keys):
        for k in keys:
            v = info.get(k)
            if v is not None:
                return v
        return None

    market_cap = g("marketCap")
    ps = g("priceToSalesTrailing12Months")
    ev = g("enterpriseValue")
    evs = (ev / market_cap) * ps if (ev and market_cap and ps) else None

    solidity = gm_trend = om_trend = inv_trend = debt_trend = None
    try:
        bs = tk.balance_sheet
        if bs is not None and not bs.empty:
            eq = bs.loc["Total Stockholder Equity"] if "Total Stockholder Equity" in bs.index else None
            ta = bs.loc["Total Assets"] if "Total Assets" in bs.index else None
            if eq is not None and ta is not None and ta.iloc[0]:
                solidity = float(eq.iloc[0] / ta.iloc[0]) * 100
            inv = bs.loc["Inventory"] if "Inventory" in bs.index else None
            if inv is not None and len(inv) >= 2 and inv.iloc[1]:
                inv_trend = (inv.iloc[0] / inv.iloc[1] - 1) * 100
            debt = bs.loc["Total Debt"] if "Total Debt" in bs.index else None
            if debt is not None and len(debt) >= 2 and debt.iloc[1]:
                debt_trend = (debt.iloc[0] / debt.iloc[1] - 1) * 100
    except Exception as e:
        print("balansräkningsfel:", e)

    try:
        inc = tk.quarterly_income_stmt
        if inc is not None and not inc.empty:
            rev = inc.loc["Total Revenue"] if "Total Revenue" in inc.index else None
            gp = inc.loc["Gross Profit"] if "Gross Profit" in inc.index else None
            oi = inc.loc["Operating Income"] if "Operating Income" in inc.index else None
            if rev is not None and gp is not None and len(gp) >= 2 and rev.iloc[0] and rev.iloc[1]:
                gm_trend = (gp.iloc[0]/rev.iloc[0] - gp.iloc[1]/rev.iloc[1]) * 100
            if rev is not None and oi is not None and len(oi) >= 2 and rev.iloc[0] and rev.iloc[1]:
                om_trend = (oi.iloc[0]/rev.iloc[0] - oi.iloc[1]/rev.iloc[1]) * 100
    except Exception as e:
        print("resultaträkningsfel:", e)

    ocf = g("operatingCashflow", "freeCashFlow")
    roa = g("returnOnAssets")

    return {
        "name": g("shortName", "longName") or "",
        "mcap": market_cap,
        "exchange": g("exchangeName", "fullExchangeName") or "",
        "ps": ps,
        "evs": evs,
        "pe": g("trailingPE"),
        "solidity": solidity,
        "cr": g("currentRatio"),
        "ocfFlag": ("positive" if ocf > 0 else "negative") if ocf is not None else None,
        "gmTrend": gm_trend,
        "omTrend": om_trend,
        "invTrend": inv_trend,
        "debtTrend": debt_trend,
        "analystTarget": g("targetMeanPrice"),
        "analystCount": g("numberOfAnalystOpinions"),
        "recKey": g("recommendationKey"),
        "recMean": g("recommendationMean"),
        "roaPct": roa * 100 if roa is not None else None,
    }

def main():
    upload = "--upload" in sys.argv
    tickers = SWEDEN_TICKERS
    print(f"Turnaround Radar-insamlare: {len(tickers)} svenska bolag")
    print("=" * 60)

    companies, errors = [], []
    for i, t in enumerate(tickers, 1):
        print(f"[{i}/{len(tickers)}] {t} ...", end=" ", flush=True)
        try:
            tk = yf.Ticker(t)
            hist = tk.history(period="1y", interval="1d")
            rec = build_record(t, hist)
            time.sleep(INFO_PAUSE)
            rec.update(build_fundamentals(tk))
            companies.append(rec)
            print("OK (" + (rec.get("name") or "")[:24] + ")")
        except Exception as e:
            errors.append(f"{t}: {e}")
            print("FEL:", e)
        time.sleep(CHART_PAUSE)

    payload = {
        "lastRun": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "companies": companies,
    }
    with open("radar_data.json", "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False)
    print("=" * 60)
    print(f"Klart: {len(companies)} bolag, {len(errors)} fel -> radar_data.json")

    if upload:
        print("Laddar upp till", RADAR_URL, "...")
        r = requests.post(
            RADAR_URL.rstrip("/") + "/api/import",
            headers={"X-Import-Key": IMPORT_KEY},
            json=payload,
            timeout=180,
        )
        print("Server-svar:", r.status_code, r.text[:200])

if __name__ == "__main__":
    main()
