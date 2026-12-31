/**
 * Safari on iOS, in a simulator on macOS, driven by Apple's safaridriver:
 * touches are real ones for iOS and its own keyboard opens.
 * Same functions as `android-phone.js`.
 *
 * Needs `sudo safaridriver --enable` once, and in the Simulator app I/O >
 * Keyboard > Connect Hardware Keyboard off (otherwise iOS shows no keyboard).
 * That is a setting of each simulated phone.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { promisify } = require('util');
const { spawn, ...childProcess } = require('child_process');
const { Builder, Capabilities, error } = require('selenium-webdriver');
const { Pointer } = require('selenium-webdriver/lib/input');
const { freePort } = require('./isolated-app');

const execFile = promisify(childProcess.execFile);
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

// Selenium would start safaridriver itself, but only waits 30 seconds for it
// (too short on a busy small computer), only on IPv4, and hides what it prints.
async function startSafaridriver() {
  const port = await freePort();
  const child = spawn('safaridriver', ['--port', String(port), '--diagnose'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  let ended = null;
  child.stdout.on('data', (data) => { output += data; });
  child.stderr.on('data', (data) => { output += data; });
  child.on('error', (err) => { ended = err.message; });
  child.on('exit', (code, signal) => { ended = ended || `ended with ${signal || code}`; });

  const deadline = Date.now() + 4 * 60000;
  const problems = {};
  for (;;) {
    for (const url of [`http://127.0.0.1:${port}`, `http://[::1]:${port}`]) {
      try {
        const res = await fetch(`${url}/status`, { signal: AbortSignal.timeout(10000) });
        if (res.ok) return { url, stop: () => child.kill() };
        problems[url] = `status ${res.status}`;
      } catch (err) {
        problems[url] = String(err.cause || err);
      }
    }
    if (ended || Date.now() > deadline) {
      child.kill();
      throw new Error(`safaridriver ${ended || 'does not answer'} ${JSON.stringify(problems)}\n${output}`);
    }
    await wait(500);
  }
}

// The first start of Safari in a new simulator can take longer than safaridriver
// waits for it ("timed out while connecting to a Safari instance").
async function startSafari(url, udid) {
  const capabilities = new Capabilities({
    browserName: 'safari', platformName: 'iOS', 'safari:useSimulator': true, 'safari:deviceUDID': udid
  });
  for (let tries = 1; ; tries++) {
    try {
      return await new Builder().usingServer(url).withCapabilities(capabilities).build();
    } catch (err) {
      if (tries === 3 || !(err instanceof error.SessionNotCreatedError)) throw err;
      console.warn('Safari did not start:', err.message);
      await wait(5000);
    }
  }
}

// What safaridriver logged, next to the screenshots.
function saveDriverLogs(since) {
  const logs = path.join(os.homedir(), 'Library', 'Logs', 'com.apple.WebDriver');
  if (!process.env.E2E_ARTIFACTS || !fs.existsSync(logs)) return;
  fs.cpSync(logs, path.join(process.env.E2E_ARTIFACTS, 'safaridriver'), {
    recursive: true,
    filter: (file) => fs.statSync(file).isDirectory() || fs.statSync(file).mtimeMs >= since
  });
}

// Runs in the page. Keeps the errors, and which touches and clicks arrived, so
// that a failed test shows whether the phone or the app ignored a tap.
function watchPage() {
  window.__errors = [];
  window.__events = [];
  window.addEventListener('error', (event) => window.__errors.push(`uncaught: ${event.message}`));
  window.addEventListener('unhandledrejection', (event) => window.__errors.push(`uncaught: ${event.reason}`));
  const log = console.error;
  console.error = (...args) => { window.__errors.push(`console: ${args.join(' ')}`); log.apply(console, args); };

  const note = (text) => window.__events.push(`${Math.round(performance.now())} ${text}`);
  const names = ['touchstart', 'touchend', 'touchcancel', 'mousemove', 'mousedown', 'mouseup', 'click', 'contextmenu', 'focusin', 'focusout'];
  for (const name of names) {
    window.addEventListener(name, (event) => {
      const spot = event.changedTouches ? event.changedTouches[0] : event;
      const at = spot.clientX === undefined ? '' : ` at ${Math.round(spot.clientX)},${Math.round(spot.clientY)}`;
      note(`${name}${at} on ${event.target.tagName} ${event.target.className || ''}`);
    }, { capture: true, passive: true });
  }
  window.visualViewport.addEventListener('resize', () => note(`visible height ${window.visualViewport.height}`));
  const open = window.open;
  window.open = (...args) => { note(`window.open ${args[0]}`); return open.apply(window, args); };
  return window.visualViewport.height;
}

// Runs in the page. The next finger only tells where it is; the app doesn't see it.
function catchNextTouch() {
  window.__caught = null;
  const names = ['touchstart', 'touchmove', 'touchend', 'touchcancel'];
  const see = (event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.type === 'touchstart') window.__caught = { x: event.touches[0].clientX, y: event.touches[0].clientY };
    if (event.type === 'touchend' || event.type === 'touchcancel') window.__stopCatching();
  };
  if (window.__stopCatching) window.__stopCatching();
  window.__stopCatching = () => names.forEach((name) => window.removeEventListener(name, see, true));
  names.forEach((name) => window.addEventListener(name, see, { capture: true, passive: false }));
}

async function startIphone() {
  const since = Date.now();
  const device = await findSimulator();
  const wasRunning = device.state === 'Booted';
  let safaridriver = null;
  let driver = null;
  let page = null; // window handle
  let fullHeight = 0; // of the page without a keyboard

  const stop = async () => {
    if (driver) await driver.quit().catch(() => {});
    if (safaridriver) safaridriver.stop();
    saveDriverLogs(since);
    if (!wasRunning) await simctl(['shutdown', device.udid]).catch(() => {});
  };

  try {
    // Before the simulator, which keeps the computer busy while it boots.
    safaridriver = await startSafaridriver();
    await simctl(['bootstatus', device.udid, '-b'], { timeout: 10 * 60000 });
    // On a new phone an introduction covers the keyboard the first time.
    await simctl(['spawn', device.udid, 'defaults', 'write', 'com.apple.keyboard.preferences', 'DidShowContinuousPathIntroduction', '-int', '1']);
    driver = await startSafari(safaridriver.url, device.udid);
    page = await driver.getWindowHandle();
  } catch (err) {
    await stop();
    throw err;
  }

  const evaluate = (fn, ...args) => driver.executeScript(fn, ...args);

  const finger = (from, hold, to) => {
    const move = ({ x, y }, duration) => ({ type: 'pointerMove', origin: 'viewport', x: Math.round(x), y: Math.round(y), duration });
    return driver.actions({ async: true }).insert(new Pointer('finger', Pointer.Type.TOUCH),
      move(from, 0), { type: 'pointerDown', button: 0 }, { type: 'pause', duration: hold },
      ...(to ? [move(to, 500)] : []), { type: 'pointerUp', button: 0 }).perform();
  };

  // safaridriver's positions are not always those of the page: Safari draws the
  // page behind the status bar, and moves it for the keyboard. So touch once and
  // ask the page where that was, again whenever what is visible has changed.
  let aimed = { view: null, x: 0, y: 0 };
  async function aim() {
    const visible = () => evaluate(() => {
      const { width, height, offsetTop } = window.visualViewport;
      return { width, height, offsetTop, scrolled: window.scrollY };
    });
    let view = await visible();
    if (JSON.stringify(view) === aimed.view) return;
    for (let tries = 0; tries < 15; tries++) {
      // Not always the same spot, something of Safari may cover it.
      const at = { x: Math.round(view.width / 2), y: Math.round(view.height * [0.5, 0.3, 0.7][tries % 3]) };
      await evaluate(catchNextTouch);
      await finger(at, 60);
      await wait(1000); // also keeps the next touch from being a double tap
      const seen = await evaluate(() => { window.__stopCatching(); return window.__caught; });
      if (seen) {
        aimed = { view: JSON.stringify(view), x: at.x - seen.x, y: at.y - seen.y };
        return;
      }
      view = await visible();
    }
    throw new Error('No touch reaches the page');
  }

  return {
    evaluate,
    stop,
    async open(url) {
      await driver.get(url);
      fullHeight = await evaluate(watchPage);
      await aim();
    },
    takeEvents: () => evaluate(() => window.__events.splice(0)),
    takeErrors: () => evaluate(() => window.__errors.splice(0)),
    // A finger on the screen, at a position in the page. It can stay for
    // `hold` milliseconds and then move to `to`.
    async touch(from, { hold = 60, to } = {}) {
      await aim();
      const onScreen = ({ x, y }) => ({ x: x + aimed.x, y: y + aimed.y });
      await finger(onScreen(from), hold, to && onScreen(to));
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
    // Of the whole screen. To a file: simctl printed nothing with `-`.
    async screenshot() {
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sshift-iphone-'));
      try {
        const file = path.join(folder, 'screen.png');
        await simctl(['io', device.udid, 'screenshot', file]);
        return fs.readFileSync(file);
      } finally {
        fs.rmSync(folder, { recursive: true, force: true });
      }
    }
  };
}

module.exports = { startIphone };
