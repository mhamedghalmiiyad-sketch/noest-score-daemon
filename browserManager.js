// browserManager.js
import fs from 'fs/promises';
import path from 'path';
import puppeteer from 'puppeteer';
import UserAgent from 'user-agents';

const WS_ENDPOINT_PATH = path.join(__dirname, 'wsEndpoint.txt');
let browserInstance = null;

export async function getBrowser() {
  if (browserInstance?.isConnected()) return browserInstance;      // reuse

  try {
    const ws = await fs.readFile(WS_ENDPOINT_PATH, 'utf8');
    browserInstance = await puppeteer.connect({ browserWSEndpoint: ws });
    return browserInstance;
  } catch { /* fall through */ }

  // cold-start
  const ua = new UserAgent({ deviceCategory: 'desktop' }).toString();
  browserInstance = await puppeteer.launch({
    headless: 'new',
    userDataDir: path.join(__dirname, 'puppeteer_profile'),
    args: [
      '--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage',
      '--disable-gpu', '--disable-accelerated-2d-canvas', '--no-first-run',
      '--no-zygote', '--window-size=1920,1080', `--user-agent=${ua}`,
      '--disable-webgl',
      '--disable-features=IsolateOrigins,site-per-process,NetworkService',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding'
    ]
  });
  await fs.writeFile(WS_ENDPOINT_PATH, browserInstance.wsEndpoint());
  return browserInstance;
}

export async function closeBrowser() {
  if (browserInstance?.isConnected()) await browserInstance.close();
}
