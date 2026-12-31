/**
 * A real Android phone for tests, with Chrome and its on-screen keyboard: the
 * Android emulator, without a window. Needs Linux with KVM.
 *
 * What is missing of the Android SDK is downloaded once (2 GB) to the usual
 * folder, `~/Android/Sdk` or $ANDROID_HOME. The phone itself lives in a
 * temporary folder there and starts empty every time.
 */
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { promisify } = require('util');
const { pipeline } = require('stream/promises');
const { Readable } = require('stream');
const { spawn } = require('child_process');
const execFile = promisify(require('child_process').execFile);

const SDK = process.env.ANDROID_HOME || path.join(os.homedir(), 'Android', 'Sdk');
const IMAGE = 'system-images/android-35/google_apis/x86_64';
const REPOSITORY = 'https://dl.google.com/android/repository';
const PACKAGES = [
  { folder: 'platform-tools', file: 'platform-tools_r37.0.3-linux.zip', sha1: 'e1579b288a7ae4e9bc28dedec6a154d78b3c04ed' },
  { folder: 'emulator', file: 'emulator-linux_x64-16970787.zip', sha1: '5f7314368fc6c05c937f6991bb4106214dc389e7' },
  { folder: IMAGE, file: 'sys-img/google_apis/x86_64-35_r09.zip', sha1: '0103e6dab21290c4b9d16550a3ce99476f884eef' }
];

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Apps that only take memory from a phone with 2 GB.
const UNUSED_APPS = [
  'com.google.android.googlequicksearchbox', 'com.google.android.gm', 'com.google.android.youtube',
  'com.google.android.apps.youtube.music', 'com.google.android.apps.photos', 'com.google.android.apps.maps',
  'com.google.android.apps.messaging', 'com.google.android.apps.docs', 'com.google.android.calendar',
  'com.google.android.gms'
];

/** Why this computer can't run the emulator, or null if it can. */
function emulatorProblem() {
  if (process.platform !== 'linux' || process.arch !== 'x64') return 'needs Linux on x86-64';
  try {
    fs.accessSync('/dev/kvm', fs.constants.R_OK | fs.constants.W_OK);
    return null;
  } catch (_) {
    return 'needs KVM (/dev/kvm)';
  }
}

