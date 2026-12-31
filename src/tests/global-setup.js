/**
 * Jest globalSetup — boots the test SSH fixture before any tests run.
 *
 * Behavior:
 *   1. If SKIP_SSH_TESTS=true is already set, do nothing (the credential-
 *      gated tests will down-grade to describe.skip themselves).
 *   2. If TEST_USER/TEST_PASS/TEST_HOST/TEST_PORT are already set
 *      (caller supplied an external SSH target), do nothing — use those.
 *   3. Otherwise, try to boot docker/test-ssh/docker-compose.yml.
 *      On success, set TEST_USER/TEST_PASS/TEST_HOST/TEST_PORT so the
 *      credential-gated integration + browser tests run.
 *      Without Docker (macOS and Windows on GitHub Actions), use the SSH
 *      server of the end-to-end tests (helpers/fake-ssh-server.js), so
 *      these tests run on every platform.
 *
 * Why a globalSetup and not per-file setup:
 *   - `describeSSH = describe.skip ? describe.skip : describe` is
 *     evaluated at module-load time, so the env vars must be set BEFORE
 *     any test file is imported. globalSetup runs before file imports.
 *   - Booting the container once for the whole suite is ~5s; booting
 *     once per file would multiply to ~60s+ across the integration suite.
 */

const { execSync, spawn } = require('child_process');
const net = require('net');
const path = require('path');
const { startFakeSshServer } = require('./helpers/fake-ssh-server');

const FIXTURE_DIR = path.join(__dirname, '..', '..', 'docker', 'test-ssh');
const COMPOSE_FILE = path.join(FIXTURE_DIR, 'docker-compose.yml');
const SSH_PORT = 2222;

function envIsSet(name) {
  return process.env[name] !== undefined && process.env[name] !== '';
}

function hasDocker() {
  try {
    execSync('docker info', { stdio: 'ignore' });
    return true;
  } catch (_) {
    return false;
  }
}

function hasDockerCompose() {
  // `docker compose` (v2 plugin) or `docker-compose` (v1 standalone)
  try {
    execSync('docker compose version', { stdio: 'ignore' });
    return 'docker compose';
  } catch (_) {}
  try {
    execSync('docker-compose --version', { stdio: 'ignore' });
    return 'docker-compose';
  } catch (_) {}
  return null;
}

// Waits for the SSH greeting and not only for the port: Docker opens the port
// at once, while sshd first has to create its keys.
async function waitForSshServer(port, host, timeoutMs) {
  const greets = () => new Promise((resolve) => {
    const sock = net.createConnection({ port, host });
    const done = (result) => { sock.destroy(); resolve(result); };
    sock.once('data', (data) => done(data.toString('utf8').startsWith('SSH-')));
    sock.once('error', () => done(false));
    sock.once('close', () => done(false));
    sock.setTimeout(2000, () => done(false));
  });
  const deadline = Date.now() + timeoutMs;
  while (!await greets()) {
    if (Date.now() > deadline) throw new Error(`No SSH server on ${host}:${port} after ${timeoutMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

async function bootFixture() {
  const compose = hasDockerCompose();
  if (!compose) throw new Error('Neither `docker compose` nor `docker-compose` is installed');

  // Build + up. -d runs detached. --build ensures Dockerfile changes
  // are picked up (cheap on a no-op rebuild thanks to BuildKit cache).
  process.env._SSHIFT_TEST_FIXTURE_STARTED = '1';
  execSync(`${compose} -f ${COMPOSE_FILE} up -d --build`, {
    stdio: 'inherit'
  });

  await waitForSshServer(SSH_PORT, '127.0.0.1', 30000);
}

async function teardownFixture() {
  // Only tear down if WE started it. The presence of the marker env
  // var `_SSHIFT_TEST_FIXTURE_STARTED` indicates we did.
  if (!envIsSet('_SSHIFT_TEST_FIXTURE_STARTED')) return;
  const compose = hasDockerCompose();
  if (!compose) return;
  try {
    execSync(`${compose} -f ${COMPOSE_FILE} down -v`, { stdio: 'inherit' });
  } catch (err) {
    console.warn('[globalTeardown] Failed to tear down test SSH fixture:', err.message);
  }
}

function useTarget(port) {
  process.env.TEST_USER = 'testuser';
  process.env.TEST_PASS = 'testpass';
  process.env.TEST_HOST = '127.0.0.1';
  process.env.TEST_PORT = String(port);
}

async function useBuiltInServer() {
  // globalTeardown runs in the same process and stops it.
  globalThis.__builtInSshServer = await startFakeSshServer({ echo: true });
  useTarget(globalThis.__builtInSshServer.port);
  console.log(`[globalSetup] Using the built-in SSH server on port ${process.env.TEST_PORT}`);
}

async function globalSetup() {
  // Case 1: caller opts out entirely.
  if (process.env.SKIP_SSH_TESTS === 'true') {
    console.log('[globalSetup] SKIP_SSH_TESTS=true — SSH credential tests will be skipped');
    return;
  }

  // Case 2: caller supplied external SSH target. Use as-is.
  if (envIsSet('TEST_USER') && envIsSet('TEST_PASS')) {
    console.log('[globalSetup] Using external SSH target:',
      process.env.TEST_HOST || 'localhost', ':', process.env.TEST_PORT || '22',
      'as', process.env.TEST_USER);
    return;
  }

  // Case 3: try Docker.
  if (!hasDocker()) {
    console.log('[globalSetup] Docker not available.');
    await useBuiltInServer();
    return;
  }

  try {
    console.log('[globalSetup] Booting test SSH fixture (docker/test-ssh)...');
    await bootFixture();
    useTarget(SSH_PORT);
    console.log(`[globalSetup] SSH fixture ready at ${process.env.TEST_HOST}:${process.env.TEST_PORT} as ${process.env.TEST_USER}`);
  } catch (err) {
    console.warn('[globalSetup] Failed to boot SSH fixture:', err.message);
    await useBuiltInServer();
  }
}

module.exports = globalSetup;
module.exports.teardown = teardownFixture;
module.exports._internal = { bootFixture, teardownFixture, waitForSshServer };
