/**
 * Stands in for the Mac and the phone of `iphone.js`, to check that file where
 * there is no Mac. Chrome is the phone: `xcrun` opens pages in it, and
 * WebDriverAgent touches them. The page starts 60 pixels below the top of the
 * screen, and a keyboard of 300 pixels opens for a field that gets the focus.
 */
const fs = require('fs');
const http = require('http');
const puppeteer = require('puppeteer');

const BAR = 60;
const SCREEN = { width: 402, height: 714, isMobile: true, hasTouch: true, deviceScaleFactor: 1 };

// `keyboard: false` for a phone that shows none. `failures` is how often
// WebDriverAgent and Safari don't start before they do.
async function startFakeIphone({ keyboard = true, failures = 0 } = {}) {
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] });
  const calls = [];
  const failed = {};
  let agent = null;
  let front = null; // the page on the screen
  let touchedBefore = false;
  const fail = (what) => {
    failed[what] = (failed[what] || 0) + 1;
    if (failed[what] <= failures) throw new Error(`${what} does not start`);
  };

  async function prepare(page) {
    front = page;
    await page.setViewport(SCREEN);
    if (!keyboard) return;
    await page.exposeFunction('__keyboard', (open) => page.setViewport({ ...SCREEN, height: SCREEN.height - (open ? 300 : 0) }));
    await page.evaluateOnNewDocument((mayOpenItself) => {
      const isField = (element) => element && element.matches('input, textarea');
      let open = false;
      let touched = -Infinity;
      window.addEventListener('touchend', () => { touched = performance.now(); }, true);
      const show = (wanted) => setTimeout(() => {
        // As on iOS: on the first page only a touch opens it. A page that is
        // loaded after that also opens it by setting the focus itself.
        open = !!isField(document.activeElement) && (open || wanted);
        window.__keyboard(open);
      }, 50);
      document.addEventListener('focusin', () => show(mayOpenItself || performance.now() - touched < 100));
      document.addEventListener('focusout', () => show(false));
      new MutationObserver(() => show(false)).observe(document, { childList: true, subtree: true });
    }, touchedBefore);
  }

  async function touch([{ actions }]) {
    touchedBefore = true;
    const finger = await front.createCDPSession();
    const send = (type, spot) => finger.send('Input.dispatchTouchEvent', {
      type, touchPoints: spot ? [{ x: spot.x, y: spot.y - BAR }] : []
    });
    let at = null;
    let down = false;
    for (const { type, x, y, duration } of actions) {
      if (type === 'pointerMove') at = { x, y };
      if (type === 'pointerDown') { down = true; await send('touchStart', at); }
      if (type === 'pointerMove' && down) await send('touchMove', at);
      if (type === 'pause') await new Promise((resolve) => setTimeout(resolve, duration));
      if (type === 'pointerUp') await send('touchEnd');
    }
  }

  const startAgent = (port) => new Promise((resolve) => {
    agent = http.createServer(async (req, res) => {
      let body = '';
      for await (const data of req) body += data;
      if (req.url.endsWith('/actions')) await touch(JSON.parse(body).actions);
      res.end(JSON.stringify({ value: null, sessionId: 'S' }));
    }).listen(port, '127.0.0.1', resolve);
  });

  const commands = {
    list: () => JSON.stringify({ devices: {
      'com.apple.CoreSimulator.SimRuntime.iOS-18-5': [{ name: 'iPhone 16', udid: 'OLD', state: 'Shutdown' }],
      'com.apple.CoreSimulator.SimRuntime.iOS-26-5': [{ name: 'iPad', udid: 'IPAD', state: 'Shutdown' }, { name: 'iPhone 17', udid: 'PHONE', state: 'Shutdown' }]
    } }),
    async launch(args, { env }) { fail('WebDriverAgent'); await startAgent(Number(env.SIMCTL_CHILD_USE_PORT)); },
    // Safari
    async terminate() { for (const page of (await browser.pages()).slice(1)) await page.close(); },
    async openurl([, url]) {
      fail('Safari');
      const page = await browser.newPage();
      await prepare(page);
      await page.goto(url);
    },
    async io([, , file]) { fs.writeFileSync(file, await front.screenshot()); }
  };

  return {
    calls,
    // Instead of child_process.execFile.
    execFile(file, args, options, done) {
      const [, command, ...rest] = args; // after "simctl"
      calls.push([command, ...rest].join(' '));
      Promise.resolve().then(() => commands[command] && commands[command](rest, options))
        .then((stdout) => done(null, { stdout: stdout || '' }), done);
    },
    async stop() {
      if (agent) { agent.close(); agent.closeAllConnections(); }
      await browser.close();
    }
  };
}

module.exports = { startFakeIphone };
