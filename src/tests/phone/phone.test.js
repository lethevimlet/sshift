/**
 * Links and selecting on a phone (issue #1), with a real touch screen
 * keyboard and a real phone browser: Chrome on Android (emulator), or Safari on
 * iOS (simulator) with PHONE=iphone.
 *
 * `npm run test:all android` or `npm run test:all iphone`. The end-to-end
 * tests check the same in desktop Chrome with a simulated keyboard.
 */
const fs = require('fs');
const path = require('path');
const { startIsolatedApp } = require('../helpers/isolated-app');

const PHONE = process.env.PHONE || 'android';
const startPhone = PHONE === 'iphone'
  ? require('../helpers/iphone').startIphone
  : require('../helpers/android-phone').startAndroidPhone;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe(`on a phone (${PHONE})`, () => {
  let app;
  let phone;
  let site; // address of the app on the phone
  let user;
  let count = 0;

  beforeAll(async () => {
    // Safari can't be told to accept the certificate of the test server.
    app = await startIsolatedApp({ withBrowser: false, config: { enableHttps: PHONE !== 'iphone' } });
    phone = await startPhone();
    try {
      site = await phone.open(app.url) || app.url;
    } catch (err) {
      await keepScreenshot('the page does not open').catch(() => {});
      throw err;
    }
    // Also here, as the first one can take over a minute on a busy computer.
    await keepScreenshot('the page');
  }, 40 * 60000); // a new simulator on a small computer is slow

  afterAll(async () => {
    if (phone) await phone.stop();
    if (app) await app.stop();
  }, 120000);

  // Every test has its own SSH tab, with the keyboard closed.
  beforeEach(async () => {
    user = `user${++count}`;
    // Here, as the iPhone opens the page again after a link.
    await until(() => phone.evaluate(() => !!(window.app && window.app._initReady && window.app.socket.connected)));
    await phone.evaluate((port, name) => {
      window.app.createSSHTab(name, { host: '127.0.0.1', port, username: name, password: 'x', name });
    }, app.ssh.port, user);
    await until(() => phone.evaluate((name) => {
      const session = window.app.sessions.get(window.app.activeSessionId);
      return !!session && session.name === name && session.connected && session.isController && !session.syncing &&
        session.terminal.buffer.active.getLine(0).translateToString(true).startsWith(`${name}$`);
    }, user));
    await wait(1000);
    // Not earlier, as the iPhone can open it for the new terminal.
    if (await phone.keyboardOpen()) await closeKeyboard();
  }, 180000);

  afterEach(async () => {
    if (!phone) return; // it did not start
    await keepScreenshot(expect.getState().currentTestName);
    expect(await phone.takeErrors()).toEqual([]);
  }, 180000);

  // With what the page noticed of the touches, where the phone can tell.
  async function keepScreenshot(title) {
    const folder = process.env.E2E_ARTIFACTS;
    if (!folder) return;
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, title.replace(/[^\w-]+/g, '-'));
    fs.writeFileSync(`${file}.png`, await phone.screenshot());
    if (phone.takeEvents) fs.writeFileSync(`${file}.events.txt`, (await phone.takeEvents()).join('\n'));
  }

  async function until(check, what = 'the page') {
    const deadline = Date.now() + 40000;
    while (!await check()) {
      if (Date.now() > deadline) throw new Error(`Waited too long for ${what}`);
      await wait(250);
    }
  }

  async function closeKeyboard() {
    await phone.hideKeyboard();
    await until(async () => !await phone.keyboardOpen(), 'the keyboard to close');
    await wait(1500);
  }

  async function print(text) {
    app.ssh.print(user, text);
    await wait(1500);
  }

  // Where a text of the visible terminal is in the page.
  const locate = (text) => phone.evaluate((wanted) => {
    const { terminal } = window.app.sessions.get(window.app.activeSessionId);
    const box = terminal.element.querySelector('.xterm-screen').getBoundingClientRect();
    const buffer = terminal.buffer.active;
    for (let row = 0; row < terminal.rows; row++) {
      const line = buffer.getLine(buffer.viewportY + row);
      const col = line ? line.translateToString(true).indexOf(wanted) : -1;
      if (col === -1) continue;
      return {
        x: box.left + (col + wanted.length / 2) * box.width / terminal.cols,
        y: box.top + (row + 0.5) * box.height / terminal.rows
      };
    }
    return null;
  }, text);

  // Middle of an element of the current tab's selection.
  const middleOf = (part) => phone.evaluate((name) => {
    const handler = window.app.sessions.get(window.app.activeSessionId).mobileHandler;
    const element = name === 'copy' ? handler.contextMenu.querySelector('[data-action="copy"]') : handler[name];
    const box = element.getBoundingClientRect();
    return box.width ? { x: box.left + box.width / 2, y: box.top + box.height / 2 } : null;
  }, part);

  const selectedText = async () => (await phone.evaluate(() =>
    window.app.sessions.get(window.app.activeSessionId).mobileHandler.selection.text)).trim();

  const tap = async (spot) => { await phone.touch(spot); await wait(1500); };
  const longPress = async (spot) => { await phone.touch(spot, { hold: 1200 }); await wait(1500); };

  // Addresses of the tabs that a tap opened.
  async function openedTabs() {
    let tabs = [];
    await until(async () => (tabs = await phone.openedTabs()).length, 'a new tab').catch(() => {});
    return tabs;
  }

  // A screen full of text, with the keyboard open as if somebody was typing.
  async function openKeyboardOverText() {
    await print(`\r\n${Array.from({ length: 80 }, (_, i) => `line${i} word${i} end${i}`).join('\r\n')}\r\n`);
    await tap(await locate('word75'));
    await until(() => phone.keyboardOpen(), 'the keyboard');
    await wait(1500);
  }

  test('a tap on an address opens it in a new tab', async () => {
    await print(`\r\n${site}/css/style.css?address\r\n`);

    await tap(await locate(`${site}/css/style.css?address`));

    expect(await openedTabs()).toEqual([`${site}/css/style.css?address`]);
  }, 180000);

  test('a tap on a named link opens it without a warning', async () => {
    await print(`\r\n\x1b]8;;${site}/css/style.css?named\x1b\\the manual\x1b]8;;\x1b\\\r\n`);

    await tap(await locate('the manual'));

    expect(await openedTabs()).toEqual([`${site}/css/style.css?named`]);
  }, 180000);

  test('a long press selects a word, with the keyboard still open and the text in place', async () => {
    await openKeyboardOverText();
    const word = await locate('word75');

    await longPress(word);

    const after = await locate('word75');
    expect({ selected: await selectedText(), keyboardOpen: await phone.keyboardOpen(), moved: Math.round(after.y - word.y) })
      .toEqual({ selected: 'word75', keyboardOpen: true, moved: 0 });
  }, 180000);

  test('a handle can be dragged to select more, and the text copied, without moving the text', async () => {
    await openKeyboardOverText();
    const word = await locate('word75');
    await longPress(word);
    const handle = await middleOf('endHandle');
    // From the last letter of word75 to the last one of end75.
    const distance = (await locate('end75')).x - (await locate('word75 ')).x;

    await phone.touch(handle, { hold: 200, to: { x: handle.x + distance, y: handle.y } });
    await wait(1500);
    const selected = await selectedText();
    await phone.evaluate(() => {
      window.app.copyToClipboard = async (text) => { window.__copied = text; return true; };
    });
    await tap(await middleOf('copy'));

    const after = await locate('word75');
    expect({
      selected, copied: (await phone.evaluate(() => window.__copied)).trim(),
      keyboardOpen: await phone.keyboardOpen(), moved: Math.round(after.y - word.y)
    }).toEqual({ selected: 'word75 end75', copied: 'word75 end75', keyboardOpen: true, moved: 0 });
  }, 180000);

  test('selecting does not open a keyboard that was closed', async () => {
    await print('\r\nsome words here\r\n');
    await tap(await locate('words'));
    await until(() => phone.keyboardOpen(), 'the keyboard');
    await closeKeyboard();

    await longPress(await locate('words'));

    expect({ selected: await selectedText(), keyboardOpen: await phone.keyboardOpen() })
      .toEqual({ selected: 'words', keyboardOpen: false });
  }, 180000);
});
