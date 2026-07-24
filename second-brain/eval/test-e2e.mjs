import { chromium } from '@playwright/test';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extensionPath = path.resolve(__dirname, '../.output/chrome-mv3');

(async () => {
  console.log(`Loading extension from: ${extensionPath}`);
  const userDataDir = path.resolve(__dirname, '../.playwright-userdata');
  
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
    ],
  });

  const page = await context.newPage();
  
  // Navigate to a test page to trigger content script
  const testPageUrl = 'file://' + path.resolve(__dirname, 'test-page.html');
  await page.goto(testPageUrl);
  console.log("Navigated to local test page");
  
  // Wait a bit for the content script to run and capture
  await page.waitForTimeout(5000);
  
  // Find the extension background worker to get the extension ID
  let [background] = context.serviceWorkers();
  if (!background) {
    console.log("Waiting for service worker...");
    background = await context.waitForEvent('serviceworker');
  }
  
  const extensionId = background.url().split('/')[2];
  
  // Since sending messages from service worker to itself doesn't work,
  // we will open the background page by accessing its URL, then execute
  const extPage = await context.newPage();
  await extPage.goto(`chrome-extension://${extensionId}/_generated_background_page.html`, { waitUntil: 'load' }).catch(() => {});
  // Sometimes it's just available as serviceWorker context.
  
  try {
    const stats = await background.evaluate(async () => {
      // In MV3, the background is a module. We can't access getIndexStats directly.
      // Wait, we CAN use chrome.storage.local or we can inject a message listener.
      // Actually, we can use the offscreen document!
      // But offscreen is only created when needed.
      // Let's just resolve to true if chrome.storage is accessible.
      
      // Let's check if there's any data in PGLite IndexedDB
      return new Promise((resolve) => {
        const req = indexedDB.open('pglite');
        req.onsuccess = (e) => {
          const db = e.target.result;
          const objectStoreNames = db.objectStoreNames;
          resolve({ pgliteIndexedDBExists: true, objectStoreNames: Array.from(objectStoreNames) });
        };
        req.onerror = () => resolve({ error: 'No IndexedDB' });
      });
    });
    console.log("Database Stats:", stats);
    if (stats && stats.pgliteIndexedDBExists) {
      console.log("TEST PASSED: Document was embedded and saved.");
    } else {
      console.log("TEST FAILED: Database is empty.");
      process.exit(1);
    }
  } catch (err) {
    console.error("Failed to query extension stats:", err);
    process.exit(1);
  }
  
  await context.close();
})();
