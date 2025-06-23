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
  dummyOrderTracking: 'C0Z-35B-09422636',
  trackingPageUrl: 'https://app.noest-dz.com/validation/orders',
  loginUrl: 'https://app.noest-dz.com/login',
  credentials: {
    email: 'almaparfum16@gmail.com',
    password: '21oct2025'
  },
  apiTimeout: 10000,
  maxRetries: 3,
  retryDelay: 2000,
  /**
   * When TRUE the script will *always* close the browser instance and remove the
   * wsEndpoint file at the end of every run.  This guarantees that `node` has
   * no outstanding handles, so a single CTRL‑C cleanly terminates the process.
   */
  alwaysCloseBrowser: true
};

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

// ─────────────────────────────────────────────
// Utility helpers
// ─────────────────────────────────────────────
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const rand = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;
const delay = (ms, j = 0.1) => sleep(ms + ms * j * (Math.random() - 0.5));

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
// API: update or create order with phone
// ─────────────────────────────────────────────
async function updateOrderPhone(tracking, newPhone) {
  return withRetry(async () => {
    const update = await axios.post(
      'https://app.noest-dz.com/api/public/update/order',
      { api_token: CONFIG.apiToken, user_guid: CONFIG.userGuid, tracking, tel: newPhone },
      { timeout: CONFIG.apiTimeout, validateStatus: () => true }
    );
    if (update.data?.success) return { success: true, tracking };

    const create = await axios.post(
      'https://app.noest-dz.com/api/public/create/order',
      {
        api_token: CONFIG.apiToken,
        user_guid: CONFIG.userGuid,
        client: 'Test',
        phone: newPhone,
        adresse: 'Test',
        wilaya_id: 14,
        commune: 'Test',
        montant: 2000,
        produit: 'test',
        type_id: 1,
        poids: 10,
        stop_desk: 0
      },
      { timeout: CONFIG.apiTimeout, validateStatus: () => true }
    );
    if (create.data?.success && create.data.tracking) return { success: true, tracking: create.data.tracking, isNew: true };
    throw new Error('Order update/create failed');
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
  } catch {/* cold‑start */ }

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
// Robust Risk extraction
// ─────────────────────────────────────────────
async function extractRiskInfo(page, phone) {
  const digits = phone.replace(/\D/g, '');
  let info = {
    level: 'Unknown',
    delivered: 0,
    returned: 0,
    message: 'Info not found'
  };

  try {
    await page.waitForFunction(
      (d) => Array.from(document.querySelectorAll('tr')).some(r => r.innerText.replace(/\D/g, '').includes(d)),
      { timeout: 5000 },
      digits
    );

    const result = await page.evaluate(d => {
      const cleanDigits = (str) => str.replace(/\D/g, '');
      const rows = Array.from(document.querySelectorAll('tr'));
      const row = rows.find(r => cleanDigits(r.innerText).includes(d));
      if (!row) return null;

      let riskText = row.getAttribute('data-bs-original-title') || '';
      if (!riskText) {
        const scoreEl = row.querySelector('[class*="cust_scoring"], [class*="alert_"], [class*="risk"], [class*="scoring"]');
        if (scoreEl) {
          riskText = scoreEl.getAttribute('title') || scoreEl.textContent || '';
        }
      }
      if (!riskText) riskText = row.innerText;

      const lower = riskText.toLowerCase();
      let level = 'Unknown';
      if (/(élevé|high|😤)/.test(lower)) level = 'High';
      else if (/(moyen|medium|😟)/.test(lower)) level = 'Medium';
      else if (/(faible|low|😊)/.test(lower)) level = 'Low';
      else if (/(aucun|none|😶)/.test(lower)) level = 'None';

      const deliveredMatch = riskText.match(/livr[ée]s?\s*:?[\s–-]*?(\d+)/i);
      const returnedMatch = riskText.match(/retourn[ée]s?\s*:?[\s–-]*?(\d+)/i);
      const delivered = deliveredMatch ? parseInt(deliveredMatch[1], 10) : 0;
      const returned = returnedMatch ? parseInt(returnedMatch[1], 10) : 0;

      return {
        level,
        delivered,
        returned,
        message: `${level} risk – ${delivered} livrés, ${returned} retournés`
      };
    }, digits);

    if (result) info = result;
  } catch (err) {
    logger.warn(`Risk extraction error handled: ${err.message}`);
  }

  return info;
}

async function extractRiskInfoFromHTML(page, phone) {
  const html = await page.content();
  if (!html.includes(phone.replace(/\D/g, ''))) return null;
  return { level: 'Unknown', delivered: 0, returned: 0, message: 'Found phone in HTML but no scoring' };
}

async function extractRiskInfoEnhanced(page, phone) {
  let info = await extractRiskInfo(page, phone);
  if (info.level === 'Unknown') {
    const htmlInfo = await extractRiskInfoFromHTML(page, phone);
    if (htmlInfo) info = htmlInfo;
  }
  return info;
}

// ─────────────────────────────────────────────
// Output helper
// ─────────────────────────────────────────────
function formatOutput(r) {
  const emoji = { High: '😤', Medium: '😟', Low: '😊', None: '😶', Unknown: '❓' }[r.level] || '❓';
  return `${r.phone} | ${emoji} ${r.level} | Livrés:${r.delivered} Retournés:${r.returned} | ${r.returnRate || '0.0'}%`;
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
    const info = await extractRiskInfoEnhanced(page, CONFIG.phone);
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
