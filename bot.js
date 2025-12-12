const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const UserAgent = require('user-agents');
const axios = require('axios');
const fs = require('fs').promises;
const path = require('path');
const winston = require('winston');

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
    new winston.transports.File({ filename: path.join(__dirname, 'bot.log') })
  ]
});

// ─────────────────────────────────────────────
// Puppeteer + Stealth
// ─────────────────────────────────────────────
puppeteer.use(StealthPlugin());

// ─────────────────────────────────────────────
// Configuration
// ─────────────────────────────────────────────
const CONFIG = {
  apiToken: '35deBu3zCrJgtrvJYTN9JdHxkaQXx3v1UP8',
  userGuid: 'C0Z37DSW',
  phone: process.argv[2] || '0540178342',
  dummyOrderTracking: 'C0Z-35B-09448549',
  trackingPageUrl: 'https://app.noest-dz.com/validation/orders',
  loginUrl: 'https://app.noest-dz.com/login',
  credentials: {
    email: 'almaparfum16@gmail.com',
    password: '21oct2025'
  },
  apiTimeout: 10000,
  maxRetries: 3,
  retryDelay: 2000,
  alwaysCloseBrowser: true
};

const API_BASE = 'https://app.noest-dz.com';

// ─────────────────────────────────────────────
// Paths
// ─────────────────────────────────────────────
const PUPPETEER_USER_DATA_DIR = path.join(__dirname, 'puppeteer_profile');
const WS_ENDPOINT_PATH = path.join(__dirname, 'wsEndpoint.txt');
const RESULTS_JSON_PATH = path.join(__dirname, 'risk_results.json');
const RESULTS_CSV_PATH = path.join(__dirname, 'risk_results.csv');

// ─────────────────────────────────────────────
// Globals
// ─────────────────────────────────────────────
let browserInstance = null;
const communeCache = new Map();

// ─────────────────────────────────────────────
// Utility helpers
// ─────────────────────────────────────────────
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const rand = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

async function withRetry(fn, max = CONFIG.maxRetries, base = CONFIG.retryDelay, label = 'Operation') {
  let err;
  for (let a = 1; a <= max; a++) {
    try {
      logger.info(`${label} attempt ${a}/${max}`);
      return await fn();
    } catch (e) {
      err = e;
      logger.warn(`${label} failed: ${e.message}`);
      if (a < max) {
        const wait = base * Math.pow(1.5, a - 1);
        logger.info(`Retrying in ${wait}ms`);
        await sleep(wait);
      }
    }
  }
  throw err;
}

