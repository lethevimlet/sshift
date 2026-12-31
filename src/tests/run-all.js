/**
 * Runs every test this computer can run: `npm run test:all`.
 *
 * The integration and browser tests need a running server. This starts one
 * with its own HOME, data folder and free port, so it never touches an
 * installed sshift, and always stops it again. The end-to-end tests start
 * their own servers and run in Chrome and in Firefox.
 */
const path = require('path');
const { spawn } = require('child_process');
const { startIsolatedApp } = require('./helpers/isolated-app');

const ROOT = path.join(__dirname, '..', '..');
const JEST = require.resolve('jest/bin/jest');
const running = new Set();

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

// In two halves at once, as each test mostly waits.
const endToEnd = (browser) => ['attention', '^(?!.*attention)'].map((names, i) =>
  jest(`End-to-end tests in ${browser}, part ${i + 1}`,
    ['--runInBand', '--testPathPatterns', 'src/tests/e2e', '--testNamePattern', names],
    { E2E_BROWSER: browser, SKIP_SSH_TESTS: 'true' }));

async function main() {
  const app = await startIsolatedApp({ withBrowser: false });
  const interrupt = () => { for (const child of running) child.kill('SIGINT'); };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    const results = await Promise.all([
      jest('Unit, integration and browser tests',
        ['--runInBand', '--testPathIgnorePatterns', '/node_modules/', '/src/tests/helpers/', '/src/tests/e2e/'],
        { SERVER_URL: app.url }),
      ...endToEnd('chrome'),
      ...endToEnd('firefox')
    ]);
    return results.every(Boolean);
  } finally {
    await app.stop();
  }
}

main().then((passed) => process.exit(passed ? 0 : 1), (err) => {
  console.error(err);
  process.exit(1);
});
