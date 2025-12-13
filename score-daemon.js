require('dotenv').config();
const express = require('express');
const axios = require('axios');
const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');
const winston = require('winston');
const https = require('https');
const http = require('http');

// ─────────────────────────────────────────────
// Logger
// ─────────────────────────────────────────────
const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || 'info',
  format: winston.format.combine(
    winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
    winston.format.printf(({ timestamp, level, message }) => `${timestamp} [${level.toUpperCase()}] ${message}`)
  ),
  transports: [
    new winston.transports.Console(),
    new winston.transports.File({ filename: path.join(__dirname, 'daemon.log') })
  ]
});

// ─────────────────────────────────────────────
// Configuration
// ─────────────────────────────────────────────
const CONFIG = {
  apiBase: 'https://app.noest-dz.com',
  trackingPageUrl: 'https://app.noest-dz.com/validation/orders',
  loginUrl: 'https://app.noest-dz.com/login',
  apiToken: process.env.NOEST_API_TOKEN,
  userGuid: process.env.NOEST_USER_GUID,
  email: process.env.NOEST_EMAIL,
  password: process.env.NOEST_PASSWORD,
  port: parseInt(process.env.PORT || '3311', 10),
  defaultWilayaId: parseInt(process.env.DEFAULT_WILAYA_ID || '14', 10),
  userDataDir: path.join(__dirname, 'puppeteer_profile'),
  masterTrackingPath: path.join(__dirname, 'master_tracking.txt'),
  renderExternalUrl: process.env.RENDER_EXTERNAL_URL || `http://localhost:${process.env.PORT || '3311'}`,
  timeoutMs: 20000,
  scoreWaitMs: parseInt(process.env.SCORE_WAIT_MS || '20000', 10),
};

// ─────────────────────────────────────────────
// Axios (keep-alive)
// ─────────────────────────────────────────────
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 20 });
const api = axios.create({
  baseURL: CONFIG.apiBase,
  timeout: CONFIG.timeoutMs,
  httpsAgent,
  validateStatus: () => true,
});

// ─────────────────────────────────────────────
// Globals
// ─────────────────────────────────────────────
let browser = null;
let page = null;
let queue = Promise.resolve();

const TABLE_SEL = 'table.dataTable, table[id^="DataTables_Table_"], .dataTables_wrapper table, table#myTable';
const PROCESSING_SEL = '#myTable_processing, .dataTables_processing';
const SKIP_SAME_PHONE_MS = 60_000;
const lastUpdateByTracking = new Map();

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const normPhone = (p) => String(p || '').replace(/\D/g, '');

function isContextError(e) {
  const msg = String(e?.message || e || '');
  return /Cannot find context|Execution context was destroyed|Target closed|Session closed|Navigation failed because browser has disconnected/i.test(msg);
}

// ─────────────────────────────────────────────
// Master tracking file helpers
// ─────────────────────────────────────────────
function readMasterTracking() {
  const envT = (process.env.MASTER_TRACKING || '').trim();
  if (envT) return envT;
  try {
    const t = fs.readFileSync(CONFIG.masterTrackingPath, 'utf8').trim();
    return t || null;
  } catch {
    return null;
  }
}
function writeMasterTracking(tracking) {
  fs.writeFileSync(CONFIG.masterTrackingPath, String(tracking).trim(), 'utf8');
}

// ─────────────────────────────────────────────
// Puppeteer lifecycle
// ─────────────────────────────────────────────
async function hardResetBrowser(reason) {
  logger.warn(`Hard reset browser: ${reason}`);
  try { await page?.close({ runBeforeUnload: true }).catch(() => {}); } catch {}
  try { await browser?.close().catch(() => {}); } catch {}
  page = null;
  browser = null;
}