async function quickType(page, selector, text) {
  await page.waitForSelector(selector, { timeout: 5000 });
  await page.evaluate((sel, txt) => {
    const el = document.querySelector(sel);
    if (!el) return;
    el.value = '';
    el.focus();
    el.value = txt;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, selector, text);
}

// ─────────────────────────────────────────────
// Results persistence helpers
// ─────────────────────────────────────────────
async function loadResults() {
  try {
    const raw = await fs.readFile(RESULTS_JSON_PATH, 'utf8');
    return JSON.parse(raw);
  } catch {
    return [];
  }
}

async function saveResults(arr) {
  await fs.writeFile(RESULTS_JSON_PATH, JSON.stringify(arr, null, 2));
  const header = 'Phone,Level,Delivered,Returned,ReturnRate,Message,Timestamp\n';
  const csv = arr.map(r => `${r.phone},${r.level},${r.delivered},${r.returned},${r.returnRate},"${r.message}",${r.timestamp}`).join('\n');
  await fs.writeFile(RESULTS_CSV_PATH, header + csv);
}

async function addResult(phone, info) {
  const res = await loadResults();
  const entry = {
    phone,
    ...info,
    returnRate: info.delivered ? ((info.returned / info.delivered) * 100).toFixed(1) : '0.0',
    timestamp: new Date().toISOString()
  };
  res.push(entry);
  await saveResults(res);
  return entry;
}

// ─────────────────────────────────────────────
// API: Helper to get valid commune
// ─────────────────────────────────────────────
async function getValidCommuneName(wilayaId) {
  if (communeCache.has(wilayaId)) return communeCache.get(wilayaId);

  const res = await axios.get(`${API_BASE}/api/public/get/communes`, {
    params: {
      api_token: CONFIG.apiToken,
      user_guid: CONFIG.userGuid,
      wilaya_id: wilayaId
    },
    timeout: CONFIG.apiTimeout,
    validateStatus: () => true
  });

  if (res.status !== 200 || !Array.isArray(res.data)) {
    throw new Error(`Failed to get communes. status=${res.status} body=${JSON.stringify(res.data)}`);
  }

  const active = res.data.find(c => c && (c.is_active === 1 || c.is_active === true)) || res.data[0];
  if (!active?.nom) throw new Error('No valid commune returned by API');

  communeCache.set(wilayaId, active.nom);
  return active.nom;
}

// ─────────────────────────────────────────────
// API: Update or Create order
// ─────────────────────────────────────────────
async function updateOrderPhone(tracking, newPhone) {
  return withRetry(async () => {
    // 1. Try UPDATE
    const update = await axios.post(
      `${API_BASE}/api/public/update/order`,
      { api_token: CONFIG.apiToken, user_guid: CONFIG.userGuid, tracking, tel: newPhone },
      { timeout: CONFIG.apiTimeout, validateStatus: () => true }
    );

    if (update.data?.success) return { success: true, tracking };

    // 2. Fallback CREATE
    const wilayaId = 14;
    const communeName = await getValidCommuneName(wilayaId);

    const create = await axios.post(
      `${API_BASE}/api/public/create/order`,
      {
        api_token: CONFIG.apiToken,
        user_guid: CONFIG.userGuid,
        reference: `TEST-${Date.now()}`,
        client: 'Test',
        phone: newPhone,
        adresse: 'Test',
        wilaya_id: wilayaId,
        commune: communeName,
        montant: 2000,
        produit: 'test',
        type_id: 1,
        poids: 10,
        stop_desk: 0
      },
      { timeout: CONFIG.apiTimeout, validateStatus: () => true }
    );

    if (create.data?.success && create.data.tracking) {
      return { success: true, tracking: create.data.tracking, isNew: true };
    }

    throw new Error(`Order update/create failed. update=${JSON.stringify(update.data)} create=${JSON.stringify(create.data)}`);
  }, CONFIG.maxRetries, CONFIG.retryDelay, 'UpdateOrder');
}

// ─────────────────────────────────────────────
// Persistent browser manager
// ─────────────────────────────────────────────
async function getBrowser() {
  if (!CONFIG.alwaysCloseBrowser && browserInstance?.isConnected()) return browserInstance;
  try {
    if (!CONFIG.alwaysCloseBrowser) {
      const ws = await fs.readFile(WS_ENDPOINT_PATH, 'utf8');
      browserInstance = await puppeteer.connect({ browserWSEndpoint: ws, timeout: 10000 });
      logger.info('Re‑connected to existing browser');
      return browserInstance;
    }
  } catch { /* cold‑start */ }

  const ua = new UserAgent({ deviceCategory: 'desktop' }).toString();
  browserInstance = await puppeteer.launch({
    headless: 'new',
    userDataDir: PUPPETEER_USER_DATA_DIR,
    args: [
      '--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu',
      '--disable-accelerated-2d-canvas', '--no-first-run', '--no-zygote', '--window-size=1920,1080',
      `--user-agent=${ua}`, '--disable-webgl',
      '--disable-features=IsolateOrigins,site-per-process,NetworkService',
      '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'
    ]
  });
  if (!CONFIG.alwaysCloseBrowser) {
    await fs.writeFile(WS_ENDPOINT_PATH, browserInstance.wsEndpoint());
  }
  logger.info('Launched new browser');
  return browserInstance;
}

async function cleanupAndExit(code = 0) {
  try {
    if (browserInstance?.isConnected()) {
      await browserInstance.close();
      browserInstance = null;
    }
    await fs.unlink(WS_ENDPOINT_PATH).catch(() => { /* ignored */ });
  } finally {
    process.exit(code);
  }
}

process.on('SIGINT', () => cleanupAndExit(0));
process.on('SIGTERM', () => cleanupAndExit(0));

// ─────────────────────────────────────────────
// Auth & navigation helpers
// ─────────────────────────────────────────────
async function performLogin(page) {
  await page.goto(CONFIG.loginUrl, { waitUntil: 'load', timeout: 30000 });
  await quickType(page, 'input[type="email"]', CONFIG.credentials.email);
  await quickType(page, 'input[type="password"]', CONFIG.credentials.password);
  await page.click('button[type="submit"]');
  await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => { });
  return !page.url().includes('login');
}

