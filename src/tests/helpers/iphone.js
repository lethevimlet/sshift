/**
 * Safari on iOS, in a simulator on macOS, driven by Apple's safaridriver:
 * touches are real ones for iOS and its own keyboard opens.
 * Same functions as `android-phone.js`.
 *
 * Needs `sudo safaridriver --enable` once, and in the Simulator app I/O >
 * Keyboard > Connect Hardware Keyboard off (otherwise iOS shows no keyboard).
 * That is a setting of each simulated phone. `showKeyboard` checks that it
 * works, and otherwise uses that menu.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { promisify } = require('util');
const { spawn, ...childProcess } = require('child_process');
const { Builder, Capabilities } = require('selenium-webdriver');
const { Pointer } = require('selenium-webdriver/lib/input');
const { freePort } = require('./isolated-app');

const KEYBOARD_WAIT = Number(process.env.PHONE_KEYBOARD_WAIT) || 20000; // shorter in the test of this file

const execFile = promisify(childProcess.execFile);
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

// A new simulator keeps a small computer busy for minutes after it says that it
// has booted. Until then Safari starts too slowly, and a tap can take so long
// that it counts as a long press.
async function waitUntilCalm(deadline) {
  const most = 20 * os.cpus().length;
  const start = Date.now();
  while (os.loadavg()[0] > most && Date.now() < deadline) await wait(5000);
  say(`Load ${Math.round(os.loadavg()[0])} after ${Math.round((Date.now() - start) / 1000)} s of waiting`);
}

// One try. safaridriver itself gives up after 30 seconds, but sometimes never answers.
async function openSession(safaridriver, udid) {
  const capabilities = new Capabilities({
    browserName: 'safari', platformName: 'iOS', 'safari:useSimulator': true, 'safari:deviceUDID': udid
  });
  const timer = setTimeout(safaridriver.stop, 2 * 60000); // ends the request too
  try {
    return await new Builder().usingServer(safaridriver.url).withCapabilities(capabilities).build();
  } finally {
    clearTimeout(timer);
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

// What the phone shows and what Safari logged when it did not start.
async function saveStartProblem(udid, name) {
  const folder = process.env.E2E_ARTIFACTS && path.resolve(process.env.E2E_ARTIFACTS);
  if (!folder) return;
  fs.mkdirSync(folder, { recursive: true });
  const limit = { timeout: 60000 };
  await simctl(['io', udid, 'screenshot', path.join(folder, `${name}.png`)], limit).catch(() => {});
  const log = await simctl(['spawn', udid, 'log', 'show', '--last', '2m', '--style', 'compact',
    '--predicate', 'process == "MobileSafari" OR process == "webinspectord"'], limit).catch(String);
  fs.writeFileSync(path.join(folder, `${name}.log`), log);
}

// Uses the menu I/O > Keyboard of the Simulator app. Needs the permission to
// control the computer (Accessibility), which GitHub's computers give.
async function clickKeyboardMenu(name, clicks) {
  const { stdout } = await execFile('osascript', ['-e', `
    tell application "System Events" to tell process "Simulator"
      set frontmost to true
      set entry to menu item "${name}" of menu 1 of menu item "Keyboard" of menu 1 of menu bar item "I/O" of menu bar 1
      set wasOn to (value of attribute "AXMenuItemMarkChar" of entry) is not missing value
      ${clicks}
      return "${name} was " & wasOn
    end tell`], { timeout: 60000 });
  return stdout.trim();
}

// What to try, in this order, when iOS shows no keyboard. Switching the
// hardware keyboard on and off again also helps when only the menu says "off".
const KEYBOARD_FIXES = [
  () => clickKeyboardMenu('Connect Hardware Keyboard', `
      if not wasOn then
        click entry
        delay 2
      end if
      click entry`),
  () => clickKeyboardMenu('Toggle Software Keyboard', 'click entry')
];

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
    if (event.type === 'touchend' || event.type === 'touchcancel') {
      if (window.__caught) window.__caught.lifted = true;
      window.__stopCatching();
    }
  };
  if (window.__stopCatching) window.__stopCatching();
  window.__stopCatching = () => names.forEach((name) => window.removeEventListener(name, see, true));
  names.forEach((name) => window.addEventListener(name, see, { capture: true, passive: false }));
}

async function startIphone() {
  const since = Date.now();
  const device = await findSimulator();
  const wasRunning = device.state === 'Booted';
  const simulatorWasOpen = await execFile('pgrep', ['-x', 'Simulator']).then(() => true, () => false);
  const calmBy = since + 15 * 60000; // then try anyway
  let safaridriver = null;
  let driver = null;
  let page = null; // window handle
  let otherTabs = []; // that were there before the page
  let fullHeight = 0; // of the page without a keyboard

  const stop = async () => {
    if (driver) await driver.quit().catch(() => {});
    if (safaridriver) safaridriver.stop();
    saveDriverLogs(since);
    if (!wasRunning) await simctl(['shutdown', device.udid]).catch(() => {});
    if (!simulatorWasOpen) await execFile('pkill', ['-x', 'Simulator']).catch(() => {});
  };

  // safaridriver would open both itself, but waits only 30 seconds for them.
  // An error isn't the end: the session then starts what is missing.
  const launchSafari = async () => {
    await execFile('open', ['-g', '-a', 'Simulator', '--args', '-CurrentDeviceUDID', device.udid]).catch((err) => say(err.message));
    await simctl(['launch', device.udid, 'com.apple.mobilesafari'], { timeout: 2 * 60000 }).catch((err) => say(err.message));
  };

  // A failed try can leave safaridriver or Safari in a bad state, so each one starts both again.
  async function startSafari() {
    for (let tries = 1; ; tries++) {
      try {
        if (!safaridriver) safaridriver = await startSafaridriver();
        return await openSession(safaridriver, device.udid);
      } catch (err) {
        say(`Safari did not start (${tries}): ${err.message}`);
        await saveStartProblem(device.udid, `safari-start-${tries}`);
        if (tries === 6) throw err;
        if (safaridriver) safaridriver.stop();
        safaridriver = null;
        await simctl(['terminate', device.udid, 'com.apple.mobilesafari'], { timeout: 60000 }).catch(() => {});
        await launchSafari();
        await waitUntilCalm(calmBy);
      }
    }
  }

  try {
    // Before the simulator, which keeps the computer busy while it boots.
    safaridriver = await startSafaridriver();
    await simctl(['bootstatus', device.udid, '-b'], { timeout: 10 * 60000 });
    // On a new phone an introduction covers the keyboard the first time.
    const setKeyboard = (...setting) => simctl(['spawn', device.udid, 'defaults', 'write', 'com.apple.keyboard.preferences', ...setting]);
    await setKeyboard('DidShowContinuousPathIntroduction', '-int', '1');
    // Not hidden because of a hardware keyboard.
    await setKeyboard('AutomaticMinimizationEnabled', '-bool', 'false');
    await launchSafari();
    await waitUntilCalm(calmBy);
    driver = await startSafari();
    page = await driver.getWindowHandle();
    otherTabs = (await driver.getAllWindowHandles()).filter((tab) => tab !== page);
  } catch (err) {
    await stop();
    throw err;
  }

  const evaluate = (fn, ...args) => driver.executeScript(fn, ...args);

  // Up to iOS 26.5 a finger only leaves the screen with the first command after
  // the one that lifts it (https://bugs.webkit.org/show_bug.cgi?id=319610), so
  // every tap became a long press. A move to where it already is does nothing else.
  const finger = async (from, hold, to) => {
    const move = ({ x, y }, duration) => ({ type: 'pointerMove', origin: 'viewport', x: Math.round(x), y: Math.round(y), duration });
    const perform = (...actions) => driver.actions({ async: true }).insert(new Pointer('finger', Pointer.Type.TOUCH), ...actions).perform();
    await perform(move(from, 0), { type: 'pointerDown', button: 0 }, { type: 'pause', duration: hold },
      ...(to ? [move(to, 500)] : []), { type: 'pointerUp', button: 0 });
    await perform(move(to || from, 0));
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
      await finger(at, 0);
      await wait(1000); // also keeps the next touch from being a double tap
      const seen = await evaluate(() => { window.__stopCatching(); return window.__caught; });
      if (seen) {
        if (!seen.lifted) throw new Error('The finger stays on the screen');
        aimed = { view: JSON.stringify(view), x: at.x - seen.x, y: at.y - seen.y };
        return;
      }
      view = await visible();
    }
    throw new Error('No touch reaches the page');
  }

  const keyboardOpen = async () => fullHeight - await evaluate(() => window.visualViewport.height) > 150;
  async function keyboardBecomes(open) {
    for (const deadline = Date.now() + KEYBOARD_WAIT; Date.now() < deadline; await wait(500)) {
      if (await keyboardOpen() === open) return true;
    }
    return false;
  }

  // Simulator sometimes connects a hardware keyboard although its settings say
  // no, and no app can open the one on the screen then. So try it in a plain
  // text field that covers the page, before the tests blame the app.
  async function showKeyboard() {
    await evaluate(() => {
      const field = document.createElement('textarea');
      field.id = 'keyboard-check';
      field.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;z-index:2147483647;font-size:16px';
      document.body.append(field);
    });
    const opens = async () => {
      await aim();
      const { x, y } = await evaluate(() => ({ x: window.innerWidth / 2, y: window.innerHeight / 3 }));
      await finger({ x: x + aimed.x, y: y + aimed.y }, 0);
      const open = await keyboardBecomes(true);
      await evaluate(() => { document.activeElement.blur(); });
      if (open && !await keyboardBecomes(false)) throw new Error('The keyboard of the simulator does not close');
      await wait(1000);
      return open;
    };
    let works = await opens();
    for (const fix of KEYBOARD_FIXES) {
      if (works) break;
      say(`No keyboard on the screen. ${await fix().catch((err) => `The menu failed: ${err.message}`)}`);
      works = await opens();
    }
    if (!works) {
      await saveStartProblem(device.udid, 'no-keyboard');
      throw new Error('The simulator shows no keyboard, not even for a plain text field');
    }
    say('The keyboard opens');
    await evaluate(() => { document.getElementById('keyboard-check').remove(); });
  }

  return {
    evaluate,
    stop,
    async open(url) {
      await driver.get(url);
      fullHeight = await evaluate(watchPage);
      await aim();
      await showKeyboard();
    },
    takeEvents: () => evaluate(() => window.__events.splice(0)),
    takeErrors: () => evaluate(() => window.__errors.splice(0)),
    // A finger on the screen, at a position in the page. It can stay for
    // `hold` milliseconds and then move to `to`.
    async touch(from, { hold = 0, to } = {}) {
      await aim();
      const onScreen = ({ x, y }) => ({ x: x + aimed.x, y: y + aimed.y });
      await finger(onScreen(from), hold, to && onScreen(to));
    },
    keyboardOpen,
    // The same as "Done" above the keyboard, which safaridriver can't touch.
    async hideKeyboard() {
      await evaluate(() => { document.activeElement.blur(); });
      await wait(1000);
    },
    // Addresses of the tabs the page opened. Closes them again.
    async openedTabs() {
      const urls = [];
      for (const tab of await driver.getAllWindowHandles()) {
        if (tab === page || otherTabs.includes(tab)) continue;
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
