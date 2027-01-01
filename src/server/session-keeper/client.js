/**
 * The server's side of the session keeper (see keeper.js).
 *
 * `createClient()` gives what ssh-manager uses of an ssh2 `Client`, only that
 * the connection lives in the keeper. `attach()` gives the sessions that an
 * earlier server left there. `stopKeepers()` is for `sshift --stop`.
 */
const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { PROTOCOL, send, receive } = require('./channel');
const { keeperFile, tabsFile, readJson } = require('./state');
const { version: VERSION } = require('../../../package.json');

const START_TIMEOUT_MS = 15000;
const ANSWER_TIMEOUT_MS = 15000;
const BUSY_TIMEOUT_MS = 10000;
const RETRY_START_MS = 60000;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const toError = ({ message, level, code }) => Object.assign(new Error(message), { level, code });

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/** The part of an ssh2 channel that ssh-manager uses. */
class KeeperStream extends EventEmitter {
  constructor(client) {
    super();
    this.client = client;
    this.stderr = new EventEmitter(); // the keeper already mixes it in
    this.full = false;
  }

  /** @returns {boolean} False if the data was not taken: wait for `drain`. */
  write(data) {
    if (this.full) return false;
    this.client.tell({ t: 'input', data: String(data) });
    return true;
  }

  setWindow(rows, cols) { this.client.tell({ t: 'resize', rows, cols }); }
  end() { this.client.end(); }
  destroy() { this.client.end(); }
}

/** The part of an ssh2 `Client` that ssh-manager uses. */
class KeeperClient extends EventEmitter {
  constructor(link, info, id = crypto.randomUUID()) {
    super();
    this.link = link;
    this.info = info;
    this.id = id;
    this.stream = null;
    this.held = null; // messages that wait for release()
    link.clients.set(id, this);
  }

  tell(message) { this.link.tell({ ...message, id: this.id }); }
  connect(config) { this.tell({ t: 'connect', info: this.info, config }); }
  end() { this.tell({ t: 'close' }); }

  shell(window, callback) {
    this.onShell = callback;
    this.tell({ t: 'shell', window });
  }

  /** The session picked up by attach() has its listeners now. */
  release() {
    const held = this.held || [];
    this.held = null;
    for (const message of held) this.receive(message);
  }

  receive(message) {
    if (this.held) return this.held.push(message);
    const { stream } = this;
    switch (message.t) {
      case 'ready': this.emit('ready'); break;
      case 'prompts':
        this.emit('keyboard-interactive', message.name, message.instructions, message.lang, message.prompts,
          (answers) => this.tell({ t: 'answers', answers }));
        break;
      case 'shell':
        if (message.error) return this.onShell(toError(message.error));
        this.stream = new KeeperStream(this);
        this.onShell(undefined, this.stream);
        break;
      case 'data': stream.emit('data', message.data); break;
      case 'full': stream.full = true; break;
      case 'drain':
        stream.full = false;
        stream.emit('drain');
        break;
      case 'exit': stream.emit('exit', message.code, message.signal); break;
      case 'stream-error': stream.emit('error', toError(message.error)); break;
      case 'stream-close': this.closeStream(); break;
      case 'error': this.emit('error', toError(message.error)); break;
      case 'closed':
        this.link.clients.delete(this.id);
        this.closeStream();
        this.emit('close');
        break;
      case 'lost': this.emit('lost'); break;
    }
  }

  closeStream() {
    if (!this.stream || this.stream.closed) return;
    this.stream.closed = true;
    this.stream.emit('close');
  }
}

/** Connection to one running keeper. */
class KeeperLink {
  constructor(socket) {
    this.socket = socket;
    this.clients = new Map();
    this.version = null;
  }

  tell(message) { send(this.socket, message); }
  get open() { return !this.socket.destroyed && this.socket.writable; }

  onMessage(message) {
    const client = this.clients.get(message.id);
    if (client) client.receive(message);
  }

  // The keeper crashed or was ended by somebody.
  lost() {
    const clients = [...this.clients.values()];
    this.clients.clear();
    for (const client of clients) client.receive({ t: 'lost' });
  }
}

