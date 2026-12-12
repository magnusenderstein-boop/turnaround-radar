#!/usr/bin/env node
/* ============================================================
   TURNAROUND RADAR v3 – PoC-server
   Node utan externa paket. Kör: node server.js  (PORT sätts av Render)
   Endpoints:
     GET  /                 → frontend (index.html)
     GET  /api/data         → {lastRun, running, progress, companies:[...]}
     POST /api/refresh      → startar ny skanning (om ingen pågår)
     GET  /api/company/:t   → detalj inkl. kurshistorik
     GET  /api/fmp-test     → diagnostik: testar FMP stable-API från servern
     GET  /health           → {"ok":true,...}
   Pipeline (vid refresh):
     Fas 1: Yahoo chart (1y) för HELA universumet → tekniska indikatorer + förpoäng
     Fas 2: Yahoo quoteSummary → fundamentaltal (fallback: FMP stable)
            Urval: topp 30 + de 10 bästa USA-bolagen (FMP:s gratisplan täcker USA)
   Cache/persistens: data.json på disk (överlever omstart inom instansen)
   ============================================================ */
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 3000;
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const CHART_PAUSE_MS = 320;        // artighet mot Yahoo
const SUMMARY_PAUSE_MS = 900;
const DETAIL_N = 40;                // antal bolag som får fundamentaldatat i fas 2
const DATA_FILE = path.join(__dirname, "radar_data.json");

/* ---------- PoC-universum (ersätts med 1 145-listan i Beta 1) ---------- */
const POC_TICKERS = [
  // Sverige
  "ABB.ST","ATCO-B.ST","ALFA.ST","ALIV-SDB.ST","ASSA-B.ST","AZN.ST","BOL.ST","BURE.ST","CAPETR.ST",
  "ELUX-B.ST","ENEA.ST","ERIC-B.ST","ESSITY-B.ST","EVO.ST","GETI-B.ST","HEXA-B.ST","HUSQ-B.ST",
  "INDU-C.ST","INVE-B.ST","KINV-B.ST","LATF-B.ST","NCC-B.ST","NDA-SE.ST","NIBE-B.ST","ORX-B.ST",
  "SAAB-B.ST","SAND.ST","SCA-B.ST","SEB-A.ST","SKA-B.ST","SKF-B.ST","SSAB-B.ST","SWED-A.ST",
  "SWMA.ST","TELIA.ST","TREL-B.ST","VOLV-B.ST","SINCH.ST","HM-B.ST","SSHF.ST","MMXD2.ST",
  "NOTE.ST","TOBII.ST","OPTI.ST","PNDX-B.ST","RAY-B.ST","CORE-M.ST","BEIJ-B.ST","BILI.ST",
  "EMBRAC-B.ST","EQT.ST","FABG.ST","FMLY-B.ST","HPOL.ST","INSTAL.ST","KLOV-B.ST","MDEV.ST",
  "MYCR.ST","NAXS.ST","PWR.ST","RROS.ST","SHOT.ST","SOLT.ST","THIN.ST","TREL-B.ST","TRUE1.ST",
  "VITR.ST","SAGAX-STO.ST","SECITS-B.ST","MORAB.ST","AAK.ST","ACAD.ST","ADDT-B.ST","AFRY.ST",
  "ALIG.ST","ARCM.ST","COOR.ST","CATE.ST","EMILB.ST","G5EN.ST","IDPEN.ST","LEO-B.ST",
  // Norden
  "EQNR.OL","DNB.OL","NHY.OL","YAR.OL","MOWI.OL","TEL.OL","ORK.OL","NEL.OL","AKRBP.OL","BELCO.OL",
  "NOVO-B.CO","DSV.CO","MAERSK-B.CO","VWS.CO","TRYG.CO","ROCK-B.CO","PNDORA.CO","AMBU.CO","ORSTED.CO","GN.CO",
  "NESTE.HE","FORTUM.HE","UPM.HE","WRT1V.HE","NOKIA.HE","NDA-FI.HE","CARG1V.HE","OUT1V.HE",
  // International (TR-24-listan)
  "VFC","PYPL","SBUX","NKE","MMM","INTC","BA","EL","WBD","PUM.DE","BAYN.DE","ADS.DE","CON.DE",
  "ZAL.DE","BRBY.L","VOD.L","RR.L","PHIA.AS","TKWY.AS"
];

