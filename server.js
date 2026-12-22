'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT) || 3000;
const IMPORT_KEY = process.env.IMPORT_KEY || '';
const FMP_API_KEY = process.env.FMP_API_KEY || '';
const DATA_FILE = path.join(__dirname, 'radar_data.json');
const HTML_FILE = path.join(__dirname, 'index.html');
const AVANZA_LINKS_FILE = path.join(__dirname, 'avanza_links.json');
const MAX_BODY_BYTES = 25 * 1024 * 1024; // 25 MB
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || '';
const GITHUB_REPO = process.env.GITHUB_REPO || '';
const GITHUB_BRANCH = process.env.GITHUB_BRANCH || 'main';
const TICKERS_PATH = process.env.TICKERS_PATH || 'tickers.txt';
const WORKFLOW_FILE = process.env.WORKFLOW_FILE || 'update-radar.yml';
const ADMIN_KEY = process.env.ADMIN_KEY || '';

function requireAdminKey(req, res) {
  const provided = req.headers['x-admin-key'];
  if (!ADMIN_KEY || provided !== ADMIN_KEY) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unauthorized' }));
    return false;
  }
  return true;
}

function ghHeaders() {
  return {
    Authorization: `Bearer ${GITHUB_TOKEN}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json',
  };
}

function normalizeTickersText(input) {
  const lines = String(input || '')
    .split(/\r?\n/)
    .map((line) => line.trim().toUpperCase())
    .filter(Boolean);
  return [...new Set(lines)].join('\n') + (lines.length ? '\n' : '');
}

async function fetchGithubTickersFile() {
  const url = `https://api.github.com/repos/${GITHUB_REPO}/contents/${encodeURIComponent(TICKERS_PATH)}?ref=${encodeURIComponent(GITHUB_BRANCH)}`;
  const resp = await fetch(url, { headers: ghHeaders() });
  if (resp.status === 404) return { content: '', sha: null };
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`GitHub GET failed (${resp.status}): ${text}`);
  }
  const data = await resp.json();
  const content = Buffer.from(data.content || '', 'base64').toString('utf8');
  return { content, sha: data.sha };
}
// Inre state
const state = {
  companies: new Map(), // ticker -> post
  running: false,
  progress: null,
  lastRun: null,
  errors: []
};

function loadPersisted() {
  try {
    if (!fs.existsSync(DATA_FILE)) return;
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.companies)) {
      state.companies.clear();
      for (const c of parsed.companies) {
        if (c && typeof c.ticker === 'string' && c.ticker.trim()) {
          state.companies.set(c.ticker.trim(), c);
        }
      }
      state.lastRun = parsed.lastRun || null;
      console.log(`Läste in ${state.companies.size} bolag från ${DATA_FILE}`);
    }
  } catch (err) {
    console.error('Kunde inte läsa radar_data.json:', err.message);
  }
}

function persist() {
  try {
    const payload = {
      lastRun: state.lastRun,
      companies: Array.from(state.companies.values())
    };
    fs.writeFileSync(DATA_FILE, JSON.stringify(payload), 'utf8');
  } catch (err) {
    console.error('Kunde inte spara radar_data.json:', err.message);
  }
}

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Import-Key');
}

function sendJson(res, status, data) {
  setCors(res);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.writeHead(status);
  res.end(JSON.stringify(data));
}

function stripHist(company) {
  if (!company) return company;
  const { hist, ...rest } = company;
  return rest;
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error('Payload too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  // OPTIONS-preflight
  if (req.method === 'OPTIONS') {
    setCors(res);
    res.writeHead(204);
    return res.end();
  }

  // GET / -> index.html
  if (req.method === 'GET' && pathname === '/') {
    try {
      const html = fs.readFileSync(HTML_FILE, 'utf8');
      setCors(res);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.writeHead(200);
      return res.end(html);
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: 'index.html saknas på servern' });
    }
  }