/**
 * Command that starts the keeper so that it outlives this server.
 *
 * systemd ends every process of a service when it restarts the service, so
 * there the keeper needs a scope of its own. For a system service only root
 * can create one; for other users the installer sets `KillMode=process`.
 */
function startCommand(args, { platform = process.platform, uid = process.getuid && process.getuid(), cgroup, dev } = {}) {
  const plain = [process.execPath, args];
  if (platform !== 'linux' || dev) return plain;
  if (cgroup === undefined) {
    try { cgroup = fs.readFileSync('/proc/self/cgroup', 'utf8'); } catch (_) { return plain; }
  }
  const units = cgroup.split('\n').flatMap((line) => {
    const group = line.split(':').slice(2).join(':');
    const unit = group.split('/').filter((part) => /\.(service|scope)$/.test(part)).pop();
    return unit ? [{ unit, group }] : [];
  });
  const service = units.find(({ unit }) => unit.endsWith('.service'));
  if (!service) return plain;
  const isUserService = /\/user@\d+\.service\//.test(service.group);
  if (!isUserService && uid !== 0) return plain;
  return ['systemd-run', [...(isUserService ? ['--user'] : []), '--scope', '--collect', '--quiet', process.execPath, ...args]];
}

function connect(address) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(address);
    socket.once('error', reject);
    socket.once('connect', () => {
      socket.removeListener('error', reject);
      socket.on('error', () => {}); // followed by `close`
      resolve(socket);
    });
  });
}

async function waitForEnd(pid) {
  for (const end = Date.now() + 5000; isAlive(pid) && Date.now() < end;) await wait(50);
}

// Ends a keeper, also one of another version, and waits until it is gone.
async function stopKeeper({ address, token, pid }) {
  let socket;
  try {
    socket = await connect(address);
  } catch (_) {
    return; // not running any more
  }
  // It answers on its address, so this PID is really the keeper.
  send(socket, { t: 'stop', token });
  await waitForEnd(pid);
  socket.destroy();
  if (isAlive(pid)) try { process.kill(pid, 'SIGKILL'); } catch (_) { /* just ended */ }
}

class SessionKeeperClient {
  constructor({ dataDir, port, dev = false, script = path.join(__dirname, 'keeper.js'), spawnProcess = spawn, commandOptions = {} }) {
    this.dataDir = dataDir;
    this.port = port;
    this.dev = dev;
    this.script = script;
    this.spawnProcess = spawnProcess;
    this.commandOptions = commandOptions;
    this.file = keeperFile(dataDir, port);
    this.link = null;
    this.starting = null;
    this.failedAt = 0;
  }

  /**
   * Picks up what an earlier server left.
   * @returns {{sessions: Array, ended: string[]}} Call release() on the `conn`
   *   of every session once its listeners are in place.
   */
  async attach() {
    const state = readJson(this.file);
    if (!state) return { sessions: [], ended: [] };
    if (state.address) {
      try {
        const found = await this.open(state);
        if (found) return found;
      } catch (err) {
        console.warn('[KEEPER] The sessions of the previous server are gone:', err.message);
      }
    }
    // A keeper that ended by itself leaves the ids of the ended sessions.
    return { sessions: [], ended: (readJson(this.file) || {}).ended || [] };
  }

  // Connects to a running keeper. The previous server may need a moment to exit.
  async open(state) {
    for (const end = Date.now() + BUSY_TIMEOUT_MS; ; await wait(200)) {
      const result = await this.hello(state);
      if (!result.refused) return result;
      if (result.refused === 'protocol') {
        console.warn('[KEEPER] The session keeper is of another version. Its sessions connect again.');
        await stopKeeper(state);
        return null;
      }
      if (result.refused !== 'busy' || Date.now() > end) throw new Error(`refused (${result.refused})`);
    }
  }

