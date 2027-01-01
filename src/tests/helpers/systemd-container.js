/**
 * A throwaway container with systemd and the npm package of this checkout
 * installed, to test sshift as a system service.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, execFileSync } = require('child_process');
const { promisify } = require('util');

const ROOT = path.join(__dirname, '..', '..', '..');
const IMAGE = 'sshift-test-systemd';
// run-all.js gives every run its own folder; its name tells the runs apart.
const containerName = () => `${IMAGE}-${path.basename(process.env.PUPPETEER_TMP_DIR || String(process.pid))}`;

const run = async (command, args, options) =>
  (await promisify(execFile)(command, args, { maxBuffer: 1e8, ...options })).stdout;
const docker = (...args) => run('docker', args);

/** Why this computer can't run the tests, or null. */
function systemdProblem() {
  if (process.platform !== 'linux') return 'needs Linux';
  try {
    execFileSync('docker', ['info'], { stdio: 'ignore' });
    return null;
  } catch (_) {
    return 'needs Docker';
  }
}

function removeSystemdContainer() {
  try { execFileSync('docker', ['rm', '-f', containerName()], { stdio: 'ignore' }); } catch (_) { /* no Docker */ }
}

/** @param {number[]} ports Ports in the container to reach from here */
async function startSystemdContainer(ports) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sshift-pack-'));
  const name = containerName();
  const exec = (script, user = 'root') => docker('exec', '-i', '-u', user, name, 'bash', '-lc', script);
  try {
    await docker('build', '-q', '-t', IMAGE, path.join(ROOT, 'docker', 'test-systemd'));
    await docker('run', '-d', '--rm', '--name', name, '--cgroupns=private', '--cap-add=SYS_ADMIN',
      '--security-opt', 'apparmor=unconfined', '--tmpfs', '/run', '--tmpfs', '/run/lock',
      ...ports.flatMap((port) => ['-p', `127.0.0.1::${port}`]), IMAGE);
    const [{ filename }] = JSON.parse(await run('npm', ['pack', '--json', '--pack-destination', folder], { cwd: ROOT }));
    await docker('cp', path.join(folder, filename), `${name}:/opt/sshift.tgz`);
    await exec('systemctl is-system-running --wait || true'); // also when a unit does not work in a container
    await exec('npm install -g --no-audit --no-fund /opt/sshift.tgz');
    const hostPorts = {};
    for (const port of ports) hostPorts[port] = Number((await docker('port', name, `${port}/tcp`)).trim().split(':').pop());
    return { exec, hostPorts, stop: removeSystemdContainer };
  } catch (err) {
    removeSystemdContainer();
    throw err;
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

module.exports = { startSystemdContainer, removeSystemdContainer, systemdProblem };