async function navigateToOrdersPage(page) {
  return withRetry(async () => {
    await page.goto(CONFIG.trackingPageUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    if (page.url().includes('login')) {
      const ok = await performLogin(page);
      if (!ok) throw new Error('Login failed');
      await page.goto(CONFIG.trackingPageUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    }
    await page.waitForSelector('table.dataTable', { timeout: 20000 });
    return true;
  }, CONFIG.maxRetries, CONFIG.retryDelay, 'Navigate');
}

async function searchForOrder(page, tracking) {
  const sel = await Promise.race([
    page.waitForSelector('.dataTables_filter input', { timeout: 5000 }).then(() => '.dataTables_filter input'),
    page.waitForSelector('input[type="search"]', { timeout: 5000 }).then(() => 'input[type="search"]')
  ]).catch(() => null);
  if (!sel) throw new Error('Search box not found');
  await page.focus(sel);
  await page.click(sel, { clickCount: 3 });
  await page.type(sel, tracking, { delay: rand(30, 75) });
  await page.waitForFunction(
    (t) => Array.from(document.querySelectorAll('tr')).some(r => r.innerText.includes(t)),
    { timeout: 5000 },
    tracking
  );
}

// ─────────────────────────────────────────────
// Risk extraction with WAIT for Tooltip data
// ─────────────────────────────────────────────
async function extractRiskInfo(page, phone) {
  const digits = phone.replace(/\D/g, '');

  // 1) Wait until ANY tooltip for this phone contains "Livrés:" (meaning scoring loaded)
  try {
    await page.waitForFunction((d) => {
      const tips = Array.from(document.querySelectorAll(`.cust_scoring_${d} .tooltip`));
      return tips.some(t => /Livr[ée]s?\s*:\s*\d+/i.test(t.textContent || ''));
    }, { timeout: 20000 }, digits);
  } catch (e) {
    logger.warn(`Timeout waiting for scoring data for ${digits}`);
  }

  // 2) Extract: choose the non d-none block (Low/Medium/High), parse tooltip + label
  const info = await page.evaluate((d) => {
    const span = document.querySelector(`.cust_scoring_${d}`);
    if (!span) return null;

    const blocks = Array.from(span.querySelectorAll('.con-tooltip'));
    const visible = blocks.find(b => !b.classList.contains('d-none')) || blocks[0];
    if (!visible) return null;

    // Find the tooltip that actually has numbers
    const tipEl = Array.from(visible.querySelectorAll('.tooltip'))
      .find(t => /Livr[ée]s?\s*:\s*\d+/i.test(t.textContent || '')) || visible.querySelector('.tooltip');

    const tipTextRaw = (tipEl?.textContent || '');
    const tipText = tipTextRaw.replace(/\s+/g, ' ').trim();

    const delivered = parseInt((tipTextRaw.match(/Livr[ée]s?\s*:\s*(\d+)/i) || [])[1] || '0', 10);
    const returned  = parseInt((tipTextRaw.match(/Retourn[ée]s?\s*:\s*(\d+)/i) || [])[1] || '0', 10);

    // Label is the visible text minus tooltip text
    const raw = (visible.textContent || '').replace(/\s+/g, ' ').trim();
    const label = tipText ? raw.replace(tipText, '').trim() : raw;

    let level = 'Unknown';
    if (/Faible|Low|😊/i.test(label)) level = 'Low';
    else if (/Moyen|Medium|😟/i.test(label)) level = 'Medium';
    else if (/Élevé|High|😤/i.test(label)) level = 'High';
    else if (/Aucune|None|😶/i.test(label)) level = 'None';

    return { level, delivered, returned, message: label || 'Scoring found' };
  }, digits);

  return info || { level: 'Unknown', delivered: 0, returned: 0, message: 'Info not found' };
}

// ─────────────────────────────────────────────
// Output helper
// ─────────────────────────────────────────────
function formatOutput(r) {
  // Uses message for the full French label
  return `${r.phone} | ${r.message} | Livrés:${r.delivered} Retournés:${r.returned} | ${r.returnRate || '0.0'}%`;
}

// ─────────────────────────────────────────────
// Main
// ─────────────────────────────────────────────
async function main() {
  const start = Date.now();
  let page;
  try {
    const upd = await updateOrderPhone(CONFIG.dummyOrderTracking, CONFIG.phone);
    
    const browser = await getBrowser();
    page = await browser.newPage();
    await page.setViewport({ width: 1920, height: 1080 });
    
    // NOTE: If you still get 'None' or timeouts, try commenting out this interception block
    await page.setRequestInterception(true);
    page.on('request', req => {
      const t = req.resourceType();
      const u = req.url().toLowerCase();
      const bT = ['image', 'stylesheet', 'font', 'media'];
      const bU = ['analytics', 'facebook', 'ads', 'doubleclick'];
      if (bT.includes(t) || bU.some(x => u.includes(x))) req.abort(); else req.continue();
    });

    await navigateToOrdersPage(page);
    await searchForOrder(page, upd.tracking);
    
    const info = await extractRiskInfo(page, CONFIG.phone);
    const res = await addResult(CONFIG.phone, info);
    
    console.log(formatOutput(res));
    logger.info(formatOutput(res));

  } catch (e) {
    logger.error(e.message);
    process.exitCode = 1;
  } finally {
    if (page && !page.isClosed()) await page.close();

    if (CONFIG.alwaysCloseBrowser) {
      await cleanupAndExit(process.exitCode ?? 0);
    } else {
      logger.info(`Done in ${(Date.now() - start) / 1000}s`);
    }
  }
}

if (require.main === module) {
  main();
}

module.exports = { main, CONFIG };