/* ---------- State ---------- */
const state = {
  companies: new Map(),   // ticker -> record
  running: false,
  progress: {phase: 0, done: 0, total: 0, label: ""},
  lastRun: null,
  errors: []
};

function loadPersisted() {
  try {
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    if (raw && Array.isArray(raw.companies)) {
      raw.companies.forEach(c => state.companies.set(c.ticker, c));
      state.lastRun = raw.lastRun || null;
      console.log("Laddade " + raw.companies.length + " bolag från radar_data.json");
    }
  } catch (e) { /* ingen fil ännu */ }
}
function persist() {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify({
      lastRun: state.lastRun,
      companies: [...state.companies.values()]
    }));
  } catch (e) { console.warn("Persistens misslyckades:", e.message); }
}

/* ---------- Yahoo-hämtning ---------- */
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------- Yahoo cookie + crumb (krävs för quoteSummary/fundamentaldata) ---------- */
let yahooCrumb = null, yahooCookie = null, crumbFetchedAt = 0;
async function getYahooCrumb(force = false) {
  // Crumb är giltlig länge; hämta ny högst var 30:e minut eller vid force
  if (!force && yahooCrumb && (Date.now() - crumbFetchedAt) < 30 * 60 * 1000) return yahooCrumb;
  const cookieUrls = ["https://fc.yahoo.com", "https://finance.yahoo.com/quote/%5EOMX/", "https://finance.yahoo.com"];
  for (const cu of cookieUrls) {
    try {
      // Steg 1: hämta cookie
      const c1 = await fetch(cu, { headers: { "User-Agent": UA }, redirect: "follow" });
      const setCookies = [];
      try {
        const sc = c1.headers.getSetCookie ? c1.headers.getSetCookie() : [c1.headers.get("set-cookie") || ""];
        sc.forEach(s => { if (s) setCookies.push(s.split(";")[0]); });
      } catch (_) {}
      if (c1.headers.get("set-cookie")) {
        String(c1.headers.get("set-cookie")).split(/,(?=[^;]+=)/).forEach(s => {
          const p = s.split(";")[0]; if (p) setCookies.push(p);
        });
      }
      const cookie = [...new Set(setCookies)].join("; ");
      if (cookie) yahooCookie = cookie;
      // Steg 2: hämta crumb med (ev.) cookien
      const c2 = await fetch("https://query1.finance.yahoo.com/v1/test/getcrumb", {
        headers: { "User-Agent": UA, "Cookie": yahooCookie || cookie || "", "Accept": "*/*" }
      });
      console.log("Crumb-försök via " + cu + ": HTTP " + c2.status + ", cookie-längd " + (yahooCookie || cookie || "").length);
      if (c2.ok) {
        const crumb = (await c2.text()).trim();
        if (crumb && crumb.length < 32 && !crumb.includes("<")) {
          yahooCrumb = crumb; crumbFetchedAt = Date.now();
          console.log("Yahoo-crumb hämtad: " + crumb);
          return yahooCrumb;
        }
        console.log("Crumb-svar ogiltigt: " + crumb.slice(0, 80));
      }
    } catch (e) { console.log("Crumb-försök via " + cu + " misslyckades: " + (e.message || e)); }
  }
  return yahooCrumb;
}

