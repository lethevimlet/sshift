/**
 * Runs every test this computer can run: `npm run test:all`.
 *
 * The integration and browser tests need a running server. This starts one
 * with its own HOME, data folder and free port, so it never touches an
 * installed sshift, and always stops it again. The end-to-end tests start
 * their own servers and run in Chrome and in Firefox. The phone tests run last,
 * in Chrome on an Android emulator (Linux with KVM).
 *
 * `npm run test:all app chrome` runs only a part: `app` is the unit,
 * integration and browser tests, `chrome` and `firefox` the end-to-end tests
 * in that browser, `android` and `iphone` the phone tests. `iphone` needs macOS
 * and only runs when asked for. With CI set (small computers) nothing runs at once.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { startIsolatedApp } = require('./helpers/isolated-app');
const { emulatorProblem } = require('./helpers/android-emulator');
const { teardown: removeSshContainer } = require('./global-setup');

const ROOT = path.join(__dirname, '..', '..');
const JEST = require.resolve('jest/bin/jest');
const running = new Set();
let interrupted = false;

// Jest ends on a signal without its clean-up, so end what it started too.
function killTree(root) {
  if (process.platform === 'win32') {
    execFileSync('taskkill', ['/PID', String(root), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  const processes = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' })
    .trim().split('\n').map((line) => line.trim().split(/\s+/).map(Number));
  const tree = [root];
  for (const parent of tree) tree.push(...processes.filter(([, ppid]) => ppid === parent).map(([pid]) => pid));
  for (const pid of tree) {
    try { process.kill(pid, 'SIGTERM'); } catch (_) { /* already gone */ }
  }
}

// Prints the output of a run in one piece, as several run at once.
function jest(title, args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [JEST, '--forceExit', '--silent', ...args], {
      cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe']
    });
    running.add(child);
    let output = '';
    child.stdout.on('data', (data) => { output += data; });
    child.stderr.on('data', (data) => { output += data; });
    child.on('close', (code) => {
      running.delete(child);
      console.log(`\n===== ${title}: ${code === 0 ? 'passed' : 'FAILED'} =====\n${output}`);
      resolve(code === 0);
    });
  });
}

async function appTests() {
  const app = await startIsolatedApp({ withBrowser: false });
  try {
    return await jest('Unit, integration and browser tests',
      ['--runInBand', '--testPathIgnorePatterns', '/node_modules/', '/src/tests/helpers/', '/src/tests/e2e/', '/src/tests/phone/'],
      { SERVER_URL: app.url });
  } finally {
    await app.stop();
    if (interrupted) {
      process.env._SSHIFT_TEST_FIXTURE_STARTED = '1';
      await removeSshContainer();
    }
  }
}

// In two halves, as each test mostly waits.
const endToEnd = (browser) => ['attention|main features', '^(?!.*(attention|main features))'].map((names, i) => () =>
  jest(`End-to-end tests in ${browser}, part ${i + 1}`,
    ['--runInBand', '--testPathPatterns', 'src/tests/e2e', '--testNamePattern', names],
    { E2E_BROWSER: browser, SKIP_SSH_TESTS: 'true' }));

const onPhone = (phone) => () => jest(`Phone tests on ${phone}`,
  ['--runInBand', '--testPathIgnorePatterns', '/node_modules/', '--testPathPatterns', 'src/tests/phone'],
  { PHONE: phone, SKIP_SSH_TESTS: 'true' });

const SUITES = {
  app: [appTests], chrome: endToEnd('chrome'), firefox: endToEnd('firefox'),
  android: [onPhone('android')], iphone: [onPhone('iphone')]
};

// What this computer can run.
function defaultSuites() {
  const problem = emulatorProblem();
  if (problem) console.warn(`NOT TESTED: Android. The emulator ${problem}.`);
  return ['app', 'chrome', 'firefox', ...(problem ? [] : ['android'])];
}

async function main() {
  const names = process.argv.slice(2);
  const unknown = names.filter((name) => !SUITES[name]);
  if (unknown.length) throw new Error(`Unknown: ${unknown}. Choose from: ${Object.keys(SUITES).join(', ')}`);
  if (names.includes('android') && emulatorProblem()) throw new Error(`The Android emulator ${emulatorProblem()}`);
  const suites = names.length ? names : defaultSuites();
  const isPhone = (name) => name === 'android' || name === 'iphone';
  const runs = suites.filter((name) => !isPhone(name)).flatMap((name) => SUITES[name]);
  // Not together with the others: a phone needs a lot of memory.
  const phoneRuns = suites.filter(isPhone).flatMap((name) => SUITES[name]);

  const interrupt = () => {
    interrupted = true;
    for (const child of running) killTree(child.pid);
  };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);

  // Holds the servers' files and the browser profiles.
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sshift-tests-'));
  process.env.PUPPETEER_TMP_DIR = folder;
  const start = async (run) => !interrupted && await run();
  try {
    let passed = true;
    if (!process.env.CI) passed = (await Promise.all(runs.splice(0).map(start))).every(Boolean);
    for (const run of [...runs, ...phoneRuns]) passed = await start(run) && passed;
    return passed;
  } finally {
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  }
}

main().then((passed) => process.exit(passed ? 0 : 1), (err) => {
  console.error(err);
  process.exit(1);
});
