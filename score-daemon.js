require('dotenv').config();
const express = require('express');
const axios = require('axios');
const puppeteer = require('puppeteer');
const fs = require('fs');
const fsPromises = require('fs').promises;
const path = require('path');
const winston = require('winston');
const https = require('https'); // Added for self-ping

// ─────────────────────────────────────────────
// Logger
// ─────────────────────────────────────────────
const logger = winston.createLogger({
  level: 'info',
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
  // Render usually provides this automatically, but you can set it manually too
  renderExternalUrl: process.env.RENDER_EXTERNAL_URL || `http://localhost:${process.env.PORT || '3311'}`,
  timeoutMs: 20000,
};

// ─────────────────────────────────────────────
// Globals & Constants
// ─────────────────────────────────────────────
let browser, page;
let queue = Promise.resolve();
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Unified selector to find the table in any state
const TABLE_SEL = 'table.dataTable, table[id^="DataTables_Table_"], .dataTables_wrapper table';

// Cache to prevent duplicate updates
const lastUpdateByTracking = new Map(); 
const SKIP_SAME_PHONE_MS = 60_000;

function normPhone(p) {
  return String(p || '').replace(/\D/g, '');
}

// ─────────────────────────────────────────────
// File Helpers (Updated for Env Var Support)
// ─────────────────────────────────────────────
function readMasterTracking() {
  // 1. Priority: Check Environment Variable (Good for Render)
  const envT = (process.env.MASTER_TRACKING || '').trim();
  if (envT) return envT;

  // 2. Fallback: Check File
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
// Puppeteer Initialization (Lazy)
// ─────────────────────────────────────────────
async function initBrowser() {
  if (browser && page) return;

  logger.info("Initializing Browser...");
  browser = await puppeteer.launch({
    headless: "new", 
    userDataDir: CONFIG.userDataDir,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--window-size=1920,1080"
    ],
  });

  page = await browser.newPage();
  await page.setViewport({ width: 1920, height: 1080 });

  await page.setUserAgent(
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36"
  );
  await page.setExtraHTTPHeaders({ "accept-language": "fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7" });

  await ensureOnOrdersPage(); 
}

// ─────────────────────────────────────────────
// Puppeteer Navigation & Interaction
// ─────────────────────────────────────────────
async function quickType(page, selector, text) {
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
  await page.goto(CONFIG.loginUrl, { waitUntil: 'load', timeout: 60000 });
  await quickType(page, 'input[type="email"]', CONFIG.email);
  await quickType(page, 'input[type="password"]', CONFIG.password);
  await page.click('button[type="submit"]');
  await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
  return !page.url().includes('login');
}

async function ensureOnOrdersPage() {
  await page.goto(CONFIG.trackingPageUrl, { waitUntil: 'networkidle2', timeout: 60000 });

  // Login Check
  const hasEmailInput = await page.$('input[type="email"]');
  if (page.url().includes('/login') || hasEmailInput) {
    logger.info('Detected login page, logging in...');
    const ok = await performLogin();
    if (!ok) throw new Error('Login failed (still on login page)');
    await page.goto(CONFIG.trackingPageUrl, { waitUntil: 'networkidle2', timeout: 60000 });
  }

  // Wait for Table
  const ok = await page.waitForFunction((sel) => {
    return !!document.querySelector(sel);
  }, { timeout: 45000 }, TABLE_SEL).then(() => true).catch(() => false);

  if (!ok) {
    const url = page.url();
    logger.error(`Orders table not found on ${url}.`);
    throw new Error(`Orders table not found.`);
  }
}

async function getSearchSelector() {
  const sel = await Promise.race([
    page.waitForSelector('.dataTables_filter input', { timeout: 8000 }).then(() => '.dataTables_filter input'),
    page.waitForSelector('input[type="search"]', { timeout: 8000 }).then(() => 'input[type="search"]')
  ]).catch(() => null);
  if (!sel) throw new Error('Search box not found');
  return sel;
}

async function dataTableSearch(query) {
  const sel = await getSearchSelector();
  await page.focus(sel);
  await page.click(sel, { clickCount: 3 });
  await page.type(sel, String(query), { delay: 20 });

  await page.waitForFunction((q, sel) => {
    const rows = Array.from(document.querySelectorAll(`${sel} tbody tr`));
    return rows.some(r => (r.innerText || '').includes(q));
  }, { timeout: 15000 }, String(query), TABLE_SEL);
}

async function trackingRowExists(tracking) {
  return page.evaluate((t, sel) => {
    const rows = Array.from(document.querySelectorAll(`${sel} tbody tr`));
    return rows.some(r => (r.innerText || '').includes(t) && getComputedStyle(r).display !== 'none');
  }, String(tracking), TABLE_SEL);
}

// ─────────────────────────────────────────────
// SCORING EXTRACTION (FIXED: NO 20s TIMEOUT)
// ─────────────────────────────────────────────
async function extractScoreFromTrackingRow(tracking) {
  return page.evaluate(async (t, tableSel) => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));

    const row = Array.from(document.querySelectorAll(`${tableSel} tbody tr`))
      .find(r => (r.innerText || '').includes(t) && getComputedStyle(r).display !== 'none');

    if (!row) return null;

    // Try to trigger tooltip rendering (hover events)
    const hoverTarget = row.querySelector('.con-tooltip') || row;
    if(hoverTarget) {
        hoverTarget.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
        hoverTarget.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    }
    await sleep(500); // Short wait for JS to render tooltip

    const blocks = Array.from(row.querySelectorAll('.con-tooltip'));
    const best = blocks[0] || null;

    const tipEl = best?.querySelector('.tooltip') || row.querySelector('.tooltip');
    const tipRaw = (tipEl?.textContent || '').replace(/\s+/g, ' ').trim();

    const delivered = tipRaw.match(/Livr[ée]s?\s*:\s*(\d+)/i)?.[1];
    const returned  = tipRaw.match(/Retourn[ée]s?\s*:\s*(\d+)/i)?.[1];

    const rawLabel = (best?.textContent || '').replace(/\s+/g, ' ').trim();
    let level = 'Unknown';
    if (/Faible|😊/i.test(rawLabel)) level = 'Low';
    else if (/Moyen|😟/i.test(rawLabel)) level = 'Medium';
    else if (/Élevé|😤/i.test(rawLabel)) level = 'High';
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
// API Helpers (FIXED: FAIL FAST)
// ─────────────────────────────────────────────
async function apiUpdatePhone(tracking, phone) {
  const res = await axios.post(`${CONFIG.apiBase}/api/public/update/order`, {
    api_token: CONFIG.apiToken,
    user_guid: CONFIG.userGuid,
    tracking,
    tel: phone
  }, { timeout: CONFIG.timeoutMs, validateStatus: () => true });
  
  logger.info(`API update status=${res.status} body=${JSON.stringify(res.data)}`);
  
  // FAIL FAST CHECK
  if (res.status !== 200 || res.data?.success !== true) {
      throw new Error(`API Refused Update: ${JSON.stringify(res.data)}`);
  }
  return res.data;
}

async function apiGetValidCommune(wilayaId) {
  const res = await axios.get(`${CONFIG.apiBase}/api/public/get/communes`, {
    params: { api_token: CONFIG.apiToken, user_guid: CONFIG.userGuid, wilaya_id: wilayaId },
    timeout: CONFIG.timeoutMs,
    validateStatus: () => true
  });
  if (res.status !== 200 || !Array.isArray(res.data)) throw new Error('get/communes failed');
  const active = res.data.find(c => c && (c.is_active === 1 || c.is_active === true)) || res.data[0];
  if (!active?.nom) throw new Error('No valid commune returned');
  return active.nom;
}

async function apiCreateOrder(phone, wilayaId) {
  const commune = await apiGetValidCommune(wilayaId);
  const res = await axios.post(`${CONFIG.apiBase}/api/public/create/order`, {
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
  }, { timeout: CONFIG.timeoutMs, validateStatus: () => true });
  logger.info(`API create status=${res.status} body=${JSON.stringify(res.data)}`);
  return res.data;
}

async function apiValidateOrder(tracking) {
  const res = await axios.post(`${CONFIG.apiBase}/api/public/valid/order`, {
    api_token: CONFIG.apiToken,
    user_guid: CONFIG.userGuid,
    tracking
  }, { timeout: CONFIG.timeoutMs, validateStatus: () => true });
  logger.info(`API valid status=${res.status} body=${JSON.stringify(res.data)}`);
  return res.data;
}

// ─────────────────────────────────────────────
// Trigger Handler
// ─────────────────────────────────────────────
async function handleTrigger({ phone, tracking, force }) {
  if (!phone) throw new Error('Missing phone');

  // Load from Env or File
  let master = tracking || readMasterTracking();
  
  if (!master) {
      // If we don't have a tracking, and none is provided, we can't proceed
      // But maybe the user wants us to create one? 
      // For now, let's assume if tracking is missing, we fail unless logic creates one.
      // But usually, you should set MASTER_TRACKING in env.
      if (!tracking) logger.warn("No MASTER_TRACKING found. Will attempt creation if validation fails.");
  }

  const p = normPhone(phone);

  // 1) Update phone (Fail Fast if API rejects it)
  if(master) {
      const prev = lastUpdateByTracking.get(master);
      if (!force && prev && prev.phone === p && (Date.now() - prev.at) < SKIP_SAME_PHONE_MS) {
        logger.info(`Skip API update (same phone) tracking=${master} phone=${p}`);
      } else {
        await apiUpdatePhone(master, p); // This now THROWS if invalid
        lastUpdateByTracking.set(master, { phone: p, at: Date.now() });
      }
  }

  // 2) Refresh Puppeteer
  await ensureOnOrdersPage();
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
  
  try {
     await page.waitForFunction((sel) => !!document.querySelector(sel), { timeout: 30000 }, TABLE_SEL);
  } catch (e) {
     await ensureOnOrdersPage(); 
  }

  if(master) {
      await dataTableSearch(master);
  }

  // 3) Create new master if missing (Logic preserved)
  let exists = master ? await trackingRowExists(master) : false;
  
  if (!exists) {
    logger.warn(`Tracking ${master || 'NULL'} not found. Creating new master.`);
    const created = await apiCreateOrder(p, CONFIG.defaultWilayaId);
    if (!created?.success || !created?.tracking) throw new Error('Create failed');
    await apiValidateOrder(created.tracking);
    master = created.tracking;
    writeMasterTracking(master);
    lastUpdateByTracking.set(master, { phone: p, at: Date.now() });
    
    // Set ENV for this session conceptually (though it won't persist restart without Render Dashboard change)
    process.env.MASTER_TRACKING = master;

    await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForFunction((sel) => !!document.querySelector(sel), { timeout: 30000 }, TABLE_SEL);
    await dataTableSearch(master);
  }

  // 4) Extract (Robust version)
  const score = await extractScoreFromTrackingRow(master);
  if (!score) throw new Error('Could not extract scoring from row (Row missing after search)');

  return score;
}

// ─────────────────────────────────────────────
// Main Server Start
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

  app.get('/health', (req, res) => res.json({ ok: true, master: readMasterTracking() }));

  app.post('/score', (req, res) => {
    queue = queue.then(async () => {
      try {
        await initBrowser(); 
        const out = await handleTrigger(req.body || {});
        res.json({ success: true, ...out, ts: new Date().toISOString() });
      } catch (e) {
        logger.error(e.message);
        res.status(500).json({ success: false, error: e.message });
      }
    });
  });

  app.listen(CONFIG.port, () => {
    logger.info(`Listening on http://127.0.0.1:${CONFIG.port}`);
    logger.info(`Master tracking env: ${process.env.MASTER_TRACKING || 'Not Set'}`);
  });
  
  // ─────────────────────────────────────────────
  // SELF-PING (Keep Alive)
  // ─────────────────────────────────────────────
  if (CONFIG.renderExternalUrl) {
      logger.info(`Initializing Self-Ping to: ${CONFIG.renderExternalUrl}`);
      setInterval(() => {
          const pingUrl = `${CONFIG.renderExternalUrl}/health`;
          https.get(pingUrl, (res) => {
              logger.info(`🔄 Ping: ${res.statusCode}`);
          }).on('error', (e) => {
              logger.error(`Ping failed: ${e.message}`);
          });
      }, 2 * 60 * 1000); // Ping every 2 minutes
  }

  logger.info("Warming up browser in background...");
  initBrowser().then(() => logger.info("Browser Warmup Complete."))
               .catch(e => logger.error(`Browser Warmup Failed: ${e.message}`));
}

process.on('SIGINT', async () => { try { await browser?.close(); } finally { process.exit(0); } });
process.on('SIGTERM', async () => { try { await browser?.close(); } finally { process.exit(0); } });

start().catch(e => { logger.error(e.message); process.exit(1); });