async function yahooGet(urlPath, tries = 3) {
  const hosts = ["query1.finance.yahoo.com", "query2.finance.yahoo.com"];
  let lastErr;
  for (let a = 0; a < tries; a++) {
    try {
      let p = urlPath;
      // Lägg till crumb för v10-anrop (fundamentaldata) om det finns
      if (urlPath.startsWith("/v10/")) {
        const crumb = await getYahooCrumb(a > 0);
        if (crumb) p += (p.includes("?") ? "&" : "?") + "crumb=" + encodeURIComponent(crumb);
      }
      const res = await fetch("https://" + hosts[a % 2] + p, {
        headers: { "User-Agent": UA, "Accept": "application/json" }
      });
      if (!res.ok) throw new Error("HTTP " + res.status);
      const text = await res.text();
      if (!text || text.length < 20) throw new Error("tomt svar");
      return JSON.parse(text);
    } catch (e) { lastErr = e; await sleep(800); }
  }
  throw lastErr || new Error("hämtning misslyckades");
}

/* ---------- Tekniska beräkningar (fas 1) ---------- */
function ema(arr, period) {
  const k = 2 / (period + 1);
  const out = new Array(arr.length).fill(null);
  let prev = null;
  for (let i = 0; i < arr.length; i++) {
    prev = prev === null ? arr[i] : arr[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}
function sma(arr, period) {
  const out = new Array(arr.length).fill(null);
  for (let i = period - 1; i < arr.length; i++) {
    let s = 0;
    for (let j = i - period + 1; j <= i; j++) s += arr[j];
    out[i] = s / period;
  }
  return out;
}

async function fetchChart(ticker) {
  const j = await yahooGet("/v8/finance/chart/" + encodeURIComponent(ticker) + "?range=1y&interval=1d");
  const r = j.chart && j.chart.result && j.chart.result[0];
  if (!r || !r.meta) throw new Error("inga chartdata");
  const q = (r.indicators.quote && r.indicators.quote[0]) || {};
  const closesRaw = q.close || [];
  const volsRaw = q.volume || [];
  const closes = closesRaw.filter(v => v != null && !isNaN(v)).map(Number);
  if (closes.length < 60) throw new Error("för kort historik");
  const vols = volsRaw.map(v => (v == null || isNaN(v)) ? 0 : Number(v));
  const px = (r.meta.regularMarketPrice != null) ? Number(r.meta.regularMarketPrice) : closes[closes.length - 1];
  const n = closes.length;
  const w52h = Number(r.meta.fiftyTwoWeekHigh) || Math.max(...closes);
  const w52l = Number(r.meta.fiftyTwoWeekLow) || Math.min(...closes);
  const ref = d => closes.length > d ? closes[n - 1 - d] : closes[0];
  const mom = d => (px / ref(Math.min(d, n)) - 1) * 100;

  // RSI14
  let gains = 0, losses = 0;
  for (let i = n - 14; i < n; i++) { if (i > 0) { const ch = closes[i] - closes[i - 1]; ch > 0 ? gains += ch : losses -= ch; } }
  const rsi14 = losses === 0 ? 100 : 100 - 100 / (1 + (gains / 14) / (losses / 14));

  const ma50 = sma(closes, 50)[n - 1];
  const ma200 = sma(closes, Math.min(200, n))[n - 1];
  const e9 = ema(closes, 9), e21 = ema(closes, 21), e50 = ema(closes, 50);
  // EMA9 bottnar/vänder: stigande senaste 3 stegen eller över EMA21
  const ema9Turning = e9[n - 1] > e9[n - 3] || e9[n - 1] > e21[n - 1];
  const aboveMA50 = px > ma50 && px > e21[n - 1];
  const distMA200 = ma200 ? (px / ma200 - 1) * 100 : null;

  // Bollinger %B (20)
  const s20 = sma(closes, 20);
  const m20 = s20[n - 1];
  let sd20 = 0;
  for (let i = n - 20; i < n; i++) sd20 += Math.pow(closes[i] - m20, 2);
  sd20 = Math.sqrt(sd20 / 20);
  const bbPctB = sd20 > 0 ? ((px - (m20 - 2 * sd20)) / (4 * sd20)) : 0.5;

  // CMF20 + volymackumulation
  let cmf = 0;
  if (vols.length >= n && n >= 20) {
    let mfvSum = 0, volSum = 0;
    for (let i = n - 20; i < n; i++) {
      const hi = closes[i], lo = closes[i - 1] || closes[i], cl = closes[i];
      const mfm = (hi - lo) > 0 ? ((cl - lo) - (hi - cl)) / (hi - lo) : 0;
      mfvSum += mfm * vols[i]; volSum += vols[i];
    }
    cmf = volSum > 0 ? mfvSum / volSum : 0;
  }
  let volAccum = 0;
  {
    let up = 0, dn = 0;
    for (let i = n - 20; i < n; i++) {
      if (i > 0) { const ch = closes[i] - closes[i - 1]; ch > 0 ? up += vols[i] : dn += vols[i]; }
    }
    volAccum = dn > 0 ? up / dn : (up > 0 ? 2 : 1);
  }
  const avgTurnoverM = (vols.slice(-20).reduce((a, b) => a + b, 0) / 20) * px / 1e6;
  const posInRange = w52h > w52l ? (px - w52l) / (w52h - w52l) : 1;
  const dropPct = w52h > 0 ? (1 - px / w52h) * 100 : 0;

  return {
    ticker, name: r.meta.shortName || r.meta.longName || ticker, currency: r.meta.currency || "",
    mcap: r.meta.marketCapVal || null, exchange: r.meta.fullExchangeName || r.meta.exchangeName || "",
    price: px, w52h, w52l, dropPct,
    mom3: mom(63), mom6: mom(126), mom12: mom(252), rsi14,
    aboveMA50, ema9Turning, distMA200, bbPctB, cmf20: cmf, volAccumRatio: volAccum,
    avgTurnoverM, near52wLow: posInRange <= 0.28,
    hist: closes.slice(-130)
  };
}

/* ---------- Fundamentaltal (fas 2) ---------- */
const FMP_KEY = process.env.FMP_API_KEY || "";

/* Plan C v4: FMP:s nya "stable"-API (legacy /api/v3 stängt för nya gratisnycklar).
   Rätt basadress: https://financialmodelingprep.com/stable/... (INTE site.financialmodelingprep.com).
   OBS: gratisplanen täcker främst USA-bolag; nordiska tickers kan ge 403/plan-fel. */
async function fmpFetch(url) {
  const res = await fetch(url, { headers: { "Accept": "application/json" } });
  if (!res.ok) throw new Error("HTTP " + res.status);
  const j = await res.json();
  if (j && !Array.isArray(j) && j["Error Message"]) throw new Error(String(j["Error Message"]).slice(0, 90));
  return j;
}

async function fmpTry(candidates, ticker, label) {
  let lastErr = null;
  for (const c of candidates) {
    const url = c.replace("{S}", encodeURIComponent(ticker))
      .replace("{K}", encodeURIComponent(FMP_KEY));
    try {
      const j = await fmpFetch(url);
      const arr = Array.isArray(j) ? j : [j];
      if (arr.length && arr[0]) {
        console.log("FMP-källa " + label + ": " + c.split("?")[0]);
        return arr;
      }
      lastErr = new Error("tomt svar");
    } catch (e) { lastErr = e; }
  }
  console.log("FMP " + label + " misslyckades för " + ticker + ": " + (lastErr && lastErr.message || lastErr));
  return [];
}

async function fetchSummaryFMP(ticker) {
  if (!FMP_KEY) throw new Error("FMP_API_KEY saknas");
  const [quoteA, raA, kmA, bsA, incA] = await Promise.all([
    fmpTry(["https://financialmodelingprep.com/stable/quote?symbol={S}&apikey={K}",
            "https://financialmodelingprep.com/api/v3/quote/{S}?apikey={K}"], ticker, "quote"),
    fmpTry(["https://financialmodelingprep.com/stable/ratios-ttm?symbol={S}&apikey={K}",
            "https://financialmodelingprep.com/stable/ratios?symbol={S}&apikey={K}",
            "https://financialmodelingprep.com/api/v3/ratios-ttm/{S}?apikey={K}"], ticker, "ratios"),
    fmpTry(["https://financialmodelingprep.com/stable/key-metrics-ttm?symbol={S}&apikey={K}",
            "https://financialmodelingprep.com/stable/key-metrics?symbol={S}&apikey={K}",
            "https://financialmodelingprep.com/api/v3/key-metrics-ttm/{S}?apikey={K}"], ticker, "key-metrics"),
    fmpTry(["https://financialmodelingprep.com/stable/balance-sheet-statement?symbol={S}&period=annual&limit=2&apikey={K}",
            "https://financialmodelingprep.com/api/v3/balance-sheet-statement/{S}?limit=2&apikey={K}"], ticker, "balans"),
    fmpTry(["https://financialmodelingprep.com/stable/income-statement?symbol={S}&period=annual&limit=2&apikey={K}",
            "https://financialmodelingprep.com/api/v3/income-statement/{S}?limit=2&apikey={K}"], ticker, "resultat")
  ]);
  const q = quoteA[0] || {};
  const ra = raA[0] || {};
  const km = kmA[0] || {};
  const bs = bsA.filter(Boolean);
  const inc = incA.filter(Boolean);

  if (!q.symbol && !ra.symbol && !km.symbol && !bs.length && !inc.length) {
    throw new Error("FMP tomt svar (ticker-format eller plan?)");
  }

  // Tolerant fältval: hanterar både camelCase och snake_case samt TTM/varianter
  const pick = (o, keys) => { for (const k of keys) if (o && o[k] != null) return o[k]; return null; };
  const ps = pick(ra, ["priceToSalesRatioTTM", "price_to_sales_ratio_ttm", "priceToSalesRatio"])
          ?? pick(km, ["priceToSalesRatioTTM", "price_to_sales_ratio_ttm", "priceToSalesRatio"]);
  const evs = pick(ra, ["evToSalesRatioTTM", "ev_to_sales_ratio_ttm", "evToSalesRatio"])
           ?? pick(km, ["evToSalesRatioTTM", "ev_to_sales_ratio_ttm", "evToSalesRatio"]);
  const pe = pick(q, ["peRatio", "pe_ratio"]) ?? pick(ra, ["peRatioTTM", "pe_ratio_ttm"]);
  const cr = pick(ra, ["currentRatioTTM", "current_ratio_ttm", "currentRatio"])
          ?? pick(km, ["currentRatioTTM", "current_ratio_ttm"]);
  const roaRaw = pick(ra, ["returnOnAssetsTTM", "return_on_assets_ttm"])
              ?? pick(km, ["roaTTM", "roa_ttm", "returnOnAssetsTTM"]);
  const roaPct = roaRaw != null ? roaRaw * 100 : null;

  const b0 = bs[0] || {};            // FMP listar senaste först
  const b1 = bs[1] || {};
  const eq0 = pick(b0, ["totalStockholdersEquity", "total_stockholders_equity", "totalEquity"]);
  const ta0 = pick(b0, ["totalAssets", "total_assets"]);
  const solidity = (eq0 != null && ta0) ? (eq0 / ta0) * 100 : null;

  const fcf = pick(km, ["freeCashFlowTTM", "free_cash_flow_ttm"]);
  const ocfFlag = fcf == null ? null : (fcf > 0 ? "positive" : "negative");

  const gm = x => { const r = pick(x, ["revenue"]), gp = pick(x, ["grossProfit", "gross_profit"]); return (r > 0 && gp != null) ? gp / r : null; };
  const om = x => { const r = pick(x, ["revenue"]), oi = pick(x, ["operatingIncome", "operating_income"]); return (r > 0 && oi != null) ? oi / r : null; };
  const gmTrend = (inc.length >= 2 && gm(inc[0]) != null && gm(inc[1]) != null) ? (gm(inc[0]) - gm(inc[1])) * 100 : null;
  const omTrend = (inc.length >= 2 && om(inc[0]) != null && om(inc[1]) != null) ? (om(inc[0]) - om(inc[1])) * 100 : null;

  const inv0 = pick(b0, ["inventory", "inventories"]), inv1 = pick(b1, ["inventory", "inventories"]);
  const debt0 = pick(b0, ["totalDebt", "total_debt"]), debt1 = pick(b1, ["totalDebt", "total_debt"]);
  const invTrend = (inv0 && inv1) ? (inv0 / inv1 - 1) * 100 : null;
  const debtTrend = (debt0 && debt1) ? (debt0 / debt1 - 1) * 100 : null;

  // Analytikerriktkurser ingår ej i FMP:s gratisplan - lämnas null (visas ej i UI)
  return { ps, evs, pe, solidity, cr, ocfFlag, gmTrend, omTrend, invTrend, debtTrend,
           analystTarget: null, analystCount: null, recKey: null, recMean: null, roaPct };
}

async function fetchSummary(ticker) {
  try {
    return await fetchSummaryYahoo(ticker);
  } catch (e) {
    if (!FMP_KEY) throw e;
    console.log("Yahoo misslyckades för " + ticker + " (" + (e.message || e) + ") - provar FMP");
    try {
      return await fetchSummaryFMP(ticker);
    } catch (e2) {
      console.log("FMP misslyckades för " + ticker + ": " + (e2.message || e2));
      throw e2;
    }
  }
}

async function fetchSummaryYahoo(ticker) {
  const mods = "summaryDetail,defaultKeyStatistics,financialData,incomeStatementHistory,balanceSheetHistory,cashflowStatementHistory";
  const j = await yahooGet("/v10/finance/quoteSummary/" + encodeURIComponent(ticker) + "?modules=" + mods);
  const r = j.quoteSummary && j.quoteSummary.result && j.quoteSummary.result[0];
  if (!r) throw new Error("inga fundamentaldatat");
  const sd = r.summaryDetail || {}, ks = r.defaultKeyStatistics || {}, fd = r.financialData || {};
  const inc = (r.incomeStatementHistory && r.incomeStatementHistory.incomeStatementHistory) || [];
  const bs = (r.balanceSheetHistory && r.balanceSheetHistory.balanceSheetStatements) || [];
  const cf = (r.cashflowStatementHistory && r.cashflowStatementHistory.cashflowStatement) || [];
  const gv = (o, k) => { const v = o && o[k]; return (v == null) ? null : (v.raw !== undefined ? v.raw : v); };

  const ps = gv(fd, "priceToSalesTrailing12Months") ?? gv(sd, "priceToSalesTrailing12Months");
  const marketCap = gv(fd, "marketCap") ?? gv(sd, "marketCap");
  const ev = gv(fd, "enterpriseValue");
  const evs = (ev != null && marketCap != null && ps != null && marketCap > 0) ? (ev / marketCap) * ps : null;

  const pe = gv(sd, "trailingPE") ?? gv(ks, "trailingPE");
  const roaPct = gv(fd, "returnOnAssets") != null ? gv(fd, "returnOnAssets") * 100 : null;

  // Soliditet (eget kapital / totala tillgångar) senaste året
  const b0 = bs[bs.length - 1] || {};
  const eq0 = b0.totalStockholderEquity ? b0.totalStockholderEquity.raw : null;
  const ta0 = b0.totalAssets ? b0.totalAssets.raw : null;
  const solidity = (eq0 != null && ta0) ? (eq0 / ta0) * 100 : null;

  const cr = gv(fd, "currentRatio");
  const ocfRaw = gv(fd, "operatingCashflow");
  const ocfFlag = ocfRaw == null ? null : (ocfRaw > 0 ? "positive" : "negative");

  // Marginaltrender (senaste två räkenskapsåren)
  const marg = arr => {
    const v = arr.map(x => {
      const num = x.totalRevenue && x.totalRevenue.raw, prof = x.grossProfit && x.grossProfit.raw;
      return (num > 0 && prof != null) ? prof / num : null;
    }).filter(v => v != null);
    return v.length >= 2 ? (v[v.length - 1] - v[v.length - 2]) * 100 : null; // procentenheter
  };
  const gmTrend = marg(inc);
  const omTrendArr = inc.map(x => {
    const num = x.totalRevenue && x.totalRevenue.raw, oi = x.operatingIncome && x.operatingIncome.raw;
    return (num > 0 && oi != null) ? oi / num : null;
  }).filter(v => v != null);
  const omTrend = omTrendArr.length >= 2 ? (omTrendArr[omTrendArr.length - 1] - omTrendArr[omTrendArr.length - 2]) * 100 : null;

  // Varulager/skuldtrend
  const invTrend = (() => {
    const v = bs.map(x => x.inventory ? x.inventory.raw : null).filter(Boolean);
    return v.length >= 2 ? (v[v.length - 1] / v[v.length - 2] - 1) * 100 : null;
  })();
  const debtTrend = (() => {
    const v = bs.map(x => x.totalDebt ? x.totalDebt.raw : null).filter(Boolean);
    return v.length >= 2 ? (v[v.length - 1] / v[v.length - 2] - 1) * 100 : null;
  })();

  // Analytiker
  const analystTarget = gv(fd, "targetMeanPrice");
  const analystCount = gv(fd, "numberOfAnalystOpinions");
  const recKey = gv(fd, "recommendationKey");
  const recMean = gv(fd, "recommendationMean");

  return { ps, evs, pe, solidity, cr, ocfFlag, gmTrend, omTrend, invTrend, debtTrend,
           analystTarget, analystCount, recKey, recMean, roaPct };
}

/* ---------- Pipeline ---------- */
async function runPipeline() {
  if (state.running) return false;
  state.running = true;
  state.errors = [];
  const t0 = Date.now();
  try {
    // Fas 1: chart för alla
    state.progress = { phase: 1, done: 0, total: POC_TICKERS.length, label: "Fas 1: teknisk hämtning" };
    const phase1 = [];
    for (let i = 0; i < POC_TICKERS.length; i++) {
      const t = POC_TICKERS[i];
      state.progress.done = i;
      state.progress.label = "Fas 1 (" + (i + 1) + "/" + POC_TICKERS.length + "): " + t;
      try {
        const rec = await fetchChart(t);
        phase1.push(rec);
      } catch (e) {
        state.errors.push(t + ": " + (e.message || e));
      }
      if (i < POC_TICKERS.length - 1) await sleep(CHART_PAUSE_MS);
    }
    // Förpoäng: teknisk vändningsprofil (fundamentaldatat saknas ännu)
    const pre = rec => {
      let s = 0, n = 0;
      if (rec.aboveMA50) { s += 2; n++; } else { s += 0.3; n++; }
      if (rec.ema9Turning) { s += 1.5; n++; } else { s += 0.4; n++; }
      if (rec.cmf20 > 0) { s += 1.5; n++; } else { s += 0.5; n++; }
      if (rec.dropPct >= 35) { s += 2; n++; } else { s += rec.dropPct / 35 * 1.2; n++; }
      if (rec.rsi14 >= 35 && rec.rsi14 <= 62) { s += 1; n++; }
      return s / (n || 1);
    };
    phase1.sort((a, b) => pre(b) - pre(a));

    // Fas 2: fundamentaldatat för de bästa
    // Urval: topp 30 + de 10 bästa USA-bolagen utanför topp 30 (FMP:s gratisplan täcker USA)
    const isUS = t => !t.includes(".");
    const top = phase1.slice(0, 30);
    const usExtra = phase1.filter(r => isUS(r.ticker) && !top.includes(r)).slice(0, 10);
    const detail = top.concat(usExtra);
    state.progress = { phase: 2, done: 0, total: detail.length, label: "Fas 2: fundamentaldatat" };
    for (let i = 0; i < detail.length; i++) {
      const rec = detail[i];
      state.progress.done = i;
      state.progress.label = "Fas 2 (" + (i + 1) + "/" + detail.length + "): " + rec.ticker;
      try {
        Object.assign(rec, await fetchSummary(rec.ticker));
      } catch (e) {
        state.errors.push(rec.ticker + " (fundamentaldatat): " + (e.message || e));
      }
      if (i < detail.length - 1) await sleep(SUMMARY_PAUSE_MS);
    }

    // Spara allt
    phase1.forEach(rec => state.companies.set(rec.ticker, rec));
    state.lastRun = new Date().toISOString();
    persist();
    console.log("Pipeline klar: " + phase1.length + " bolag på " + Math.round((Date.now() - t0) / 1000) + " s, " + state.errors.length + " fel");
    return true;
  } finally {
    state.running = false;
  }
}

/* ---------- HTTP ---------- */
function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "no-store"
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://localhost");
  if (req.method === "OPTIONS") { sendJSON(res, 204, {}); return; }

  if (u.pathname === "/" || u.pathname === "/index.html") {
    try {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(fs.readFileSync(path.join(__dirname, "index.html")));
    } catch (e) {
      res.writeHead(500, { "Content-Type": "text/plain" }); res.end("index.html saknas");
    }
    return;
  }
  if (u.pathname === "/api/fmp-test") {
    /* Diagnostik: testar FMP stable-API från servern (ersätter Shell som kräver betalplan) */
    if (!FMP_KEY) { sendJSON(res, 200, { ok: false, error: "FMP_API_KEY saknas i miljövariabler" }); return; }
    const url = "https://financialmodelingprep.com/stable/quote?symbol=AAPL&apikey=" + encodeURIComponent(FMP_KEY);
    try {
      const r = await fetch(url, { headers: { "Accept": "application/json" } });
      const text = await r.text();
      sendJSON(res, 200, { ok: r.ok, httpStatus: r.status, bodyPreview: text.slice(0, 300) });
    } catch (e) {
      sendJSON(res, 200, { ok: false, error: e.message || String(e) });
    }
    return;
  }
  if (u.pathname === "/health") {
    sendJSON(res, 200, { ok: true, companies: state.companies.size, running: state.running, lastRun: state.lastRun });
    return;
  }
  if (u.pathname === "/api/data") {
    const withHist = u.searchParams.get("hist") === "1";
    const companies = [...state.companies.values()].map(c => withHist ? c : { ...c, hist: undefined });
    sendJSON(res, 200, {
      lastRun: state.lastRun, running: state.running, progress: state.progress,
      errors: state.errors, universeSize: POC_TICKERS.length, companies
    });
    return;
  }
  if (u.pathname === "/api/refresh" && req.method === "POST") {
    if (state.running) { sendJSON(res, 202, { started: false, alreadyRunning: true }); return; }
    runPipeline().catch(e => console.error("Pipelinefel:", e));
    sendJSON(res, 202, { started: true });
    return;
  }
  const m = u.pathname.match(/^\/api\/company\/([A-Za-z0-9.\-=^]+)/);
  if (m) {
    const rec = state.companies.get(m[1].toUpperCase());
    if (!rec) { sendJSON(res, 404, { error: "okänd ticker" }); return; }
    sendJSON(res, 200, rec);
    return;
  }
  sendJSON(res, 404, { error: "okänd endpoint" });
});

loadPersisted();
server.listen(PORT, () => console.log("Turnaround Radar v3 PoC lyssnar på port " + PORT));
