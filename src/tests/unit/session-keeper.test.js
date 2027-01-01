/**
 * The session keeper holds the SSH connections while sshift restarts.
 * Here it runs inside the test, against a real SSH server.
 */
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { startFakeSshServer } = require('../helpers/fake-ssh-server');
const { SessionKeeper, WAIT_FOR_SERVER_MS } = require('../../server/session-keeper/keeper');
const { SessionKeeperClient, startCommand, stopKeepers, isAlive } = require('../../server/session-keeper/client');
const { keeperFile, tabsFile, readJson, writeJson } = require('../../server/session-keeper/state');
const { send, receive, PROTOCOL } = require('../../server/session-keeper/channel');

const PORT = 4321;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check) {
  for (const end = Date.now() + 10000; !check();) {
    if (Date.now() > end) throw new Error(`Timed out: ${check}`);
    await wait(10);
  }
}

let dir;
let ssh;
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshift-keeper-'));
  ssh = await startFakeSshServer();
});
afterEach(async () => {
  jest.useRealTimers();
  await stopKeepers({ dataDir: dir, dev: true, serverPid: process.pid });
  await ssh.stop();
  // Not the sync version: it doesn't try again while Windows still locks the folder.
  await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const newClient = (options) => new SessionKeeperClient({ dataDir: dir, port: PORT, dev: true, ...options });
const leave = (client) => client.link.socket.destroy(); // the server ends

async function openShell(client, user, sessionId = user) {
  const info = { sessionId, name: user, host: '127.0.0.1', port: ssh.port, username: user, scrollback: 1000, connectedAt: 1 };
  const conn = await client.createClient(info);
  const stream = await new Promise((resolve, reject) => {
    conn.on('error', reject);
    conn.on('ready', () => conn.shell({ term: 'xterm', cols: 80, rows: 24 }, (err, opened) => (err ? reject(err) : resolve(opened))));
    conn.connect({ host: '127.0.0.1', port: ssh.port, username: user, password: 'very-private' });
  });
  return { conn, stream, ...collect(stream) };
}

function collect(stream) {
  let text = '';
  stream.on('data', (data) => { text += data; });
  return { text: () => text };
}

describe('a real keeper process', () => {
  test('hands the sessions to the next server: screen, output in between, live output', async () => {
    const first = newClient();
    const shell = await openShell(first, 'alice');
    ssh.print('alice', 'before\r\n');
    await until(() => shell.text().includes('before'));
    leave(first);

    // A character that arrives in two halves, one of them in between.
    const euro = Buffer.from('€');
    ssh.session('alice').stream.write(Buffer.concat([Buffer.from('between '), euro.subarray(0, 1)]));
    await wait(100);
    const second = newClient();
    const { sessions, ended } = await second.attach();
    expect(ended).toEqual([]);
    expect(sessions.map(({ info, cols, rows }) => ({ id: info.sessionId, user: info.username, cols, rows }))).toEqual([{ id: 'alice', user: 'alice', cols: 80, rows: 24 }]);
    const [session] = sessions;
    ssh.session('alice').stream.write(Buffer.concat([euro.subarray(1), Buffer.from(' after')]));
    await wait(100); // held back until release()
    const live = collect(session.stream);
    session.conn.release();
    await until(() => live.text().includes('after'));
    expect(session.screen).toContain('before\r\nbetween');
    expect(live.text()).toBe('€ after');

    session.stream.write('typed');
    session.stream.setWindow(30, 100);
    await until(() => ssh.session('alice').received === 'typed' && ssh.session('alice').cols === 100);
    expect(ssh.logins).toEqual(['alice']);
  });

  test('loses and repeats nothing while a session prints a lot', async () => {
    const first = newClient();
    const shell = await openShell(first, 'alice');
    let count = 0;
    const timer = setInterval(() => {
      for (let i = 0; i < 20; i++) ssh.print('alice', `line-${++count};\r\n`);
    }, 1);
    try {
      await until(() => shell.text().includes('line-100;'));
      leave(first);
      const second = newClient();
      const [session] = (await second.attach()).sessions;
      const live = collect(session.stream);
      session.conn.release();
      await wait(200);
      clearInterval(timer);
      await until(() => live.text().includes(`line-${count};`));
      const numbers = (session.screen + live.text()).match(/line-\d+(?=;)/g).map((line) => Number(line.slice(5)));
      expect(numbers[numbers.length - 1]).toBe(count);
      numbers.forEach((number, i) => expect(number).toBe(numbers[0] + i));
      expect(live.text()).toContain('line-');
    } finally {
      clearInterval(timer);
    }
  });

  test('tells the next server which sessions ended, also if it ended with the last one', async () => {
    const first = newClient();
    await openShell(first, 'alice');
    await openShell(first, 'bob');
    leave(first);
    ssh.end('alice');
    await until(() => ssh.connections() === 1);
    const second = newClient();
    const found = await second.attach();
    expect(found.ended).toEqual(['alice']);
    expect(found.sessions.map(({ info }) => info.sessionId)).toEqual(['bob']);

    const { pid } = readJson(keeperFile(dir, PORT));
    leave(second);
    ssh.end('bob');
    await until(() => !isAlive(pid));
    expect(await newClient().attach()).toEqual({ sessions: [], ended: ['alice', 'bob'] });
  });

  test('refuses a second server and a wrong token, and writes no login to the disk', async () => {
    await openShell(newClient(), 'alice');
    const file = keeperFile(dir, PORT);
    const state = readJson(file);
    const answer = (token) => new Promise((resolve, reject) => {
      const socket = net.connect(state.address);
      socket.on('error', reject);
      receive(socket, resolve);
      send(socket, { t: 'hello', protocol: PROTOCOL, token, pid: 1 });
    });
    expect(await answer(state.token)).toEqual({ t: 'refused', reason: 'busy' });
    expect(await answer('wrong')).toEqual({ t: 'refused', reason: 'token' });
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      if (!fs.statSync(full).isFile()) continue;
      expect(fs.readFileSync(full, 'utf8')).not.toContain('very-private');
      if (process.platform !== 'win32') expect(fs.statSync(full).mode & 0o777).toBe(0o600);
    }
  });

  test('a keeper that speaks another protocol is ended', async () => {
    await openShell(newClient(), 'alice').then(({ conn }) => conn.link.socket.destroy());
    const { pid } = readJson(keeperFile(dir, PORT));
    jest.resetModules();
    jest.doMock('../../server/session-keeper/channel', () => ({ ...jest.requireActual('../../server/session-keeper/channel'), PROTOCOL: PROTOCOL + 1 }));
    const { SessionKeeperClient: NewerClient } = require('../../server/session-keeper/client');
    jest.dontMock('../../server/session-keeper/channel');
    const client = new NewerClient({ dataDir: dir, port: PORT, dev: true });
    expect(await client.attach()).toEqual({ sessions: [], ended: [] });
    expect(isAlive(pid)).toBe(false);
  });

  test('a session whose keeper dies is lost, not closed', async () => {
    const { conn, stream } = await openShell(newClient(), 'alice');
    const events = [];
    for (const name of ['lost', 'close', 'error']) conn.on(name, () => events.push(name));
    stream.on('close', () => events.push('stream close'));
    process.kill(readJson(keeperFile(dir, PORT)).pid, 'SIGKILL');
    await until(() => events.length);
    expect(events).toEqual(['lost']);
  });

  test('ssh2 works without its native modules, as on Windows', async () => {
    const preload = path.join(dir, 'no-native.js');
    fs.writeFileSync(preload, "process.dlopen = () => { throw new Error('off'); };");
    const client = newClient({ spawnProcess: (command, args, options) => spawn(command, ['-r', preload, ...args], options) });
    const shell = await openShell(client, 'alice');
    await until(() => shell.text().includes('alice$'));
  });

  // Windows locks the data folder as long as the keeper runs.
  test('`--stop` also waits for a keeper that is ending by itself', async () => {
    const client = newClient();
    const { stream } = await openShell(client, 'alice');
    const { pid } = readJson(keeperFile(dir, PORT));
    const closed = new Promise((resolve) => stream.on('close', resolve));
    ssh.end('alice');
    await closed;
    leave(client);
    await until(() => !readJson(keeperFile(dir, PORT)).address);
    await stopKeepers({ dataDir: dir, dev: true, serverPid: process.pid });
    expect(isAlive(pid)).toBe(false);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  test('`--stop` leaves the keeper of another running server alone', async () => {
    await openShell(newClient(), 'alice');
    const other = { dev: true, serverPid: process.ppid, tabs: [] };
    writeJson(tabsFile(dir, PORT + 1), other);
    writeJson(tabsFile(dir, PORT), { dev: true, serverPid: process.pid, tabs: [] });
    expect(await stopKeepers({ dataDir: dir, dev: true, serverPid: process.pid })).toBe(1);
    await until(() => ssh.connections() === 0);
    expect(fs.readdirSync(dir)).toEqual([path.basename(tabsFile(dir, PORT + 1))]);
  });
});

describe('without a server', () => {
  test('it waits 15 minutes with sessions and not at all without', () => {
    jest.useFakeTimers();
    const onExit = jest.fn();
    const keeper = new SessionKeeper({ token: 'x', onExit });
    const entry = { id: 1, info: { sessionId: 's' }, conn: { end: jest.fn(), destroy() {} }, stream: { end() {}, resume() {}, pause() {} }, terminal: null };
    keeper.server = { destroyed: true };
    clearTimeout(keeper.timer);
    keeper.connections.set(1, entry);
    keeper.serverLeft();
    expect(WAIT_FOR_SERVER_MS).toBe(15 * 60 * 1000);
    jest.advanceTimersByTime(WAIT_FOR_SERVER_MS - 1);
    expect(onExit).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(entry.conn.end).toHaveBeenCalled();
    expect(onExit).toHaveBeenCalledWith([]); // not ended by anybody: the tab may connect again

    const unused = new SessionKeeper({ token: 'x', onExit: onExit.mockClear() });
    unused.server = { destroyed: true };
    unused.serverLeft();
    expect(onExit).toHaveBeenCalledTimes(1);
  });
});

describe('starting the keeper', () => {
  const args = ['keeper.js'];
  const inSystemService = '0::/system.slice/sshift.service\n';
  const inUserService = '0::/user.slice/user-1000.slice/user@1000.service/app.slice/sshift.service\n';
  const command = (options) => {
    const [program, rest] = startCommand(args, { platform: 'linux', uid: 1000, ...options });
    return [path.basename(program), ...rest].join(' ').replace(process.execPath, 'node');
  };
  const plain = [path.basename(process.execPath), ...args].join(' ');

  test('leaves the systemd service, whose processes systemd ends', () => {
    expect(command({ uid: 0, cgroup: inSystemService })).toBe('systemd-run --scope --collect --quiet node keeper.js');
    expect(command({ cgroup: inUserService })).toBe('systemd-run --user --scope --collect --quiet node keeper.js');
  });

  test('is a plain process everywhere else', () => {
    expect(command({ cgroup: inSystemService })).toBe(plain); // not root: KillMode=process
    expect(command({ uid: 0, cgroup: '0::/user.slice/user-0.slice/session-1.scope\n' })).toBe(plain);
    expect(command({ uid: 0, cgroup: inSystemService, dev: true })).toBe(plain);
    expect(command({ uid: 0, cgroup: inSystemService, platform: 'darwin' })).toBe(plain);
  });

  test('falls back to a plain process if systemd-run fails', async () => {
    const started = [];
    const client = newClient({
      dev: false,
      commandOptions: { platform: 'linux', uid: 0, cgroup: inSystemService },
      spawnProcess(program, programArgs, options) {
        started.push(program);
        return program === 'systemd-run' ? spawn(process.execPath, ['-e', 'process.exit(1)'], options) : spawn(program, programArgs, options);
      }
    });
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    await openShell(client, 'alice');
    expect(started).toEqual(['systemd-run', process.execPath]);
    await stopKeepers({ dataDir: dir, dev: false, serverPid: process.pid });
  });

  test('says so when it can not start, and does not try again at once', async () => {
    const spawnProcess = jest.fn(() => spawn(process.execPath, ['-e', 'process.exit(1)']));
    const client = newClient({ spawnProcess });
    await expect(client.createClient({})).rejects.toThrow('did not start');
    await expect(client.createClient({})).rejects.toThrow('did not start');
    expect(spawnProcess).toHaveBeenCalledTimes(1);
  });
});
