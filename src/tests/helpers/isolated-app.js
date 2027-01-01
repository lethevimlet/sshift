/**
 * Starts the real app for browser tests, isolated from every other instance.
 *
 * It runs a copy of the released files from a temporary folder, with its own
 * HOME, data folder and free port, in dev mode. A copy, because a config in
 * `<package>/.env/` wins over SSHIFT_DATA_DIR: in a developer's checkout the
 * tests would otherwise use their settings and bookmarks.
 *
 * `restart()` is `sshift --restart`. `kill()` ends only the server, like a
 * crash, and `start()` starts it again. `stop()` also ends the session keeper.
 *
 * E2E_BROWSER=firefox uses Firefox instead of Chrome. With E2E_ARTIFACTS set
 * to a folder, every test leaves its last screenshot and the server log there.
 */
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const https = require('https');
const { promisify } = require('util');
const { spawn, execFile } = require('child_process');
const puppeteer = require('puppeteer');
const { startFakeSshServer } = require('./fake-ssh-server');
const { keeperFile, readJson } = require('../../server/session-keeper/state');

const ROOT = path.join(__dirname, '..', '..', '..');

// Not one that the system chooses: until the server uses it, the system can give
// it to another test or connection too. It takes its own from 32768 upwards.
async function freePort() {
  for (;;) {
    const port = 20000 + Math.floor(Math.random() * 12000);
    const isFree = await new Promise((resolve) => {
      const probe = net.createServer();
      probe.once('error', () => resolve(false));
      probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
    });
    if (isFree) return port;
  }
}

function answers(url) {
  return new Promise((resolve) => {
    const req = https.get(url, { rejectUnauthorized: false }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.setTimeout(2000, () => req.destroy());
  });
}

const hasEnded = (child) => child.exitCode !== null || child.signalCode !== null;

const BROWSER = process.env.E2E_BROWSER || 'chrome';

function launchBrowser(downloads) {
  if (BROWSER === 'firefox') {
    return puppeteer.launch({
      browser: 'firefox',
      headless: true,
      acceptInsecureCerts: true,
      // Also use WebGL where there is only a software renderer.
      extraPrefsFirefox: {
        'webgl.force-enabled': true,
        'browser.download.folderList': 2,
        'browser.download.dir': downloads
      }
    });
  }
  return puppeteer.launch({
    headless: true,
    downloadBehavior: { policy: 'allow', downloadPath: downloads },
    args: [
      '--no-sandbox', '--disable-setuid-sandbox', '--ignore-certificate-errors',
      // WebGL in software, so the terminals use the renderer users have.
      '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'
    ]
  });
}

async function saveArtifacts(browser, log) {
  const folder = process.env.E2E_ARTIFACTS;
  if (!folder) return;
  const test = globalThis.expect ? expect.getState().currentTestName : 'server';
  const file = path.join(folder, `${BROWSER} ${test}`.replace(/[^\w-]+/g, '-').slice(0, 150));
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(`${file}.log`, log);
  const page = browser && (await browser.pages()).pop();
  if (page) await page.screenshot({ path: `${file}.png` });
}

/** `config` can be a function that gets the SSH server. */
async function startIsolatedApp({ config = {}, withBrowser = true } = {}) {
  const ssh = await startFakeSshServer();
  const home = fs.mkdtempSync(path.join(process.env.PUPPETEER_TMP_DIR || os.tmpdir(), 'sshift-e2e-'));
  const appDir = path.join(home, 'app');
  const dataDir = path.join(home, 'data');
  const downloads = path.join(home, 'downloads');
  fs.mkdirSync(downloads);
  fs.mkdirSync(path.join(dataDir, '.env'), { recursive: true });
  // Exactly what the npm package contains.
  for (const entry of ['package.json', ...require(path.join(ROOT, 'package.json')).files]) {
    fs.cpSync(path.join(ROOT, entry), path.join(appDir, entry), { recursive: true });
  }
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(appDir, 'node_modules'), 'junction');

  const port = await freePort();
  fs.writeFileSync(path.join(dataDir, '.env', 'config.json'), JSON.stringify({
    port, devPort: port, bind: '127.0.0.1', enableHttps: true, sticky: true,
    plugins: [], bookmarks: [], folders: [], ...(typeof config === 'function' ? config(ssh) : config)
  }));
  const env = { ...process.env, HOME: home, USERPROFILE: home, SSHIFT_DATA_DIR: dataDir, PORT: String(port), BIND: '127.0.0.1' };
  const cli = path.join(appDir, 'sshift');

  let log = '';
  let child = null;
  const url = `https://localhost:${port}`;
  const start = async (...args) => {
    const before = child;
    child = spawn(process.execPath, [cli, '--dev', '--port', String(port), ...args], { cwd: appDir, env });
    child.stdout.on('data', (data) => { log += data; });
    child.stderr.on('data', (data) => { log += data; });
    const deadline = Date.now() + 30000;
    while ((before && !hasEnded(before)) || !await answers(url)) {
      if (hasEnded(child) || Date.now() > deadline) throw new Error(`sshift did not start:\n${log}`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  };
  const kill = async () => {
    if (hasEnded(child)) return;
    const ended = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGKILL');
    await ended;
  };
  const keeperPid = () => (readJson(keeperFile(dataDir, port)) || {}).pid;
  let browser = null;

  const stop = async () => {
    await saveArtifacts(browser, log).catch((err) => console.warn('No artifacts:', err.message));
    if (browser) await browser.close().catch(() => {});
    try {
      // Not the sync version: the ended server then stays a zombie, for which
      // `--stop` waits 10 seconds.
      await promisify(execFile)(process.execPath, [cli, '--dev', '--stop'], { cwd: appDir, env });
    } finally {
      await ssh.stop();
      // Windows keeps files of a process locked for a moment after its end. The
      // sync version doesn't try again when that is its working folder.
      await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  };

  try {
    await start();
    if (withBrowser) browser = await launchBrowser(downloads);
  } catch (err) {
    await stop();
    throw err;
  }
  return {
    url, port, ssh, browser, home, dataDir, downloads, stop, kill, start, keeperPid,
    restart: () => start('--restart'),
    // `sshift --stop`, without the clean-up of stop()
    stopApp: () => promisify(execFile)(process.execPath, [cli, '--dev', '--stop'], { cwd: appDir, env }),
    log: () => log
  };
}

module.exports = { startIsolatedApp, freePort, BROWSER };