async function ensureBrowser() {
  if (browser && page && !page.isClosed()) return;

  logger.info('Initializing Browser...');
  browser = await puppeteer.launch({
    headless: 'new',
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH,
    userDataDir: CONFIG.userDataDir,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--window-size=1920,1080',
      '--no-first-run',
      '--no-default-browser-check',
    ],
  });

  browser.on('disconnected', () => {
    logger.error('Browser disconnected');
    browser = null;
    page = null;
  });

  page = await browser.newPage();
  page.setDefaultTimeout(30000);
  page.setDefaultNavigationTimeout(60000);

  await page.setViewport({ width: 1920, height: 1080 });
  await page.setUserAgent(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'
  );
  await page.setExtraHTTPHeaders({ 'accept-language': 'fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7' });

  // Speed: block heavy resources
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    const type = req.resourceType();
    if (type === 'image' || type === 'media' || type === 'font') return req.abort();
    return req.continue();
  });

  page.on('error', (err) => logger.error(`Page error: ${err.message}`));
  page.on('close', () => {
    logger.warn('Page closed');
    page = null;
  });

  await ensureOnOrdersPage();
}

async function quickType(selector, text) {
  await page.waitForSelector(selector, { timeout: 15000 });
  await page.evaluate((sel, txt) => {
    const el = document.querySelector(sel);
    if (!el) return;
    el.focus();
    el.value = '';
    el.value = txt;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, selector, text);
}

async function performLogin() {
  logger.info('Performing login...');
  await page.goto(CONFIG.loginUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });

  await quickType('input[type="email"]', CONFIG.email);
  await quickType('input[type="password"]', CONFIG.password);
  await page.click('button[type="submit"]').catch(() => {});

  // SPA-safe: wait for URL to leave /login OR navigation
  await Promise.race([
    page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {}),
    page.waitForFunction(() => !location.href.includes('/login'), { timeout: 30000 }).catch(() => {}),
  ]);

  return !page.url().includes('/login');
}

async function waitDataTablesIdle() {
  // DataTables may toggle a "processing" overlay
  await page.waitForFunction((sel) => {
    const el = document.querySelector(sel);
    if (!el) return true;
    const st = getComputedStyle(el);
    return st.display === 'none' || st.visibility === 'hidden' || el.getAttribute('style')?.includes('display: none');
  }, { timeout: 20000 }, PROCESSING_SEL).catch(() => {});
}

async function ensureOnOrdersPage() {
  await page.goto(CONFIG.trackingPageUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });

  // Login check
  const hasEmailInput = await page.$('input[type="email"]');
  if (page.url().includes('/login') || hasEmailInput) {
    logger.info('Detected login page, logging in...');
    const ok = await performLogin();
    if (!ok) throw new Error('Login failed (still on login page)');
    await page.goto(CONFIG.trackingPageUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
  }

  const ok = await page.waitForFunction((sel) => !!document.querySelector(sel), { timeout: 45000 }, TABLE_SEL)
    .then(() => true)
    .catch(() => false);

  if (!ok) throw new Error('Orders table not found');

  await waitDataTablesIdle();
}

async function getSearchSelector() {
  const sel = await Promise.race([
    page.waitForSelector('#myTable_filter input', { timeout: 8000 }).then(() => '#myTable_filter input'),
    page.waitForSelector('.dataTables_filter input', { timeout: 8000 }).then(() => '.dataTables_filter input'),
    page.waitForSelector('input[type="search"]', { timeout: 8000 }).then(() => 'input[type="search"]')
  ]).catch(() => null);

  if (!sel) throw new Error('Search box not found');
  return sel;
}

async function dataTableSearch(query) {
  const sel = await getSearchSelector();
  await page.evaluate((inputSel, value) => {
    const el = document.querySelector(inputSel);
    if (!el) return;
    el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('keyup', { bubbles: true }));
  }, sel, String(query));

  await waitDataTablesIdle();

  // Faster/stronger: prefer row id if available, else text scan
  await page.waitForFunction((t, tableSel) => {
    const byId = document.getElementById(t);
    if (byId && getComputedStyle(byId).display !== 'none') return true;
    const rows = Array.from(document.querySelectorAll(`${tableSel} tbody tr`));
    return rows.some(r => (r.innerText || '').includes(t) && getComputedStyle(r).display !== 'none');
  }, { timeout: 15000 }, String(query), TABLE_SEL);
}

