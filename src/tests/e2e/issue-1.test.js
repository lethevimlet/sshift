/**
 * Regression tests for issue #1: layouts after a reload, white and garbled
 * terminals, links, selecting on a phone, cloning a bookmark, flashing tabs.
 *
 * Every test runs against its own copy of the real app in a real browser,
 * with an SSH server that prints exactly what the test tells it to.
 */
const { KnownDevices } = require('puppeteer');
const { startIsolatedApp, BROWSER } = require('../helpers/isolated-app');
const { failOnPageErrors } = require('../helpers/page-errors');

// Headless Firefox has no WebGL without a graphics driver (it then uses the
// DOM renderer), and Puppeteer can't emulate a phone in it.
const testInChrome = BROWSER === 'chrome' ? test : test.skip;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe('issue #1', () => {
  let app;
  let page;
  const pageErrors = failOnPageErrors();

  beforeEach(async () => {
    app = await startIsolatedApp({
      config: {
        bookmarks: [{ id: 'b1', name: 'Box', type: 'ssh', host: 'box.test', port: 22, username: 'someone' }],
        plugins: [{ name: 'claude-attention', enabled: true }]
      }
    });
  }, 60000);

  afterEach(async () => {
    if (app) await app.stop();
    app = null;
  }, 30000);

  async function openPage({ device, before } = {}) {
    page = pageErrors.watch(await app.browser.newPage());
    if (device) await page.emulate(device);
    else await page.setViewport({ width: 1280, height: 800 });
    if (before) await before(page);
    await page.goto(app.url);
    await page.waitForFunction(() => window.app && window.app._initReady && window.app.socket.connected);
  }

  // Opens an SSH tab named after its user and waits until it can be used.
  async function openTab(user) {
    await page.evaluate((port, name) => window.app.createSSHTab(name, {
      host: '127.0.0.1', port, username: name, password: 'x', name
    }), app.ssh.port, user);
    await page.waitForFunction((name) => {
      const session = [...window.app.sessions.values()].find((s) => s.name === name);
      return session && session.connected && session.isController && !session.syncing &&
        session.terminal.buffer.active.getLine(0).translateToString(true).startsWith(`${name}$`);
    }, {}, user);
    await wait(500);
  }

  const showTab = (user) => page.evaluate((name) => {
    const [id] = [...window.app.sessions].find(([, s]) => s.name === name);
    document.querySelector(`.tab[data-session-id="${id}"]`).click();
  }, user);

  const isFlashing = (user) => page.evaluate((name) => {
    const [id] = [...window.app.sessions].find(([, s]) => s.name === name);
    return document.querySelector(`.tab[data-session-id="${id}"]`).classList.contains('flashing');
  }, user);

  // Where a text of the visible terminal is on the screen.
  const locate = (text) => page.evaluate((wanted) => {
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

  // The top left of the visible terminal as the user sees it.
  async function picture() {
    const wrapper = await page.$('.terminal-wrapper.active');
    const { x, y } = await wrapper.boundingBox();
    return page.screenshot({
      encoding: 'base64',
      clip: { x, y, width: 500, height: 200 },
      // Otherwise Puppeteer resizes the page for a moment, which makes the
      // app rebuild its glyphs: the picture would repair what it should show.
      captureBeyondViewport: false
    });
  }

  const HIDE_CURSOR = '\x1b[?25l';

  test('a reload keeps every tab in its panel in a layout with several panels', async () => {
    await openPage();
    await page.evaluate(() => window.app.setLayout('2-columns'));
    for (const user of ['one', 'two', 'three']) await openTab(user);
    await page.evaluate(() => {
      const [id] = [...window.app.sessions].find(([, s]) => s.name === 'two');
      window.app.moveTabToPanel(id, 'panel-1-0');
    });
    const panels = () => page.evaluate(() => [...document.querySelectorAll('.layout-panel')]
      .map((panel) => [...panel.querySelectorAll('.tab .tab-name')].map((tab) => tab.textContent.trim()).sort()));
    expect(await panels()).toEqual([['one', 'three'], ['two']]);

    await page.reload();
    await wait(5000);

    expect(await panels()).toEqual([['one', 'three'], ['two']]);
  }, 60000);

  test('the buttons of every panel work once after a reload', async () => {
    await openPage();
    await page.evaluate(() => window.app.setLayout('2-columns'));
    await openTab('one');
    await page.reload();
    await page.waitForFunction(() => window.app && window.app._initReady && window.app.sessions.size === 1 &&
      [...window.app.sessions.values()][0].connected);
    await wait(1000);
    const size = () => page.evaluate(() => [...window.app.sessions.values()][0].terminal.options.fontSize);

    const before = await size();
    await page.click('#panel-0-0-increaseFontBtn');
    expect(await size()).toBe(before + 1);

    await page.click('#panel-1-0-quickSshBtn');
    await page.waitForSelector('#connectionModal.active');
    await page.evaluate(() => window.app.closeModal('connectionModal'));

    await page.evaluate(() => window.app.setLayout('single'));
    await wait(500);
    await page.click('#increaseFontBtn');
    expect(await size()).toBe(before + 2);
  }, 60000);

  test('a new tab that was never clicked stays in front after a reconnect', async () => {
    await openPage();
    await openTab('one');
    await openTab('two');
    await page.evaluate(() => window.app.socket.io.engine.close());
    await wait(4000);

    expect(await page.evaluate(() => window.app.sessions.get(window.app.activeSessionId).name)).toBe('two');
  }, 60000);

  testInChrome('many tabs share a few WebGL contexts and the visible one always has one', async () => {
    await openPage();
    const users = Array.from({ length: 10 }, (_, i) => `user${i}`);
    for (const user of users) await openTab(user);
    const drawnWithWebGL = () => page.evaluate(() =>
      [...window.app.sessions.values()].filter((s) => s.webglAddon).map((s) => s.name));
    expect(await drawnWithWebGL()).toEqual(users.slice(2));

    await showTab('user0');
    await wait(1000);
    expect(await drawnWithWebGL()).toEqual(['user0', ...users.slice(3)]);

    // Restoring shows every terminal for a moment.
    await page.reload();
    await page.waitForFunction((count) => window.app && window.app._initReady && window.app.sessions.size === count &&
      !window.app.isRestoring && [...window.app.sessions.values()].every((s) => s.connected), {}, users.length);
    await wait(1500);
    expect(await drawnWithWebGL()).toEqual(['user0']);
  }, 90000);

  testInChrome('a terminal whose WebGL context was lost is drawn again at once', async () => {
    await openPage();
    await openTab('one');
    app.ssh.print('one', `${HIDE_CURSOR}some text\r\nmore text\r\n`);
    await wait(1000);
    const before = await picture();

    // What the browser does after sleep, or to the oldest terminal once
    // about 16 of them are open.
    await page.evaluate(() => {
      const { terminal } = [...window.app.sessions.values()][0];
      const canvas = [...terminal.element.querySelectorAll('canvas')].find((c) => c.getContext('webgl2'));
      canvas.getContext('webgl2').getExtension('WEBGL_lose_context').loseContext();
    });
    await wait(1000);

    expect(await picture() === before).toBe(true);
  }, 60000);

  // Outside the page a Mac draws them bolder than the rest of the text.
  testInChrome('glyphs drawn ahead in idle time look like all others', async () => {
    await openPage({
      before: (p) => p.evaluateOnNewDocument(() => {
        // Idle time that always comes before the next frame.
        window.requestIdleCallback = (callback) => {
          queueMicrotask(() => queueMicrotask(() => callback({ timeRemaining: () => 50 })));
          return 1;
        };
        window.__drawn = { inPage: 0, outside: 0 };
        const fillText = CanvasRenderingContext2D.prototype.fillText;
        CanvasRenderingContext2D.prototype.fillText = function (...args) {
          window.__drawn[this.canvas.isConnected ? 'inPage' : 'outside']++;
          return fillText.apply(this, args);
        };
      })
    });
    const drawn = () => page.evaluate(() => window.__drawn);
    await openTab('one');
    const { inPage, outside } = await drawn();
    expect(outside).toBe(0);
    expect(inPage).toBeGreaterThan(90);

    await page.click('#increaseFontBtn');
    await wait(500);
    expect((await drawn()).outside).toBe(0);
    expect((await drawn()).inPage).toBeGreaterThan(inPage + 90);
  }, 60000);

  testInChrome('glyphs damaged in GPU memory are drawn again after waking up', async () => {
    await openPage({
      before: (p) => p.evaluateOnNewDocument(() => {
        window.__textures = [];
        const create = WebGL2RenderingContext.prototype.createTexture;
        WebGL2RenderingContext.prototype.createTexture = function () {
          const texture = create.call(this);
          window.__textures.push([this, texture]);
          return texture;
        };
      })
    });
    await openTab('one');
    app.ssh.print('one', `${HIDE_CURSOR}some text\r\nmore text\r\n`);
    await wait(2500);
    // Not the first reconnect: its messages load fonts, and that alone
    // makes the app rebuild its glyphs.
    await page.evaluate(() => window.app.socket.io.engine.close());
    await wait(5000);
    // Draws once more, so that no glyph still waits for its upload.
    app.ssh.print('one', 'last line\r\n');
    await wait(1000);
    const before = await picture();

    // Sleep can damage textures without the browser reporting a lost
    // context. The connection drops too, and the window becomes visible.
    await page.evaluate(() => {
      const noise = new Uint8Array(512 * 512 * 4).map((_, i) => (i * 2654435761) >>> 24);
      for (const [gl, texture] of window.__textures) {
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 512, 512, 0, gl.RGBA, gl.UNSIGNED_BYTE, noise);
        gl.generateMipmap(gl.TEXTURE_2D);
      }
      window.app.socket.io.engine.close();
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await wait(5000);

    expect(await picture() === before).toBe(true);
  }, 60000);

  test('output shows without a pause after switching tabs back and forth', async () => {
    await openPage();
    await openTab('one');
    await openTab('two');
    await wait(2500);
    await showTab('one');
    await wait(400);
    await showTab('two');
    await wait(400);
    await showTab('one');
    await wait(400);
    app.ssh.print('one', 'fresh output\r\n');
    await wait(1500);

    expect(await locate('fresh output')).not.toBeNull();
  }, 60000);

  describe('links', () => {
    async function openedBy(action) {
      const opened = [];
      const dialogs = [];
      const onTarget = (target) => { if (target.type() === 'page') opened.push(target); };
      app.browser.on('targetcreated', onTarget);
      page.on('dialog', (dialog) => { dialogs.push(dialog.message()); dialog.accept(); });
      await action();
      await wait(1500);
      app.browser.off('targetcreated', onTarget);
      // Firefox shows its own error page for a host that doesn't exist.
      const address = (url) => (url.startsWith('about:neterror') ? new URL(url).searchParams.get('u') : url);
      return { opened: opened.map((target) => address(target.url())), dialogs };
    }

    async function click({ x, y }) {
      await page.mouse.move(x - 20, y + 60);
      await page.mouse.move(x, y);
      await wait(300);
      await page.mouse.click(x, y);
    }

    test('a click on an address opens it in a new tab', async () => {
      await openPage();
      await openTab('one');
      app.ssh.print('one', '\r\nsee https://example.test/page for more\r\n');
      await wait(800);
      const address = await locate('https://example.test/page');

      expect(await openedBy(() => click(address)))
        .toEqual({ opened: ['https://example.test/page'], dialogs: [] });
    }, 60000);

    test('a named link can only lead to a web page', async () => {
      await openPage();
      await openTab('one');
      app.ssh.print('one', '\r\n\x1b]8;;javascript:alert(1)\x1b\\the manual\x1b]8;;\x1b\\\r\n');
      await wait(800);
      const link = await locate('the manual');

      expect(await openedBy(() => click(link))).toEqual({ opened: [], dialogs: [] });
    }, 60000);

    test('a click on a named link opens it without a warning', async () => {
      await openPage();
      await openTab('one');
      app.ssh.print('one', '\r\n\x1b]8;;https://example.test/named\x1b\\the manual\x1b]8;;\x1b\\\r\n');
      await wait(800);
      const link = await locate('the manual');

      expect(await openedBy(() => click(link)))
        .toEqual({ opened: ['https://example.test/named'], dialogs: [] });
    }, 60000);

    testInChrome('a tap on an address opens it on a phone', async () => {
      await openPage({ device: KnownDevices['Pixel 5'] });
      await openTab('one');
      app.ssh.print('one', '\r\nhttps://example.test/page\r\n');
      await wait(800);
      const address = await locate('https://example.test/page');

      expect(await openedBy(() => page.touchscreen.tap(address.x, address.y)))
        .toEqual({ opened: ['https://example.test/page'], dialogs: [] });
    }, 60000);
  });

  testInChrome('selecting text on a phone keeps the keyboard open and the text in place', async () => {
    const device = KnownDevices['Pixel 5'];
    const keyboard = { open: false };
    await openPage({
      device,
      // Headless Chrome has no on-screen keyboard. As on Android, it is open
      // while an editable field has focus and takes its height from the page.
      before: async (p) => {
        await p.exposeFunction('__setKeyboard', async (open) => {
          if (open === keyboard.open) return;
          keyboard.open = open;
          const { height, ...rest } = device.viewport;
          await p.setViewport({ ...rest, height: open ? height - 300 : height });
        });
        await p.evaluateOnNewDocument(() => {
          const update = () => setTimeout(() => {
            const field = document.activeElement;
            window.__setKeyboard(!!field && /^(INPUT|TEXTAREA)$/.test(field.tagName) && !field.readOnly);
          }, 50);
          document.addEventListener('focusin', update);
          document.addEventListener('focusout', update);
        });
      }
    });
    await openTab('one');
    const lines = Array.from({ length: 80 }, (_, i) => `line${i} word${i}`);
    app.ssh.print('one', `\r\n${lines.join('\r\n')}\r\n`);
    await wait(800);
    const spot = await locate('word75');
    await page.touchscreen.tap(spot.x, spot.y);
    await wait(1500);
    expect(keyboard.open).toBe(true);

    const word = await locate('word75');
    const touch = await page.touchscreen.touchStart(word.x, word.y);
    await wait(1200);
    await touch.end();
    await wait(1500);

    const selected = await page.evaluate(() =>
      window.app.sessions.get(window.app.activeSessionId).mobileHandler.selection.text);
    const after = await locate('word75');
    expect({ selected: selected.trim(), keyboardOpen: keyboard.open, moved: after && Math.round(after.y - word.y) })
      .toEqual({ selected: 'word75', keyboardOpen: true, moved: 0 });

    // The Copy/Paste menu belongs to its tab and doesn't stay over another one.
    const menus = () => page.evaluate(() =>
      [...document.querySelectorAll('.mobile-context-menu')].filter((menu) => menu.offsetWidth).length);
    expect(await menus()).toBe(1);
    await openTab('two');
    expect(await menus()).toBe(0);
  }, 60000);

  test('a bookmark can be cloned when only the socket still reaches the server', async () => {
    await openPage();
    await page.waitForSelector('.bookmark-item');
    // As in bookmark-save-regression.test.js: the browser refuses new
    // requests once its exception for the certificate has expired.
    await page.evaluate(() => {
      const realFetch = window.fetch;
      window.fetch = (url, options) => String(url).includes('/api/')
        ? Promise.reject(new TypeError('Failed to fetch'))
        : realFetch(url, options);
    });
    await page.hover('.bookmark-item');
    await page.click('.bookmark-menu-btn');
    await page.click('.bookmark-context-menu-item[data-action="clone"]');
    await wait(1500);

    const names = await page.$$eval('.bookmark-name', (items) => items.map((item) => item.textContent.trim()));
    expect(names).toEqual(['Box', 'Box (Copy)']);
  }, 60000);

  describe('attention', () => {
    const SCREEN = (status) => `\x1b[2J\x1b[HClaude Code\r\n\r\n${status}\r\n\r\n> \r\n? for shortcuts`;

    // One prompt: the agent works for a while and then waits for the user.
    async function work({ ms = 3000 } = {}) {
      for (let i = 0; i * 200 < ms; i++) {
        app.ssh.print('agent', SCREEN(`${'✢✳✶✻'[i % 4]} Working (esc to interrupt)`));
        await wait(200);
      }
      app.ssh.print('agent', SCREEN('Done.'));
    }

    async function prompt() {
      await showTab('agent');
      await wait(1000);
      await page.keyboard.type('do it');
      await page.keyboard.press('Enter');
      await wait(1500);
    }

    async function openAgent() {
      await openPage();
      await openTab('agent');
      await openTab('other');
      app.ssh.print('agent', SCREEN('Ready.'));
      // Control: a run that ends while another tab is open does flash.
      await prompt();
      await showTab('other');
      await work();
      await wait(5000);
      expect(await isFlashing('agent')).toBe(true);
    }

    test('a tab that was on screen when the agent finished does not flash after leaving it', async () => {
      await openAgent();
      await prompt();
      await work();
      await wait(1000);
      await showTab('other');
      await wait(6000);

      expect(await isFlashing('agent')).toBe(false);
    }, 90000);

    test('a tab that was seen does not flash again without a new prompt', async () => {
      await openAgent();
      await showTab('agent');
      await wait(1500);
      // Looking around is not a prompt.
      await page.keyboard.press('PageUp');
      await page.keyboard.press('ArrowUp');
      await wait(1000);
      await showTab('other');
      await wait(4000);
      // The agent repaints its screen on its own.
      app.ssh.print('agent', SCREEN(`Done.\r\n${'tip '.repeat(200)}`));
      await wait(6000);

      expect(await isFlashing('agent')).toBe(false);
    }, 90000);
  });
});
