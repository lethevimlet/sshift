/**
 * Safari on iOS, in a simulator on macOS, driven by Apple's safaridriver:
 * touches are real ones for iOS and its own keyboard opens.
 * Same functions as `android-phone.js`.
 *
 * Needs `sudo safaridriver --enable` once, and in the Simulator app I/O >
 * Keyboard > Connect Hardware Keyboard off (otherwise iOS shows no keyboard).
 */
const { promisify } = require('util');
const execFile = promisify(require('child_process').execFile);
const { Builder, Capabilities } = require('selenium-webdriver');
const { Pointer } = require('selenium-webdriver/lib/input');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const simctl = async (args, options) => (await execFile('xcrun', ['simctl', ...args], { maxBuffer: 1 << 26, ...options })).stdout;

// An iPhone with the newest iOS there is.
async function findSimulator() {
  const { devices } = JSON.parse(await simctl(['list', 'devices', 'available', '-j']));
  const version = (runtime) => (runtime.match(/iOS-(\d+)-(\d+)/) || []).slice(1).reduce((sum, n) => sum * 100 + Number(n), 0);
  const phones = Object.entries(devices)
    .filter(([runtime]) => version(runtime))
    .sort(([a], [b]) => version(b) - version(a))
    .flatMap(([, list]) => list.filter((device) => device.name.startsWith('iPhone')));
  if (!phones.length) throw new Error('No iPhone simulator is installed');
  return phones[0];
}

async function startIphone() {
  const device = await findSimulator();
  const wasRunning = device.state === 'Booted';
  let driver = null;
  let page = null; // window handle
  let fullHeight = 0; // of the page without a keyboard

  const stop = async () => {
    if (driver) await driver.quit().catch(() => {});
    if (!wasRunning) await simctl(['shutdown', device.udid]).catch(() => {});
  };

  try {
    await simctl(['bootstatus', device.udid, '-b'], { timeout: 10 * 60000 });
    driver = await new Builder().withCapabilities(new Capabilities({
      browserName: 'safari', platformName: 'iOS', 'safari:useSimulator': true, 'safari:deviceUDID': device.udid
    })).build();
    page = await driver.getWindowHandle();
  } catch (err) {
    await stop();
    throw err;
  }

  const evaluate = (fn, ...args) => driver.executeScript(fn, ...args);

  return {
    evaluate,
    stop,
    async open(url) {
      await driver.get(url);
      fullHeight = await evaluate(() => {
        window.__errors = [];
        window.addEventListener('error', (event) => window.__errors.push(`uncaught: ${event.message}`));
        window.addEventListener('unhandledrejection', (event) => window.__errors.push(`uncaught: ${event.reason}`));
        const log = console.error;
        console.error = (...args) => { window.__errors.push(`console: ${args.join(' ')}`); log.apply(console, args); };
        return window.visualViewport.height;
      });
    },
    takeErrors: () => evaluate(() => window.__errors.splice(0)),
    // A finger on the screen, at a position in the page. It can stay for
    // `hold` milliseconds and then move to `to`.
    async touch(from, { hold = 60, to } = {}) {
      const move = ({ x, y }, duration) => ({ type: 'pointerMove', origin: 'viewport', x: Math.round(x), y: Math.round(y), duration });
      await driver.actions({ async: true }).insert(new Pointer('finger', Pointer.Type.TOUCH),
        move(from, 0), { type: 'pointerDown', button: 0 }, { type: 'pause', duration: hold },
        ...(to ? [move(to, 500)] : []), { type: 'pointerUp', button: 0 }).perform();
    },
    keyboardOpen: async () => fullHeight - await evaluate(() => window.visualViewport.height) > 150,
    // The same as "Done" above the keyboard, which safaridriver can't touch.
    async hideKeyboard() {
      await evaluate(() => { document.activeElement.blur(); });
      await wait(1000);
    },
    // Addresses of the tabs the page opened. Closes them again.
    async openedTabs() {
      const urls = [];
      for (const tab of await driver.getAllWindowHandles()) {
        if (tab === page) continue;
        await driver.switchTo().window(tab);
        let url = '';
        for (let tries = 0; tries < 20 && /^(about:blank)?$/.test(url || ''); tries++) {
          if (tries) await wait(250);
          url = await driver.getCurrentUrl();
        }
        urls.push(url);
        await driver.close();
      }
      await driver.switchTo().window(page);
      return urls;
    },
    screenshot: () => simctl(['io', device.udid, 'screenshot', '-'], { encoding: 'buffer' })
  };
}

module.exports = { startIphone };
