require('dotenv').config();
const express = require('express');
const axios = require('axios');
const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');
const winston = require('winston');
const https = require('https');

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
  renderExternalUrl: process.env.RENDER_EXTERNAL_URL || `http://localhost:${process.env.PORT || '3311'}`,
  timeoutMs: 20000,
};

// ─────────────────────────────────────────────
// Globals & Constants
// ─────────────────────────────────────────────
let browser, page;
let queue = Promise.resolve();
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const TABLE_SEL = 'table.dataTable, table[id^="DataTables_Table_"], .dataTables_wrapper table';
const lastUpdateByTracking = new Map(); 
const SKIP_SAME_PHONE_MS = 60_000;

function normPhone(p) {
  return String(p || '').replace(/\D/g, '');
}

// ─────────────────────────────────────────────
// File Helpers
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
// Puppeteer Initialization
// ─────────────────────────────────────────────
async function initBrowser() {
  if (browser && page) return;

  logger.info("Initializing Browser...");
  browser = await puppeteer.launch({
    headless: "new", 
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH, // OPTIMIZATION #4: Use system chromium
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
  // OPTIMIZATION #1: networkidle2 -> domcontentloaded
  await page.goto(CONFIG.loginUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await quickType(page, 'input[type="email"]', CONFIG.email);
  await quickType(page, 'input[type="password"]', CONFIG.password);
  await page.click('button[type="submit"]');
  await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
  return !page.url().includes('login');
}

async function ensureOnOrdersPage() {
  // OPTIMIZATION #1: networkidle2 -> domcontentloaded
  await page.goto(CONFIG.trackingPageUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });

  // Login Check
  const hasEmailInput = await page.$('input[type="email"]');
  if (page.url().includes('/login') || hasEmailInput) {
    logger.info('Detected login page, logging in...');
    const ok = await performLogin();
    if (!ok) throw new Error('Login failed (still on login page)');
    await page.goto(CONFIG.trackingPageUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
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

// OPTIMIZATION #3: Instant Search
async function dataTableSearch(query) {
  const sel = await getSearchSelector();

  await page.evaluate((inputSel, value) => {
    const el = document.querySelector(inputSel);
    if (!el) return;
    el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('keyup', { bubbles: true }));
  }, sel, String(query));

  await page.waitForFunction((q, tableSel) => {
    const rows = Array.from(document.querySelectorAll(`${tableSel} tbody tr`));
    return rows.some(r => (r.innerText || '').includes(q));
  }, { timeout: 8000 }, String(query), TABLE_SEL);
}

// ─────────────────────────────────────────────
// NEW HELPER: Loose Search (No assertion)
// ─────────────────────────────────────────────
async function dataTableSearchLoose(query) {
  const sel = await getSearchSelector();
  await page.evaluate((inputSel, value) => {
    const el = document.querySelector(inputSel);
    if (!el) return;
    el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('keyup', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, sel, String(query));

  // allow DataTables to filter (don’t require match, so “not found” won’t throw)
  await sleep(350);
}

async function trackingRowExists(tracking) {
  return page.evaluate((t, sel) => {
    const rows = Array.from(document.querySelectorAll(`${sel} tbody tr`));
    return rows.some(r => (r.innerText || '').includes(t) && getComputedStyle(r).display !== 'none');
  }, String(tracking), TABLE_SEL);
}

// ─────────────────────────────────────────────
// SCORING EXTRACTION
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
    
    // OPTIMIZATION #5: Reduced sleep 500ms -> 150ms
    await sleep(150); 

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
// NEW HELPER: Extract from Visible Row (Phone)
// ─────────────────────────────────────────────
async function extractScoreFromFirstVisibleRow(expectedDigits) {
  return page.evaluate((tableSel, expectedDigits) => {
    const normDigits = (s) => String(s || '').replace(/\D/g, '');

    const rows = Array.from(document.querySelectorAll(`${tableSel} tbody tr`))
      .filter(r => getComputedStyle(r).display !== 'none');

    // pick first visible row that matches the searched phone digits
    const row = rows.find(r => normDigits(r.innerText).includes(expectedDigits));
    if (!row) return null;

    const hoverTarget = row.querySelector('.con-tooltip') || row;
    if (hoverTarget) {
      hoverTarget.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
      hoverTarget.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    }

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
      phone,
      level,
      label: rawLabel || null,
      delivered: delivered ? parseInt(delivered, 10) : null,
      returned: returned ? parseInt(returned, 10) : null,
      tooltipFound: !!tipRaw
    };
  }, TABLE_SEL, String(expectedDigits || ''));
}

// ─────────────────────────────────────────────
// API Helpers (FAIL FAST)
// ─────────────────────────────────────────────
async function apiUpdatePhone(tracking, phone) {
  const res = await axios.post(`${CONFIG.apiBase}/api/public/update/order`, {
    api_token: CONFIG.apiToken,
    user_guid: CONFIG.userGuid,
    tracking,
    tel: phone
  }, { timeout: CONFIG.timeoutMs, validateStatus: () => true });
  
  logger.info(`API update status=${res.status} body=${JSON.stringify(res.data)}`);
  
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

  let master = tracking || readMasterTracking();
  
  if (!master) {
      if (!tracking) logger.warn("No MASTER_TRACKING found. Will attempt creation if validation fails.");
  }

  const p = normPhone(phone);

  // 1) Update phone (Fail Fast)
  if(master) {
      const prev = lastUpdateByTracking.get(master);
      if (!force && prev && prev.phone === p && (Date.now() - prev.at) < SKIP_SAME_PHONE_MS) {
        logger.info(`Skip API update (same phone) tracking=${master} phone=${p}`);
      } else {
        await apiUpdatePhone(master, p); 
        lastUpdateByTracking.set(master, { phone: p, at: Date.now() });
      }
  }

  // 2) Refresh/Ensure Page
  // OPTIMIZATION #2: Removed page.reload() and subsequent wait logic
  await ensureOnOrdersPage();

  if(master) {
      await dataTableSearch(master);
  }

  // 3) Create new master if missing
  let exists = master ? await trackingRowExists(master) : false;
  
  if (!exists) {
    logger.warn(`Tracking ${master || 'NULL'} not found. Creating new master.`);
    const created = await apiCreateOrder(p, CONFIG.defaultWilayaId);
    if (!created?.success || !created?.tracking) throw new Error('Create failed');
    await apiValidateOrder(created.tracking);
    master = created.tracking;
    writeMasterTracking(master);
    lastUpdateByTracking.set(master, { phone: p, at: Date.now() });
    
    process.env.MASTER_TRACKING = master;

    // We do need a reload if we just created a new order to see it in the table list
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForFunction((sel) => !!document.querySelector(sel), { timeout: 30000 }, TABLE_SEL);
    await dataTableSearch(master);
  }

  // 4) Extract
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

  // ─────────────────────────────────────────────
  // NEW ROUTE: /precheck (Lookup Only)
  // ─────────────────────────────────────────────
  app.post('/precheck', (req, res) => {
    queue = queue.then(async () => {
      try {
        await initBrowser();

        const phone = normPhone(req.body?.phone);
        if (!phone || phone.length !== 10) throw new Error("Invalid phone");

        await ensureOnOrdersPage();

        // Search by phone (lookup only)
        await dataTableSearchLoose(phone);

        // Extract score from first visible matching row
        const score = await extractScoreFromFirstVisibleRow(phone);

        if (!score) return res.json({ success: true, found: false, phone });

        res.json({ success: true, found: true, ...score, ts: new Date().toISOString() });
      } catch (e) {
        logger.error(e.message);
        res.status(500).json({ success: false, error: e.message });
      }
    });
  });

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
  // SELF-PING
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
      }, 2 * 60 * 1000);
  }

  logger.info("Warming up browser in background...");
  initBrowser().then(() => logger.info("Browser Warmup Complete."))
                .catch(e => logger.error(`Browser Warmup Failed: ${e.message}`));
}

process.on('SIGINT', async () => { try { await browser?.close(); } finally { process.exit(0); } });
process.on('SIGTERM', async () => { try { await browser?.close(); } finally { process.exit(0); } });

start().catch(e => { logger.error(e.message); process.exit(1); });