async function trackingRowExists(tracking) {
  return page.evaluate((t, tableSel) => {
    const byId = document.getElementById(t);
    if (byId) return getComputedStyle(byId).display !== 'none';
    const rows = Array.from(document.querySelectorAll(`${tableSel} tbody tr`));
    return rows.some(r => (r.innerText || '').includes(t) && getComputedStyle(r).display !== 'none');
  }, String(tracking), TABLE_SEL);
}

// ─────────────────────────────────────────────
// Score extraction (FIXED)
// ─────────────────────────────────────────────
async function waitForScoreReady(tracking, timeoutMs) {
  await page.waitForFunction((t, tableSel) => {
    const row = document.getElementById(t) ||
      Array.from(document.querySelectorAll(`${tableSel} tbody tr`))
        .find(r => (r.innerText || '').includes(t) && getComputedStyle(r).display !== 'none');

    if (!row) return false;

    const blocks = Array.from(row.querySelectorAll('.con-tooltip'));
    if (!blocks.length) return false;

    const visible = blocks.filter(b => !b.classList.contains('d-none') && getComputedStyle(b).display !== 'none');
    const cand = visible[0] || blocks[0];

    const tip = cand.querySelector('.tooltip')?.textContent || '';
    const s = tip.replace(/\s+/g, ' ').trim();

    // Wait until numbers exist (Livrés/Retournés)
    return /Livr[ée]s?\s*:\s*\d+/i.test(s) && /Retourn[ée]s?\s*:\s*\d+/i.test(s);
  }, { timeout: timeoutMs }, String(tracking), TABLE_SEL).catch(() => {});
}

async function extractScoreFromTrackingRow(tracking) {
  // Wait a bit for async scoring to populate after phone update
  await waitForScoreReady(tracking, CONFIG.scoreWaitMs);

  return page.evaluate((t, tableSel) => {
    const row = document.getElementById(t) ||
      Array.from(document.querySelectorAll(`${tableSel} tbody tr`))
        .find(r => (r.innerText || '').includes(t) && getComputedStyle(r).display !== 'none');

    if (!row) return null;

    const blocks = Array.from(row.querySelectorAll('.con-tooltip'));
    if (!blocks.length) return null;

    // ✅ choose the ACTIVE block:
    // 1) visible (not d-none)
    // 2) else first one that has Livrés/Retournés numbers
    // 3) else fallback to first
    const isVisible = (b) =>
      !b.classList.contains('d-none') &&
      getComputedStyle(b).display !== 'none' &&
      getComputedStyle(b).visibility !== 'hidden';

    const normalize = (s) => String(s || '').replace(/\s+/g, ' ').trim();

    const withNumbers = blocks.find(b => {
      const tip = normalize(b.querySelector('.tooltip')?.textContent);
      return /Livr[ée]s?\s*:\s*\d+/i.test(tip) && /Retourn[ée]s?\s*:\s*\d+/i.test(tip);
    });

    const active =
      blocks.find(isVisible) ||
      withNumbers ||
      blocks[0];

    const tipRaw = normalize(active.querySelector('.tooltip')?.textContent);
    const delivered = tipRaw.match(/Livr[ée]s?\s*:\s*(\d+)/i)?.[1];
    const returned  = tipRaw.match(/Retourn[ée]s?\s*:\s*(\d+)/i)?.[1];

    const rawLabel = normalize(active.textContent);
    let level = 'Unknown';
    if (/Faible|😊/i.test(rawLabel)) level = 'Low';
    else if (/Moyen|😟/i.test(rawLabel)) level = 'Medium';
    else if (/Élevé|Eleve|😤/i.test(rawLabel)) level = 'High';
    else if (/Aucune|😶/i.test(rawLabel)) level = 'None';

    const phoneMatch = (row.innerText || '').match(/\b0\d{9}\b/);
    const phone = phoneMatch ? phoneMatch[0] : null;

    return {
      tracking: t,
      phone,
      level,
      label: rawLabel || null,
      delivered: delivered ? parseInt(delivered, 10) : null,
      returned: returned ? parseInt(returned, 10) : null,
      tooltipFound: !!tipRaw
    };
  }, String(tracking), TABLE_SEL);
}

