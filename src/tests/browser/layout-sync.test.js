/**
 * Browser tests for layout synchronization
 * Tests layout synchronization between browser tabs
 */

const puppeteer = require('puppeteer');
const { failOnPageErrors } = require('../helpers/page-errors');

const BASE_URL = process.env.SERVER_URL || 'http://localhost:3000';

/**
 * Helper function to sleep
 */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Opens the app and waits until it has started. It loads its settings and
 * layouts first, which can take seconds on a busy computer.
 */
async function openApp(page) {
  await page.goto(BASE_URL);
  // Not with the default polling: a page behind another one draws no frames.
  await page.waitForFunction(() => window.app?._initReady, { polling: 100 });
}

describe('Layout Synchronization Tests', () => {
  const pageErrors = failOnPageErrors();
  // Increase timeout for browser tests
  jest.setTimeout(60000);

  let browser;
  let page1;
  let page2;

  beforeAll(async () => {
    browser = await puppeteer.launch({
      headless: 'new',
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu', '--ignore-certificate-errors'],
      timeout: 30000,
      ignoreHTTPSErrors: true
    });

  }, 30000);

  afterAll(async () => {
    if (browser) {
      await browser.close();
    }
  });

  beforeEach(async () => {
    page1 = pageErrors.watch(await browser.newPage());
    page2 = pageErrors.watch(await browser.newPage());
    
    // Set viewport
    await page1.setViewport({ width: 1280, height: 800 });
    await page2.setViewport({ width: 1280, height: 800 });
  });

  afterEach(async () => {
    if (page1) await page1.close();
    if (page2) await page2.close();
  });

  describe('Initial Layout', () => {
    test('should load with default layout', async () => {
      await openApp(page1);
      
      const initialLayout = await page1.evaluate(() => window.app?.currentLayout?.id);
      expect(initialLayout).toBeDefined();
    });

    test('should have same layout on both pages', async () => {
      await openApp(page1);
      await openApp(page2);
      
      const layout1 = await page1.evaluate(() => window.app?.currentLayout?.id);
      const layout2 = await page2.evaluate(() => window.app?.currentLayout?.id);
      
      expect(layout1).toBe(layout2);
    });
  });

  describe('Layout Change Synchronization', () => {
    test('should NOT sync layout changes between tabs (per-device preference)', async () => {
      await openApp(page1);
      await openApp(page2);

      // Enable sticky mode on both pages
      await page1.evaluate(() => {
        window.app.sticky = true;
        window.app.saveStickyConfig();
      });
      await page2.evaluate(() => {
        window.app.sticky = true;
        window.app.saveStickyConfig();
      });
      await sleep(500);

      // Get available layouts
      const layouts = await page1.evaluate(() => {
        return window.app.layouts?.map(l => ({ id: l.id, name: l.name })) || [];
      });

      if (layouts.length > 1) {
        const layoutBefore = await page2.evaluate(() => window.app?.currentLayout?.id);

        // Select a different layout on page 1 via the public API
        const targetLayout = layouts.find(l => l.id === 'columns-2') || layouts[1];

        await page1.evaluate((layoutId) => {
          window.app.setLayout(layoutId);
        }, targetLayout.id);

        await sleep(1000);

        // Layout is a per-device (per-browser localStorage) preference:
        // page 2 must keep its own layout instead of following page 1.
        const layoutAfter = await page2.evaluate(() => window.app?.currentLayout?.id);
        expect(layoutAfter).toBe(layoutBefore);

        // Page 1 applied its own choice.
        const layout1 = await page1.evaluate(() => window.app?.currentLayout?.id);
        expect(layout1).toBe(targetLayout.id);
      }
    });
  });

  describe('Panel Structure', () => {
    test('should have matching panel counts', async () => {
      await openApp(page1);
      await openApp(page2);
      
      const panelCount1 = await page1.evaluate(() => {
        return document.querySelectorAll('.layout-panel').length;
      });
      
      const panelCount2 = await page2.evaluate(() => {
        return document.querySelectorAll('.layout-panel').length;
      });
      
      expect(panelCount1).toBe(panelCount2);
    });

    test('should have tabs containers in each panel', async () => {
      await openApp(page1);
      
      const tabsContainers = await page1.evaluate(() => {
        const containers = document.querySelectorAll('[id$="-tabs"], #tabs');
        return Array.from(containers).map(c => c.id);
      });
      
      expect(tabsContainers.length).toBeGreaterThan(0);
    });
  });

  describe('Active Session Per Panel', () => {
    test('should track active sessions per panel', async () => {
      await openApp(page1);
      
      const activeSessionMap = await page1.evaluate(() => {
        const map = window.app?.activeSessionPerPanel;
        return map ? Object.fromEntries(map) : {};
      });
      
      expect(activeSessionMap).toBeDefined();
    });
  });
});