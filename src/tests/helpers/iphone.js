/**
 * Safari on iOS, in a simulator on macOS, used like a person does: real touches
 * for iOS, and its own keyboard. Same functions as `android-phone.js`.
 *
 * Not with Apple's safaridriver: Safari opens no keyboard in a window that it
 * controls. So WebDriverAgent (Apple's XCUITest behind HTTP, from the Appium
 * project) touches the screen, and `page-link.js` talks to the page.
 *
 * Needs Xcode. Downloads WebDriverAgent (6 MB) to a temporary folder, or uses
 * the WebDriverAgentRunner-Runner.app in WDA_APP.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { promisify } = require('util');
const execFile = promisify(require('child_process').execFile);
const { freePort } = require('./isolated-app');
const { linkPage } = require('./page-link');

const WDA = 'https://github.com/appium/WebDriverAgent/releases/download/v16.15.3/WebDriverAgentRunner-Build-Sim-';
const WDA_SHA256 = {
  arm64: '02f22b68338bd9c63b30626bb0c639f9e7d6fb260d3b9e30e72c3eb2dd710e1e',
  x86_64: '3afe526c18fdd3100228af60d8149edfcbb41feb1fd8f8a7e81738aabe54a50c'
};
const WDA_ID = 'com.facebook.WebDriverAgentRunner.xctrunner';
const SAFARI = 'com.apple.mobilesafari';

const KEYBOARD_WAIT = Number(process.env.PHONE_KEYBOARD_WAIT) || 30000; // shorter in the test of this file

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const say = (text) => process.stderr.write(`[iphone] ${text}\n`); // Jest hides console.warn with --silent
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

// Puts WebDriverAgent in this folder, and returns where.
async function getWebDriverAgent(folder) {
  if (process.env.WDA_APP) return process.env.WDA_APP;
  const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64';
  const zip = path.join(folder, 'wda.zip');
  await execFile('curl', ['-fsSL', '--retry', '5', '-o', zip, `${WDA}${arch}.zip`]);
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(zip)).digest('hex');
  if (sha256 !== WDA_SHA256[arch]) throw new Error(`The download of WebDriverAgent is not the expected one: ${sha256}`);
  await execFile('unzip', ['-q', zip, '-d', folder]);
  return path.join(folder, 'WebDriverAgentRunner-Runner.app');
}

// A new simulator keeps a small computer busy for minutes after it says that it
// has booted. Until then a tap can take so long that it counts as a long press.
async function waitUntilCalm(deadline) {
  const most = 20 * os.cpus().length;
  const start = Date.now();
  while (os.loadavg()[0] > most && Date.now() < deadline) await wait(5000);
  say(`Load ${Math.round(os.loadavg()[0])} after ${Math.round((Date.now() - start) / 1000)} s of waiting`);
}

// What the phone shows and what its apps logged when something did not start.
async function saveProblem(udid, name) {
  const folder = process.env.E2E_ARTIFACTS && path.resolve(process.env.E2E_ARTIFACTS);
  if (!folder) return;
  fs.mkdirSync(folder, { recursive: true });
  const limit = { timeout: 60000 };
  await simctl(['io', udid, 'screenshot', path.join(folder, `${name}.png`)], limit).catch(() => {});
  const log = await simctl(['spawn', udid, 'log', 'show', '--last', '3m', '--style', 'compact',
    '--predicate', 'process == "MobileSafari" OR process BEGINSWITH "WebDriverAgent" OR process == "testmanagerd"'], limit).catch(String);
  fs.writeFileSync(path.join(folder, `${name}.log`), log);
}

// Starts WebDriverAgent on the phone. Returns a function that touches the screen.
async function startTouching(udid, app) {
  const port = await freePort();
  const videoPort = await freePort(); // not used, but it always opens one
  await simctl(['install', udid, app], { timeout: 5 * 60000 });
  const launch = () => simctl(['launch', '--terminate-running-process', udid, WDA_ID], {
    timeout: 2 * 60000,
    env: { ...process.env, SIMCTL_CHILD_USE_PORT: String(port), SIMCTL_CHILD_MJPEG_SERVER_PORT: String(videoPort) }
  });
  const ask = async (method, route, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${route}`, {
      method, headers: { 'content-type': 'application/json' },
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(2 * 60000)
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`WebDriverAgent answers ${res.status} to ${route}: ${text}`);
    return JSON.parse(text);
  };

  for (let tries = 1, problem = null; ; tries++) {
    if (tries > 3) throw new Error(`WebDriverAgent does not start: ${problem}`);
    try {
      await launch();
      for (const deadline = Date.now() + 2 * 60000; ;) {
        try { await ask('GET', '/status'); break; } catch (err) {
          if (Date.now() > deadline) throw err;
          await wait(500);
        }
      }
      break;
    } catch (err) {
      problem = err.cause || err;
      say(`WebDriverAgent did not start (${tries}): ${problem}`);
      await saveProblem(udid, `webdriveragent-${tries}`);
    }
  }

  // It would wait until the app does nothing, which a terminal never does.
  const { sessionId } = await ask('POST', '/session', {
    capabilities: { alwaysMatch: { waitForIdleTimeout: 0, shouldWaitForQuiescence: false, forceSimulatorSoftwareKeyboardPresence: true } }
  });
  await ask('POST', `/session/${sessionId}/appium/settings`, {
    settings: { defaultActiveApplication: SAFARI, animationCoolOffTimeout: 0 }
  });

  return (from, hold, to) => {
    const move = ({ x, y }, duration) => ({ type: 'pointerMove', origin: 'viewport', x: Math.round(x), y: Math.round(y), duration });
    return ask('POST', `/session/${sessionId}/actions`, {
      actions: [{
        type: 'pointer', id: 'finger', parameters: { pointerType: 'touch' },
        actions: [move(from, 0), { type: 'pointerDown', button: 0 }, { type: 'pause', duration: hold || 50 },
          ...(to ? [move(to, 500)] : []), { type: 'pointerUp', button: 0 }]
      }]
    });
  };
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
  const start = Date.now();
  const device = await findSimulator();
  const { udid } = device;
  const wasRunning = device.state === 'Booted';
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sshift-iphone-'));
  let finger = null;
  let link = null;
  let fullHeight = 0; // of the page without a keyboard
  let aimed = { view: null, x: 0, y: 0 }; // where the page is on the screen

  const stop = async () => {
    if (link) await link.stop();
    if (wasRunning) {
      await simctl(['terminate', udid, SAFARI]).catch(() => {});
      await simctl(['uninstall', udid, WDA_ID]).catch(() => {});
    } else {
      await simctl(['shutdown', udid]).catch(() => {});
    }
    fs.rmSync(folder, { recursive: true, force: true });
  };

  try {
    const app = await getWebDriverAgent(folder);
    await simctl(['bootstatus', udid, '-b'], { timeout: 10 * 60000 });
    // On a new phone an introduction covers the keyboard the first time.
    const setKeyboard = (...setting) => simctl(['spawn', udid, 'defaults', 'write', 'com.apple.keyboard.preferences', ...setting]);
    await setKeyboard('DidShowContinuousPathIntroduction', '-int', '1');
    // Not hidden because of a hardware keyboard.
    await setKeyboard('AutomaticMinimizationEnabled', '-bool', 'false');
    await waitUntilCalm(start + 15 * 60000); // then try anyway
    finger = await startTouching(udid, app);
  } catch (err) {
    await stop();
    throw err;
  }

  const evaluate = (...args) => link.evaluate(...args);

  // The same as "Done" above the keyboard.
  async function hideKeyboard() {
    await evaluate(() => { document.activeElement.blur(); });
    await wait(1000);
  }

  // Opens the page in a new tab of a Safari that was just started.
  async function openPage() {
    for (let tries = 1; ; tries++) {
      await simctl(['terminate', udid, SAFARI], { timeout: 60000 }).catch(() => {}); // it was not running
      link.forget();
      // It can also say that it failed when the page opens after all.
      const failure = await simctl(['openurl', udid, link.url], { timeout: 2 * 60000 }).then(() => null, (err) => err.message);
      const problem = failure || 'nothing was loaded';
      for (const deadline = Date.now() + (failure ? 10000 : 60000); !link.isOpen() && Date.now() < deadline;) await wait(250);
      if (link.isOpen()) break;
      say(`Safari did not open the page (${tries}): ${problem}`);
      await saveProblem(udid, `safari-${tries}`);
      if (tries === 3) throw new Error(`Safari does not open the page: ${problem}`);
    }
    for (const deadline = Date.now() + 60000; await evaluate(() => document.readyState) !== 'complete';) {
      if (Date.now() > deadline) throw new Error('The page does not finish loading');
      await wait(250);
    }
    await hideKeyboard(); // also waits until Safari's own bars stay where they are
    aimed = { view: null, x: 0, y: 0 };
  }

  // The page starts below the status bar, and Safari moves it for the keyboard.
  // So touch once and ask the page where that was, again whenever what is
  // visible has changed.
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
      await finger(at, 0);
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

  // At a position in the page.
  async function touch(from, { hold = 0, to } = {}) {
    await aim();
    const onScreen = ({ x, y }) => ({ x: x + aimed.x, y: y + aimed.y });
    link.takeOpened(); // only what this touch opens counts
    await finger(onScreen(from), hold, to && onScreen(to));
  }

  const keyboardOpen = async () => fullHeight - await evaluate(() => window.visualViewport.height) > 150;

  // In a plain text field that covers the page, before the tests blame the app.
  async function checkKeyboard() {
    await evaluate(() => {
      const field = document.createElement('textarea');
      field.id = 'keyboard-check';
      field.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;z-index:2147483647;font-size:16px';
      document.body.append(field);
    });
    await touch(await evaluate(() => ({ x: window.innerWidth / 2, y: window.innerHeight / 3 })));
    const becomes = async (open) => {
      for (const deadline = Date.now() + KEYBOARD_WAIT; Date.now() < deadline; await wait(250)) {
        if (await keyboardOpen() === open) return true;
      }
      return false;
    };
    if (!await becomes(true)) {
      await saveProblem(udid, 'no-keyboard');
      throw new Error('The simulator shows no keyboard, not even for a plain text field');
    }
    await evaluate(() => { document.getElementById('keyboard-check').remove(); });
    if (!await becomes(false)) throw new Error('The keyboard of the simulator does not close');
    await wait(1000);
  }

  return {
    evaluate,
    stop,
    touch,
    keyboardOpen,
    // Returns the address at which the phone has the app.
    async open(url) {
      link = await linkPage(url);
      await openPage();
      // Only now: a page that is opened again can open the keyboard itself, when
      // the app gives a terminal the focus.
      fullHeight = await evaluate(() => window.visualViewport.height);
      await checkKeyboard();
      return link.url;
    },
    takeEvents: () => link.takeNotes(),
    takeErrors: () => link.takeErrors(),
    hideKeyboard,
    // Addresses of the tabs that the last touch opened. They are in front then,
    // so this opens the page again.
    async openedTabs() {
      let urls = link.takeOpened();
      if (!urls.length) return urls;
      await wait(1000); // in case it opens more than one
      urls = [...new Set([...urls, ...link.takeOpened()])];
      await openPage();
      return urls;
    },
    // Of the whole screen. To a file: simctl printed nothing with `-`.
    async screenshot() {
      const file = path.join(folder, 'screen.png');
      await simctl(['io', udid, 'screenshot', file]);
      return fs.readFileSync(file);
    }
  };
}

module.exports = { startIphone };