// ─────────────────────────────────────────────
// API Helpers
// ─────────────────────────────────────────────
async function apiUpdatePhone(tracking, phone) {
  const res = await api.post('/api/public/update/order', {
    api_token: CONFIG.apiToken,
    user_guid: CONFIG.userGuid,
    tracking,
    tel: phone
  });

  logger.info(`API update status=${res.status} body=${JSON.stringify(res.data)}`);
  if (res.status !== 200 || res.data?.success !== true) {
    throw new Error(`API Refused Update: ${JSON.stringify(res.data)}`);
  }
  return res.data;
}

let communesCache = new Map();
async function apiGetValidCommune(wilayaId) {
  if (communesCache.has(wilayaId)) return communesCache.get(wilayaId);

  const res = await api.get('/api/public/get/communes', {
    params: { api_token: CONFIG.apiToken, user_guid: CONFIG.userGuid, wilaya_id: wilayaId }
  });

  if (res.status !== 200 || !Array.isArray(res.data)) throw new Error('get/communes failed');

  const active = res.data.find(c => c && (c.is_active === 1 || c.is_active === true)) || res.data[0];
  if (!active?.nom) throw new Error('No valid commune returned');

  communesCache.set(wilayaId, active.nom);
  return active.nom;
}

async function apiCreateOrder(phone, wilayaId) {
  const commune = await apiGetValidCommune(wilayaId);

  const res = await api.post('/api/public/create/order', {
    api_token: CONFIG.apiToken,
    user_guid: CONFIG.userGuid,
    reference: `TEST-${Date.now()}`,
    client: 'Test',
    phone,
    adresse: 'Test',
    wilaya_id: wilayaId,
    commune,
    montant: 2000,
    produit: 'test',
    type_id: 1,
    poids: 10,
    stop_desk: 0
  });

  logger.info(`API create status=${res.status} body=${JSON.stringify(res.data)}`);
  return res.data;
}

async function apiValidateOrder(tracking) {
  const res = await api.post('/api/public/valid/order', {
    api_token: CONFIG.apiToken,
    user_guid: CONFIG.userGuid,
    tracking
  });

  logger.info(`API valid status=${res.status} body=${JSON.stringify(res.data)}`);
  return res.data;
}

// ─────────────────────────────────────────────
// Trigger Handler
// ─────────────────────────────────────────────
async function handleTrigger({ phone, tracking, force }) {
  if (!phone) throw new Error('Missing phone');

  let master = tracking || readMasterTracking();
  const p = normPhone(phone);

  // 1) Update phone (fail fast) if we have master
  if (master) {
    const prev = lastUpdateByTracking.get(master);
    if (!force && prev && prev.phone === p && (Date.now() - prev.at) < SKIP_SAME_PHONE_MS) {
      logger.info(`Skip API update (same phone) tracking=${master} phone=${p}`);
    } else {
      await apiUpdatePhone(master, p);
      lastUpdateByTracking.set(master, { phone: p, at: Date.now() });
    }
  }

  // 2) Ensure page
  await ensureOnOrdersPage();

  // 3) Search row if master exists
  if (master) await dataTableSearch(master);

  // 4) If master missing or not found => create new
  let exists = master ? await trackingRowExists(master) : false;
  if (!exists) {
    logger.warn(`Tracking ${master || 'NULL'} not found. Creating new master.`);
    const created = await apiCreateOrder(p, CONFIG.defaultWilayaId);
    if (!created?.success || !created?.tracking) throw new Error('Create failed');
    await apiValidateOrder(created.tracking);

    master = created.tracking;
    writeMasterTracking(master);
    process.env.MASTER_TRACKING = master;
    lastUpdateByTracking.set(master, { phone: p, at: Date.now() });

    // refresh to see it
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
    await ensureOnOrdersPage();
    await dataTableSearch(master);
  }

  // 5) Extract (fixed)
  const score = await extractScoreFromTrackingRow(master);
  if (!score) throw new Error('Could not extract scoring from row');

  return score;
}

