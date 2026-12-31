/**
 * What people do with sshift every day, in a real browser against the released
 * files: connect from the form, type, reload, use a bookmark, manage files.
 */
const fs = require('fs');
const path = require('path');
const { startIsolatedApp } = require('../helpers/isolated-app');
const { failOnPageErrors } = require('../helpers/page-errors');
const { HOME } = require('../helpers/fake-sftp');

describe('main features', () => {
  let app;
  let page;
  const pageErrors = failOnPageErrors();

  beforeEach(async () => {
    app = await startIsolatedApp();
    page = pageErrors.watch(await app.browser.newPage());
    await page.setViewport({ width: 1280, height: 800 });
    await page.goto(app.url);
    await ready();
  }, 60000);

  afterEach(async () => {
    if (app) await app.stop();
    app = null;
  }, 30000);

  const ready = () => page.waitForFunction(() => window.app && window.app._initReady && window.app.socket.connected);

  async function fill(prefix, values) {
    for (const [field, value] of Object.entries(values)) {
      await page.$eval(`#${prefix}${field}`, (input) => { input.value = ''; });
      await page.type(`#${prefix}${field}`, String(value));
    }
  }

  const login = () => ({ Host: '127.0.0.1', Port: app.ssh.port, Username: 'tester', Password: 'secret' });

  async function connect(button) {
    await page.click(button);
    await page.waitForSelector('#connectionModal.active');
    await fill('conn', { Name: 'My box', ...login() });
    await page.click('#connectBtn');
  }

  const terminalShows = (text) => page.waitForFunction((wanted) => {
    const session = window.app.sessions.get(window.app.activeSessionId);
    if (!session || !session.terminal) return false;
    const buffer = session.terminal.buffer.active;
    return Array.from({ length: buffer.length }, (_, i) => buffer.getLine(i).translateToString(true))
      .some((line) => line.includes(wanted));
  }, { timeout: 15000 }, text);

  async function until(check, what) {
    for (const end = Date.now() + 10000; !check();) {
      if (Date.now() > end) throw new Error(`Timed out: ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  async function typeCommand() {
    await page.waitForFunction(() => window.app.sessions.get(window.app.activeSessionId).isController);
    await page.click('.terminal-wrapper.active .xterm-screen');
    await page.keyboard.type('uptime');
    await page.keyboard.press('Enter');
    await until(() => app.ssh.session('tester').received.includes('uptime\r'), 'the server receives the command');
    app.ssh.print('tester', 'uptime\r\nup 42 days\r\n');
    await terminalShows('up 42 days');
  }

  test('SSH: connect, run a command and find the terminal again after a reload', async () => {
    await connect('#newSshBtn');
    await terminalShows('tester$');
    await typeCommand();

    await page.reload();
    await ready();
    await terminalShows('up 42 days');
    expect(await page.$$eval('.tab .tab-name', (tabs) => tabs.map((tab) => tab.textContent.trim()))).toEqual(['My box']);
  }, 60000);

  test('bookmarks: save one and connect with it', async () => {
    await page.click('#addBookmarkBtn');
    await page.waitForSelector('#bookmarkModal.active');
    await fill('bookmark', { Name: 'Saved box', ...login() });
    await page.click('#saveBookmarkBtn');
    await page.waitForSelector('.bookmark-item');
    await page.waitForFunction(() => !document.querySelector('#bookmarkModal.active'));

    await page.click('.bookmark-item .bookmark-name');
    await terminalShows('tester$');
    await typeCommand();
  }, 60000);

  test('SFTP: browse, create a folder, upload, rename, download and delete', async () => {
    const answers = [];
    page.on('dialog', (dialog) => dialog.accept(answers.shift()));
    const { files } = app.ssh;
    const list = (names) => page.waitForFunction((wanted) =>
      JSON.stringify([...document.querySelectorAll('.sftp-file-name')].map((item) => item.textContent)) === wanted,
    { timeout: 15000 }, JSON.stringify(names));
    const item = (name) => page.evaluateHandle((wanted) =>
      [...document.querySelectorAll('.sftp-file-item')].find((el) => el.querySelector('.sftp-file-name').textContent === wanted), name);
    const menu = async (name, action) => {
      await (await item(name)).click({ button: 'right' });
      await page.click(`.sftp-context-menu-item[data-action="${action}"]`);
    };

    await connect('#newSftpBtn');
    await list(['..', 'hello.txt']); // the home folder

    answers.push('reports');
    await page.click('.sftp-mkdir-btn');
    await list(['..', 'reports', 'hello.txt']);
    await (await item('reports')).click();
    await list(['..']);

    // Larger than one part of an upload (1 MB), with every byte value.
    const content = Buffer.from(Array.from({ length: 1500000 }, (_, i) => (i * 7 + (i >> 8)) & 255));
    const local = path.join(app.home, 'data.bin');
    fs.writeFileSync(local, content);
    const [chooser] = await Promise.all([page.waitForFileChooser(), page.click('.sftp-upload-btn')]);
    await chooser.accept([local]);
    await list(['..', 'data.bin']);
    expect(content.equals(files.get(`${HOME}/reports/data.bin`))).toBe(true);

    answers.push('renamed.bin');
    await menu('data.bin', 'rename');
    await list(['..', 'renamed.bin']);

    await menu('renamed.bin', 'download');
    const saved = path.join(app.downloads, 'renamed.bin');
    await until(() => fs.existsSync(saved) && fs.statSync(saved).size === content.length, 'the download is saved');
    expect(content.equals(fs.readFileSync(saved))).toBe(true);

    await menu('renamed.bin', 'delete');
    await list(['..']);
    expect([...files.keys()]).toEqual(['/', '/home', HOME, `${HOME}/hello.txt`, `${HOME}/reports`]);
  }, 60000);
});