async function installSdk() {
  for (const { folder, file, sha1 } of PACKAGES) {
    const target = path.join(SDK, folder);
    if (fs.existsSync(target)) continue;
    console.log(`Downloading ${file} to ${SDK}`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const work = fs.mkdtempSync(path.join(path.dirname(target), '.download-'));
    try {
      const zip = path.join(work, 'package.zip');
      const response = await fetch(`${REPOSITORY}/${file}`);
      if (!response.ok) throw new Error(`${file}: HTTP ${response.status}`);
      const hash = crypto.createHash('sha1');
      await pipeline(Readable.fromWeb(response.body), async function* (chunks) {
        for await (const chunk of chunks) { hash.update(chunk); yield chunk; }
      }, fs.createWriteStream(zip));
      if (hash.digest('hex') !== sha1) throw new Error(`${file}: wrong checksum`);
      await execFile('unzip', ['-q', zip, '-d', path.join(work, 'content')], { maxBuffer: 1 << 26 });
      // Every package is one folder inside its zip.
      const [name] = fs.readdirSync(path.join(work, 'content'));
      fs.renameSync(path.join(work, 'content', name), target);
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }
  // The emulator only takes a folder for an SDK that has this one.
  fs.mkdirSync(path.join(SDK, 'platforms'), { recursive: true });
}

// The emulator needs two ports in a row, the first one even.
async function freePortPair(first = 5580) {
  const free = (port) => new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
  for (let port = first; port < 5680; port += 2) {
    if (await free(port) && await free(port + 1)) return port;
  }
  throw new Error('No free ports for the Android emulator');
}

// Of tests that were killed.
function removeAbandonedPhones() {
  for (const name of fs.readdirSync(SDK)) {
    const [, pid] = name.match(/^\.sshift-phone-(\d+)$/) || [];
    if (pid && !fs.existsSync(`/proc/${pid}`)) fs.rmSync(path.join(SDK, name), { recursive: true, force: true });
  }
}

async function startEmulator() {
  await installSdk();
  removeAbandonedPhones();
  const home = path.join(SDK, `.sshift-phone-${process.pid}`); // often too big for /tmp
  fs.mkdirSync(home);
  const avd = path.join(home, 'phone.avd');
  fs.mkdirSync(avd);
  fs.writeFileSync(path.join(home, 'phone.ini'), `avd.ini.encoding=UTF-8\npath=${avd}\ntarget=android-35\n`);
  fs.writeFileSync(path.join(avd, 'config.ini'), Object.entries({
    'avd.ini.encoding': 'UTF-8',
    'AvdId': 'phone',
    'PlayStore.enabled': 'false',
    'abi.type': 'x86_64',
    'tag.id': 'google_apis',
    'image.sysdir.1': `${IMAGE}/`,
    'hw.cpu.arch': 'x86_64',
    'hw.cpu.ncore': '4',
    'hw.ramSize': '2048',
    'disk.dataPartition.size': '4G',
    'hw.lcd.width': '720',
    'hw.lcd.height': '1560',
    'hw.lcd.density': '280',
    'hw.keyboard': 'no', // so the one on the screen shows
    'hw.gpu.enabled': 'yes',
    'hw.gpu.mode': 'swiftshader_indirect'
  }).map((entry) => entry.join('=')).join('\n'));

  // An adb server of our own, so nobody else's phones or emulators are touched.
  const port = await freePortPair();
  const adbPort = await freePortPair(port + 2);
  const env = {
    ...process.env, ANDROID_HOME: SDK, ANDROID_SDK_ROOT: SDK, ANDROID_AVD_HOME: home,
    ANDROID_USER_HOME: home, ANDROID_EMULATOR_HOME: home, ANDROID_ADB_SERVER_PORT: String(adbPort)
  };
  const adbProgram = path.join(SDK, 'platform-tools', 'adb');
  const adbServer = spawn(adbProgram, ['-P', String(adbPort), 'nodaemon', 'server'], { env, stdio: 'ignore' });
  const adb = async (...args) => (await execFile(adbProgram,
    ['-s', `emulator-${port}`, ...args], { env, maxBuffer: 1 << 26, timeout: 60000, encoding: args[0] === 'exec-out' ? 'buffer' : 'utf8' })).stdout;

  let log = '';
  const child = spawn(path.join(SDK, 'emulator', 'emulator'), [
    '-avd', 'phone', '-port', String(port), '-no-window', '-no-audio', '-no-boot-anim', '-no-snapshot',
    '-no-metrics', '-gpu', 'swiftshader_indirect', '-accel', 'on'
  ], { env });
  child.stdout.on('data', (data) => { log += data; });
  child.stderr.on('data', (data) => { log += data; });
  child.on('error', (err) => { log += err; });
  const ended = new Promise((resolve) => child.once('close', resolve));

  const stop = async () => {
    await adb('emu', 'kill').catch(() => {});
    const late = setTimeout(() => child.kill('SIGKILL'), 20000);
    await ended;
    clearTimeout(late);
    adbServer.kill();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  };

  // Share of the phone's processors in use, over three seconds.
  const load = async () => {
    const read = async () => (await adb('shell', 'head -1 /proc/stat')).trim().split(/\s+/).slice(1).map(Number);
    const before = await read();
    await wait(3000);
    const spent = (await read()).map((ticks, i) => ticks - before[i]);
    return 1 - (spent[3] + spent[4]) / spent.reduce((sum, ticks) => sum + ticks, 0);
  };

  try {
    const deadline = Date.now() + 420000;
    while ((await adb('shell', 'getprop', 'sys.boot_completed').catch(() => '')).trim() !== '1') {
      if (child.exitCode !== null || Date.now() > deadline) throw new Error(`The Android emulator did not start:\n${log}`);
      await wait(1000);
    }
    // Nothing may cover the page: no "isn't responding", no notifications.
    await adb('shell', 'settings put global hide_error_dialogs 1; settings put global heads_up_notifications_enabled 0');
    await adb('shell', UNUSED_APPS.map((name) => `pm disable-user ${name}`).join('; '));
    // Android says it has started long before it is done. Until then touches
    // get lost and even adb loses it for a moment.
    for (let calm = 0; calm < 3;) {
      if (Date.now() > deadline) throw new Error('The Android emulator stays busy');
      calm = await load().catch(() => 1) < 0.4 ? calm + 1 : 0;
    }
  } catch (err) {
    await stop();
    throw err;
  }
  return { adb, stop };
}

module.exports = { startEmulator, emulatorProblem };