  async hello(state) {
    const socket = await connect(state.address);
    const link = new KeeperLink(socket);
    return new Promise((resolve, reject) => {
      const sessions = [];
      let done = false;
      const settle = (action, value) => {
        done = true;
        clearTimeout(timeout);
        action(value);
      };
      const timeout = setTimeout(() => {
        settle(reject, new Error('no answer'));
        socket.destroy();
      }, ANSWER_TIMEOUT_MS);
      socket.on('close', () => {
        if (!done) settle(reject, new Error('closed'));
        if (this.link === link) this.link = null;
        link.lost();
      });
      receive(socket, (message) => {
        if (done) return link.onMessage(message);
        if (message.t === 'refused') return settle(resolve, { refused: message.reason });
        if (message.t === 'session') {
          const conn = new KeeperClient(link, message.info, message.id);
          conn.stream = new KeeperStream(conn);
          conn.held = [];
          const { info, cols, rows, screen } = message;
          sessions.push({ conn, stream: conn.stream, info, cols, rows, screen });
        } else if (message.t === 'welcome') {
          link.version = message.version;
          this.link = link;
          settle(resolve, { sessions, ended: message.ended });
        } else {
          link.onMessage(message); // output of a session already listed
        }
      });
      send(socket, { t: 'hello', protocol: PROTOCOL, token: state.token, pid: process.pid });
    });
  }

  /**
   * A new SSH connection in the keeper, which is started if necessary.
   * @param {Object} info What a later server needs to know about the session.
   *   Never logins.
   */
  async createClient(info) {
    return new KeeperClient(await this.getLink(), info);
  }

  async getLink() {
    if (this.starting) return this.starting;
    if (this.link && this.link.open && (this.link.version === VERSION || this.link.clients.size)) return this.link;
    if (Date.now() - this.failedAt < RETRY_START_MS) throw new Error('it did not start a moment ago');
    this.starting = this.start();
    try {
      return await this.starting;
    } catch (err) {
      this.failedAt = Date.now();
      throw err;
    } finally {
      this.starting = null;
    }
  }

  async start() {
    const old = readJson(this.file);
    if (old && old.address) {
      // From before an update and without sessions, or left alone by mistake.
      this.link = null;
      await stopKeeper(old);
    }
    const startId = crypto.randomUUID();
    const args = [this.script, this.file, String(this.port), startId, this.dev ? 'dev' : ''];
    const [command, commandArgs] = startCommand(args, { dev: this.dev, ...this.commandOptions });
    let state = await this.launch(command, commandArgs, startId);
    if (!state && command !== process.execPath) {
      console.warn(`[KEEPER] ${command} failed. Sessions may end when systemd restarts sshift.`);
      state = await this.launch(process.execPath, args, startId);
    }
    if (!state) throw new Error('it did not start');
    await this.open(state);
    if (!this.link) throw new Error('it ended at once');
    return this.link;
  }

  // Returns the state that the new keeper writes when it can be reached.
  async launch(command, args, startId) {
    let failed = false;
    const child = this.spawnProcess(command, args, { cwd: this.dataDir, detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => { failed = true; });
    child.on('exit', () => { failed = true; });
    child.unref();
    for (const end = Date.now() + START_TIMEOUT_MS; !failed && Date.now() < end; await wait(25)) {
      const state = readJson(this.file);
      if (state && state.startId === startId) return state;
    }
    return null;
  }
}

/**
 * Ends the sessions of a stopped server: its keeper and its list of tabs.
 * Leaves other servers alone that use the same data folder.
 * @param {number|null} serverPid PID of the server that was just stopped
 */
async function stopKeepers({ dataDir, dev, serverPid = null }) {
  let names = [];
  try { names = fs.readdirSync(dataDir); } catch (_) { /* no data folder yet */ }
  const isOurs = (state) => !!state && ((serverPid && state.serverPid === serverPid) ||
    (!!state.dev === dev && !isAlive(state.serverPid)));
  let stopped = 0;
  for (const name of names) {
    const [, kind, port] = name.match(/^(session-keeper|open-tabs)-(\d+)\.json$/) || [];
    if (!kind) continue;
    const file = (kind === 'open-tabs' ? tabsFile : keeperFile)(dataDir, port);
    const state = readJson(file);
    if (!isOurs(state)) continue;
    if (state.address) {
      await stopKeeper(state);
      stopped++;
    } else if (state.pid) {
      await waitForEnd(state.pid); // it had no sessions left and is ending by itself
    }
    fs.rmSync(file, { force: true });
  }
  return stopped;
}

module.exports = { SessionKeeperClient, startCommand, stopKeepers, isAlive };
