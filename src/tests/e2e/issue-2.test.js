/**
 * SSH sessions survive a restart of sshift (https://github.com/lethevimlet/sshift/issues/2),
 * and no stray scrollbar shows at the lower left of the terminal.
 */
const { startIsolatedApp, BROWSER } = require('../helpers/isolated-app');
const { failOnPageErrors } = require('../helpers/page-errors');

const NOTICE = 'sshift was restarted and this session could not be kept';
const onlyChrome = BROWSER === 'firefox' ? test.skip : test; // Puppeteer can't emulate a phone in Firefox

describe('issue 2', () => {
  let app;
  const pageErrors = failOnPageErrors();
  // The page may try to reach a server that is not there.
  const expectOutage = () => {
    for (const pattern of [/SSH Error: Session not found/, /ERR_CONNECTION_REFUSED|ERR_EMPTY_RESPONSE|ERR_CONNECTION_RESET/, /Connection error/, /Failed to fetch|NetworkError/, /WebSocket|can’t establish a connection/]) pageErrors.allowError(pattern);
  };

  beforeEach(async () => {
    app = await startIsolatedApp({
      config: (ssh) => ({
        bookmarks: ['alice', 'bob', 'files'].map((username) => ({
          id: username, name: username, type: username === 'files' ? 'sftp' : 'ssh',
          host: '127.0.0.1', port: ssh.port, username, password: 'secret'
        }))
      })
    });
  }, 60000);

  afterEach(async () => {
    const keeper = app && app.keeperPid();
    if (app) await app.stop();
    app = null;
    if (keeper) expect(isRunning(keeper)).toBe(false);
  }, 60000);

  const isRunning = (pid) => {
    try { process.kill(pid, 0); return true; } catch (_) { return false; }
  };

  // A page reloads itself after a restart, also while it is being checked.
  async function until(check, what) {
    const holds = async () => {
      try { return await check(); } catch (_) { return false; }
    };
    for (const end = Date.now() + 15000; !await holds();) {
      if (Date.now() > end) throw new Error(`Timed out: ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  async function openPage(context = app.browser, viewport = { width: 1280, height: 800 }) {
    const page = pageErrors.watch(await context.newPage());
    await page.setViewport(viewport);
    await page.evaluateOnNewDocument(() => {
      delete Navigator.prototype.serviceWorker; // it reloads the page at some later moment
      new MutationObserver((changes) => {
        for (const node of changes.flatMap(({ addedNodes }) => [...addedNodes])) {
          if (node.classList && node.classList.contains('toast')) sessionStorage.toasts = `${sessionStorage.toasts || ''}${node.textContent}\n`;
        }
      }).observe(document, { childList: true, subtree: true });
    });
    await page.goto(app.url);
    await ready(page);
    return page;
  }

  const ready = (page) => until(() => page.evaluate(async () => window.app._initReady && window.app._initialSyncDone &&
    window.app.socket.connected && !window.app.isRestoring && !window.app._suppressTabSwitch &&
    (await (await fetch('/api/version')).json()).version === window.SSHIFT_VERSION), 'the page is connected');

  const openBookmark = (page, name) => page.evaluate((id) => {
    window.app.connectFromBookmark(window.app.bookmarks.find((bookmark) => bookmark.id === id));
  }, name);

  // All the text of the tab with that SSH user.
  const screen = (page, user) => page.evaluate((name) => {
    const session = [...window.app.sessions.values()].find((item) => item.connectionData.username === name);
    if (!session || !session.terminal) return '';
    const buffer = session.terminal.buffer.active;
    return Array.from({ length: buffer.length }, (_, i) => buffer.getLine(i).translateToString(true)).join('\n');
  }, user);
  const shows = (page, user, text) => until(async () => (await screen(page, user)).includes(text), `${user} shows "${text}"`);

  const tabNames = (page) => page.evaluate(() => [...document.querySelectorAll('.tab .tab-name')].map((tab) => tab.textContent.trim()));

  async function openTwoTabs(page) {
    await openBookmark(page, 'alice');
    await shows(page, 'alice', 'alice$');
    await openBookmark(page, 'bob');
    await shows(page, 'bob', 'bob$');
    await page.evaluate(() => window.app.startTabRename(document.querySelector('.tab').dataset.sessionId));
    await page.keyboard.down('Control');
    await page.keyboard.press('a');
    await page.keyboard.up('Control');
    await page.keyboard.type('Renamed');
    await page.keyboard.press('Enter');
    app.ssh.print('alice', 'before the restart ñ\r\n');
    await shows(page, 'alice', 'before the restart ñ');
    await new Promise((resolve) => setTimeout(resolve, 500)); // the list of tabs is saved
  }

  // Typing in the tab that is in front reaches the shell.
  async function typeIn(page, user) {
    const before = app.ssh.session(user).received.length;
    await page.evaluate((name) => {
      const session = [...window.app.sessions.values()].find((item) => item.connectionData.username === name);
      window.app.switchTab(session.id);
    }, user);
    await page.waitForFunction(() => {
      const session = window.app.sessions.get(window.app.activeSessionId);
      return session && session.isController && !session.syncing;
    });
    await page.click('.terminal-wrapper.active .xterm-screen');
    await page.waitForFunction(() => document.activeElement.closest('.terminal-wrapper.active'));
    await page.keyboard.type('uptime');
    await until(() => app.ssh.session(user).received.slice(before).includes('uptime'), `${user} receives the command`);
  }

  async function sessionsWereKept(page) {
    for (const text of ['before the restart ñ', 'printed during the restart']) await shows(page, 'alice', text);
    await shows(page, 'bob', 'bob$'); // until then it takes the focus
    const text = await screen(page, 'alice');
    expect(text.split('printed during the restart')).toHaveLength(2); // once
    expect(text).not.toContain(NOTICE);
    await typeIn(page, 'alice');
    await typeIn(page, 'bob');
    expect(app.ssh.logins).toEqual(['alice', 'bob']);
    expect(app.ssh.connections()).toBe(2);
    expect(await tabNames(page)).toEqual(['Renamed', 'bob']);
  }

  test('sessions, their output, names and order survive `sshift --restart`', async () => {
    const page = await openPage();
    await openTwoTabs(page);
    expectOutage();
    const restarted = app.restart();
    await page.waitForFunction(() => !window.app.socket.connected);
    app.ssh.print('alice', 'printed during the restart\r\n');
    await restarted;
    await ready(page);
    await sessionsWereKept(page);
  }, 90000);

  test('sessions survive a crash of the server while no page is open', async () => {
    const page = await openPage();
    await openTwoTabs(page);
    await page.close();
    await app.kill();
    app.ssh.print('alice', 'printed during the restart\r\n');
    await app.start();
    await sessionsWereKept(await openPage());
  }, 90000);

  test('without the session keeper every tab connects again once, also with two browsers', async () => {
    const page = await openPage();
    await openBookmark(page, 'alice');
    await shows(page, 'alice', 'alice$');
    await openBookmark(page, 'files');
    await page.waitForSelector('.sftp-file-name');
    const other = await openPage(await app.browser.createBrowserContext());
    await other.click('.tab'); // a hidden terminal may not exist yet
    await shows(other, 'alice', 'alice$');
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(app.ssh.logins).toEqual(['alice', 'files']);

    expectOutage();
    const keeper = app.keeperPid();
    await app.kill();
    process.kill(keeper, 'SIGKILL');
    await until(() => app.ssh.connections() === 0, 'the connections end');
    await app.start();
    for (const browserPage of [page, other]) {
      await browserPage.bringToFront(); // Firefox draws nothing in the background
      await ready(browserPage);
      await browserPage.click('.tab');
      await shows(browserPage, 'alice', NOTICE);
      await shows(browserPage, 'alice', 'alice$');
      await until(async () => String(await tabNames(browserPage)) === 'alice,files', 'both tabs are there');
    }
    // Not in a browser that comes back when the tabs are already connected.
    const toasts = () => Promise.all([page, other].map((browserPage) => browserPage.evaluate(() => sessionStorage.toasts)));
    await until(async () => /could not be kept/.test(await toasts()), 'a message about the new connections');
    const inControl = await page.evaluate(() => [...window.app.sessions.values()][0].isController) ? page : other;
    await inControl.bringToFront();
    await typeIn(inControl, 'alice');
    await page.evaluate(() => {
      const [sessionId] = window.app.sftpSessions.keys();
      document.querySelectorAll('.sftp-file-name').forEach((item) => item.remove());
      window.app.socket.emit('sftp-list', { sessionId, path: '/home/tester' });
    });
    await page.waitForFunction(() => [...document.querySelectorAll('.sftp-file-name')].some((item) => item.textContent === 'hello.txt'));
    expect([...app.ssh.logins].sort()).toEqual(['alice', 'alice', 'files', 'files']);
  }, 90000);

  test('on a slow device a tab in the background has its screen and output when it is opened', async () => {
    const page = await openPage();
    await openTwoTabs(page);
    await page.evaluateOnNewDocument(() => { // the other tab is in front before this one is drawn
      const nextFrame = window.requestAnimationFrame.bind(window);
      window.requestAnimationFrame = (callback) => setTimeout(() => nextFrame(callback), 300);
      window.cancelAnimationFrame = clearTimeout;
    });
    await page.reload();
    await ready(page);
    const background = () => page.evaluate(() => {
      const { connected, terminal } = [...window.app.sessions.values()].find((session) => session.connectionData.username === 'alice');
      return { connected, drawn: !!terminal };
    });
    await until(async () => (await background()).connected, 'the tab in the background has joined');
    expect((await background()).drawn).toBe(false);
    app.ssh.print('alice', 'printed in the background\r\n');
    await page.click('.tab');
    await shows(page, 'alice', 'before the restart ñ');
    await shows(page, 'alice', 'printed in the background');
    expect((await screen(page, 'alice')).split('printed in the background')).toHaveLength(2); // once

    // Output that the terminal has not handled yet when its screen arrives.
    await page.evaluate(() => {
      const session = window.app.sessions.get(window.app.activeSessionId);
      session.terminal.write('already on the screen\r\n');
      const [onScreenSync] = window.app.socket.listeners('ssh-screen-sync');
      onScreenSync({ sessionId: session.id, state: 'already on the screen\r\nsynced' });
    });
    await shows(page, 'alice', 'synced');
    expect((await screen(page, 'alice')).split('already on the screen')).toHaveLength(2); // once
    await typeIn(page, 'alice');
  }, 90000);

  test('a session that ends during the restart does not come back', async () => {
    const page = await openPage();
    await openTwoTabs(page);
    expectOutage();
    await app.kill();
    app.ssh.end('alice');
    await until(() => app.ssh.connections() === 1, 'the session ends');
    await app.start();
    await ready(page);
    await until(async () => String(await tabNames(page)) === 'bob', 'only the other tab is left');
    await typeIn(page, 'bob');
    expect(app.ssh.logins).toEqual(['alice', 'bob']);
  }, 90000);

  test('`sshift --stop` ends the sessions and the keeper, and the tabs are gone', async () => {
    const page = await openPage();
    await openTwoTabs(page);
    const keeper = app.keeperPid();
    await page.close();
    await app.stopApp();
    expect(isRunning(keeper)).toBe(false);
    await until(() => app.ssh.connections() === 0, 'the connections end');
    await app.start();
    expect(await tabNames(await openPage())).toEqual([]);
    expect(app.ssh.logins).toEqual(['alice', 'bob']);
  }, 90000);

  // The slider can be in front of the text even where it is not needed.
  const scrollbars = (page) => page.evaluate(() => ['horizontal', 'vertical'].map((direction) => {
    const bar = document.querySelector(`.terminal-wrapper.active .scrollbar.${direction}`);
    const { width, height } = bar.querySelector('.slider').getBoundingClientRect();
    return { shown: getComputedStyle(bar).display !== 'none', width: Math.round(width), height: Math.round(height) };
  }));

  async function onlyTheRightScrollbar(page) {
    await openBookmark(page, 'alice');
    await shows(page, 'alice', 'alice$');
    app.ssh.print('alice', Array.from({ length: 300 }, (_, i) => `line ${i}\r\n`).join(''));
    await shows(page, 'alice', 'line 299');
    const [horizontal, vertical] = await scrollbars(page);
    expect(horizontal).toEqual({ shown: false, width: 0, height: 0 });
    expect(vertical.shown).toBe(true);
    expect(vertical.width).toBeGreaterThan(0);
    expect(vertical.height).toBeGreaterThan(0);
  }

  onlyChrome('phone: no scrollbar at the lower left of the terminal', async () => {
    // The height that the keyboard leaves.
    const page = await openPage(app.browser, { width: 393, height: 500, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
    await onlyTheRightScrollbar(page);
    expect(await page.$eval('.mobile-keys-bar', (bar) => bar.getBoundingClientRect().height)).toBeGreaterThan(0);
  }, 60000);

  test('desktop: no scrollbar at the lower left of the terminal', async () => {
    await onlyTheRightScrollbar(await openPage());
  }, 60000);
});