// GET /api/tickers -> läs tickers.txt från GitHub
    if (req.method === 'GET' && pathname === '/api/tickers') {
      try {
        setCors(res);
        const { content } = await fetchGithubTickersFile();
        const tickers = content.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        return sendJson(res, 200, { ok: true, tickers, count: tickers.length, raw: content });
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err.message });
      }
    }

    // POST /api/tickers -> spara tickers.txt till GitHub
    if (req.method === 'POST' && pathname === '/api/tickers') {
      setCors(res);
      if (!requireAdminKey(req, res)) return;
      try {
        const rawBody = await readBody(req);
        const parsed = rawBody ? JSON.parse(rawBody) : {};
        const normalized = normalizeTickersText(parsed.tickers ?? parsed.raw ?? '');
        const { sha } = await fetchGithubTickersFile();

        const urlGh = `https://api.github.com/repos/${GITHUB_REPO}/contents/${encodeURIComponent(TICKERS_PATH)}`;
        const body = {
          message: 'Update tickers.txt via Turnaround Radar UI',
          content: Buffer.from(normalized, 'utf8').toString('base64'),
          branch: GITHUB_BRANCH,
          ...(sha ? { sha } : {}),
        };

        const resp = await fetch(urlGh, {
          method: 'PUT',
          headers: ghHeaders(),
          body: JSON.stringify(body),
        });

        if (!resp.ok) {
          const text = await resp.text();
          return sendJson(res, resp.status, { ok: false, error: `GitHub PUT failed: ${text}` });
        }

        const tickers = normalized.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        return sendJson(res, 200, { ok: true, count: tickers.length, tickers });
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err.message });
      }
    }

    // POST /api/trigger-update -> starta GitHub Actions workflow
    if (req.method === 'POST' && pathname === '/api/trigger-update') {
      setCors(res);
      if (!requireAdminKey(req, res)) return;
      try {
        const urlGh = `https://api.github.com/repos/${GITHUB_REPO}/actions/workflows/${encodeURIComponent(WORKFLOW_FILE)}/dispatches`;
        const resp = await fetch(urlGh, {
          method: 'POST',
          headers: ghHeaders(),
          body: JSON.stringify({ ref: GITHUB_BRANCH }),
        });

        if (!resp.ok) {
          const text = await resp.text();
          return sendJson(res, resp.status, { ok: false, error: `Workflow dispatch failed: ${text}` });
        }

        return sendJson(res, 200, { ok: true, workflow: WORKFLOW_FILE, ref: GITHUB_BRANCH });
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err.message });
      }
    }
  // GET /avanza_links.json
  if (req.method === 'GET' && pathname === '/avanza_links.json') {
    if (!fs.existsSync(AVANZA_LINKS_FILE)) {
      return sendJson(res, 404, { ok: false, error: 'avanza_links.json saknas på servern' });
    }
    setCors(res);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.writeHead(200);
    return fs.createReadStream(AVANZA_LINKS_FILE).pipe(res);
  }

  // GET /health
  if (req.method === 'GET' && pathname === '/health') {
    return sendJson(res, 200, {
      ok: true,
      companies: state.companies.size,
      running: state.running,
      lastRun: state.lastRun
    });
  }

  // GET /api/data (?hist=1 inkluderar hist)
  if (req.method === 'GET' && pathname === '/api/data') {
    const includeHist = url.searchParams.get('hist') === '1';
    const list = Array.from(state.companies.values()).map((c) =>
      includeHist ? c : stripHist(c)
    );
    return sendJson(res, 200, {
      lastRun: state.lastRun,
      running: state.running,
      progress: state.progress,
      errors: state.errors,
      universeSize: state.companies.size,
      companies: list
    });
  }

  // GET /api/company/:ticker (hel post inkl. hist)
  if (req.method === 'GET' && pathname.startsWith('/api/company/')) {
    const ticker = decodeURIComponent(pathname.slice('/api/company/'.length)).trim();
    const company = state.companies.get(ticker);
    if (!company) {
      return sendJson(res, 404, { ok: false, error: `Hittade inte ${ticker}` });
    }
    return sendJson(res, 200, company);
  }

  // POST /api/import
  if (req.method === 'POST' && pathname === '/api/import') {
    const providedKey = req.headers['x-import-key'] || '';
    if (!IMPORT_KEY || providedKey !== IMPORT_KEY) {
      return sendJson(res, 401, { ok: false, error: 'Ogiltig eller saknad X-Import-Key' });
    }

    let bodyText;
    try {
      bodyText = await readBody(req, MAX_BODY_BYTES);
    } catch (err) {
      return sendJson(res, err.status || 400, { ok: false, error: err.message });
    }

    let payload;
    try {
      payload = JSON.parse(bodyText);
    } catch {
      return sendJson(res, 400, { ok: false, error: 'Ogiltig JSON i request body' });
    }

    if (!payload || !Array.isArray(payload.companies)) {
      return sendJson(res, 400, { ok: false, error: 'Förväntade { lastRun, companies: [...] }' });
    }

    let imported = 0;
    for (const c of payload.companies) {
      if (c && typeof c.ticker === 'string' && c.ticker.trim()) {
        state.companies.set(c.ticker.trim(), c);
        imported++;
      }
    }

    state.lastRun = payload.lastRun || new Date().toISOString();
    persist();

    return sendJson(res, 200, {
      ok: true,
      imported,
      total: state.companies.size
    });
  }

  // GET /api/fmp-test (diagnostik av FMP-nyckel)
  if (req.method === 'GET' && pathname === '/api/fmp-test') {
    if (!FMP_API_KEY) {
      return sendJson(res, 200, { ok: false, configured: false, error: 'FMP_API_KEY saknas' });
    }
    try {
      const testUrl = `https://financialmodelingprep.com/stable/quote?symbol=AAPL&apikey=${encodeURIComponent(FMP_API_KEY)}`;
      const r = await fetch(testUrl);
      const text = await r.text();
      return sendJson(res, 200, {
        ok: r.ok,
        configured: true,
        status: r.status,
        sample: text.slice(0, 300)
      });
    } catch (err) {
      return sendJson(res, 500, { ok: false, configured: true, error: err.message });
    }
  }
// POST /api/trigger-update -> starta GitHub Actions workflow
    if (req.method === 'POST' && pathname === '/api/trigger-update') {
      setCors(res);
      if (!requireAdminKey(req, res)) return;
      try {
        const urlGh = `https://api.github.com/repos/${GITHUB_REPO}/actions/workflows/${encodeURIComponent(WORKFLOW_FILE)}/dispatches`;
        const resp = await fetch(urlGh, {
          method: 'POST',
          headers: ghHeaders(),
          body: JSON.stringify({ ref: GITHUB_BRANCH }),
        });

        if (!resp.ok) {
          const text = await resp.text();
          return sendJson(res, resp.status, { ok: false, error: `Workflow dispatch failed: ${text}` });
        }

        return sendJson(res, 200, { ok: true, workflow: WORKFLOW_FILE, ref: GITHUB_BRANCH });
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err.message });
      }
    }
  // 404 för allt annat (inkl. avvecklade /api/refresh)
  return sendJson(res, 404, { ok: false, error: 'Endpoint hittades inte' });
});

loadPersisted();

server.listen(PORT, () => {
  console.log(`Turnaround Radar server lyssnar på port ${PORT}`);
  if (!IMPORT_KEY) {
    console.warn('VARNING: Miljövariabeln IMPORT_KEY är inte satt. POST /api/import kommer svara 401.');
  }
});