// Wrapper that auto-recovers from context errors
async function runWithRecovery(fn) {
  try {
    await ensureBrowser();
    return await fn();
  } catch (e) {
    if (isContextError(e)) {
      logger.error(`Context error: ${e.message} -> restarting browser and retrying once`);
      await hardResetBrowser('context error');
      await ensureBrowser();
      return await fn();
    }
    throw e;
  }
}

// ─────────────────────────────────────────────
// Server
// ─────────────────────────────────────────────
async function start() {
  for (const k of ['NOEST_API_TOKEN','NOEST_USER_GUID','NOEST_EMAIL','NOEST_PASSWORD']) {
    if (!process.env[k]) throw new Error(`Missing ${k} in .env`);
  }

  const app = express();
  app.use(express.json({ limit: '1mb' }));

  app.use((req, res, next) => {
    logger.info(`REQ ${req.method} ${req.url} from ${req.socket.remoteAddress}`);
    next();
  });

  app.get('/', (req, res) => res.redirect('/health'));
  app.get('/health', (req, res) => res.json({ ok: true, master: readMasterTracking() }));

  app.post('/score', (req, res) => {
    queue = queue
      .then(async () => {
        const started = Date.now();
        try {
          const out = await runWithRecovery(() => handleTrigger(req.body || {}));
          res.json({ success: true, ...out, ms: Date.now() - started, ts: new Date().toISOString() });
        } catch (e) {
          logger.error(e.message);
          res.status(500).json({ success: false, error: e.message, ts: new Date().toISOString() });
        }
      })
      .catch((e) => {
        // keep queue alive even if something unexpected happens
        logger.error(`Queue error: ${e.message}`);
      });
  });

  app.listen(CONFIG.port, () => {
    logger.info(`Listening on http://127.0.0.1:${CONFIG.port}`);
    logger.info(`Master tracking env: ${process.env.MASTER_TRACKING || 'Not Set'}`);
  });

  // Self-ping (supports http/https)
  if (CONFIG.renderExternalUrl) {
    logger.info(`Initializing Self-Ping to: ${CONFIG.renderExternalUrl}`);
    setInterval(() => {
      const pingUrl = `${CONFIG.renderExternalUrl}/health`;
      const mod = pingUrl.startsWith('https://') ? https : http;
      mod.get(pingUrl, (r) => logger.info(`🔄 Ping: ${r.statusCode}`))
        .on('error', (e) => logger.error(`Ping failed: ${e.message}`));
    }, 2 * 60 * 1000);
  }

  // Warmup (but safe)
  runWithRecovery(async () => {
    logger.info('Browser warmup...');
    await ensureOnOrdersPage();
  }).then(() => logger.info('Browser warmup complete'))
    .catch(e => logger.error(`Browser warmup failed: ${e.message}`));
}

process.on('SIGINT', async () => { try { await hardResetBrowser('SIGINT'); } finally { process.exit(0); } });
process.on('SIGTERM', async () => { try { await hardResetBrowser('SIGTERM'); } finally { process.exit(0); } });

start().catch(e => { logger.error(e.message); process.exit(1); });
