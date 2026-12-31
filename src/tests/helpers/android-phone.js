/**
 * Chrome on a real Android system, driven like a person does: touches come
 * from Android and its own keyboard opens. Puppeteer only looks at the page.
 * Same functions as `iphone.js`.
 */
const puppeteer = require('puppeteer');
const { startEmulator } = require('./android-emulator');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function startAndroidPhone() {
  const { adb, stop: stopEmulator } = await startEmulator();
  let browser = null;
  let page = null;
  let origin = null; // where the page is on the screen, in pixels
  const errors = [];

  const stop = async () => {
    if (browser) await browser.disconnect().catch(() => {});
    await stopEmulator();
  };

  const evaluate = (fn, ...args) => page.evaluate(fn, ...args);

  try {
    // Without this file Chrome starts with its welcome screens.
    await adb('shell', 'echo "_ --disable-fre --no-first-run --no-default-browser-check --ignore-certificate-errors" > /data/local/tmp/chrome-command-line');
    await adb('shell', 'am set-debug-app --persistent com.android.chrome');
    await adb('shell', 'pm grant com.android.chrome android.permission.POST_NOTIFICATIONS');
    await adb('shell', 'am start -W -n com.android.chrome/com.google.android.apps.chrome.Main -d about:blank');
    const port = (await adb('forward', 'tcp:0', 'localabstract:chrome_devtools_remote')).trim();
    for (let tries = 0; !browser; tries++) {
      try {
        browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: null, protocolTimeout: 60000 });
      } catch (err) {
        if (tries === 60) throw err;
        await wait(1000);
      }
    }
    [page] = await browser.pages();
    page.on('pageerror', (error) => errors.push(`uncaught: ${error.stack || error.message}`));
    page.on('console', (message) => { if (message.type() === 'error') errors.push(`console: ${message.text()}`); });
  } catch (err) {
    await stop();
    throw err;
  }

  // A finger on the screen, at a position in the page. It can stay for `hold`
  // milliseconds and then move to `to`.
  async function touch(from, { hold = 60, to } = {}) {
    const pixels = ({ x, y }) => `${Math.round(origin.x + x * origin.scale)} ${Math.round(origin.y + y * origin.scale)}`;
    const steps = [`input motionevent DOWN ${pixels(from)}`, `sleep ${hold / 1000}`];
    if (to) {
      for (let i = 1; i <= 8; i++) {
        steps.push(`input motionevent MOVE ${pixels({ x: from.x + (to.x - from.x) * i / 8, y: from.y + (to.y - from.y) * i / 8 })}`);
      }
    }
    steps.push(`input motionevent UP ${pixels(to || from)}`);
    await adb('shell', steps.join('; '));
  }

  return {
    evaluate,
    touch,
    stop,
    async open(url) {
      await adb('reverse', `tcp:${new URL(url).port}`, `tcp:${new URL(url).port}`);
      await page.goto(url);
      // Find the page on the screen: touch it and ask where that was. Android
      // drops touches while a window is still opening, so until one arrives.
      const [width, height] = (await adb('shell', 'wm size')).match(/(\d+)x(\d+)\s*$/).slice(1).map(Number);
      await evaluate(() => {
        window.__touched = null;
        const see = (event) => {
          event.preventDefault();
          event.stopImmediatePropagation();
          window.__touched = { x: event.touches[0].clientX, y: event.touches[0].clientY, scale: devicePixelRatio };
        };
        window.addEventListener('touchstart', see, { capture: true, passive: false, once: true });
      });
      const at = { x: Math.round(width / 2), y: Math.round(height / 2) };
      let seen = null;
      for (let tries = 0; !seen; tries++) {
        if (tries === 30) throw new Error('No touch reaches the page');
        await adb('shell', `input tap ${at.x} ${at.y}`);
        await wait(1000);
        seen = await evaluate(() => window.__touched);
      }
      origin = { x: at.x - seen.x * seen.scale, y: at.y - seen.y * seen.scale, scale: seen.scale };
    },
    takeErrors: async () => errors.splice(0),
    keyboardOpen: async () => /mInputShown=true/.test(await adb('shell', 'dumpsys input_method')),
    // The Back button, as people do it.
    hideKeyboard: () => adb('shell', 'input keyevent KEYCODE_BACK'),
    // Addresses of the tabs the page opened. Closes them again.
    async openedTabs() {
      const tabs = (await browser.pages()).filter((tab) => tab !== page);
      const urls = [];
      for (const tab of tabs) {
        for (let tries = 0; tries < 20 && /^(about:blank)?$/.test(tab.url()); tries++) await wait(250);
        urls.push(tab.url());
        await tab.close();
      }
      await page.bringToFront();
      return urls;
    },
    screenshot: () => adb('exec-out', 'screencap', '-p')
  };
}

module.exports = { startAndroidPhone };
