/**
 * The session keeper: a small background process that holds the SSH
 * connections, so they outlive a restart or an update of sshift.
 *
 * The web server starts it with the first SSH connection and talks to it over
 * a local socket (see client.js). While no server is connected the keeper goes
 * on reading what the sessions print; the next server gets the screen with its
 * scrollback and everything that comes after it. Without a server it waits 15
 * minutes, and not at all once the last session has ended.
 *
 * Logins stay in the memory of this process. They are never logged or saved.
 *
 *   node keeper.js <state file> <port> <start id> [dev]
 */

// Polyfill: util.isDate was removed in Node.js 24+ but ssh2 still depends on it
const util = require('util');
if (typeof util.isDate !== 'function') util.isDate = (d) => d instanceof Date;

const isProgram = require.main === module;
if (isProgram && process.platform === 'win32') {
  // Windows locks the file of a loaded native module, and npm could then not
  // replace the package. Without them ssh2 uses its JavaScript version.
  process.dlopen = () => { throw new Error('Native modules are off in the session keeper'); };
}

// Everything is loaded now: an update replaces the files of a running keeper.
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { StringDecoder } = require('string_decoder');
const { Client } = require('ssh2');
const { createHeadlessTerminal } = require('../utils/headless-terminal');
const { PROTOCOL, send, receive } = require('./channel');
const { readJson, writeJson } = require('./state');
const { version: VERSION } = require('../../../package.json');

const WAIT_FOR_SERVER_MS = 15 * 60 * 1000;
const WAIT_FOR_FIRST_SERVER_MS = 30 * 1000;
// Stop reading from a session that prints faster than its terminal can follow.
const MAX_UNREAD = 4 * 1024 * 1024;
const MAX_ENDED = 1000;
const HELLO_LIMIT = 64 * 1024;

const sameToken = (a, b) => {
  const hash = (text) => crypto.createHash('sha256').update(String(text)).digest();
  return crypto.timingSafeEqual(hash(a), hash(b));
};

const describeError = (err) => ({ message: err.message, level: err.level, code: err.code });

// The serialize addon leaves these two out. A program that set them before the
// restart relies on them afterwards.
function serialize({ terminal, serializeAddon }) {
  let state = serializeAddon.serialize();
  try {
    const core = terminal._core;
    const buffer = core.buffer;
    if (buffer.scrollTop !== 0 || buffer.scrollBottom !== terminal.rows - 1) {
      // Setting the region moves the cursor, so put it back.
      state += `\x1b[${buffer.scrollTop + 1};${buffer.scrollBottom + 1}r\x1b[${buffer.y + 1};${Math.min(buffer.x, terminal.cols - 1) + 1}H`;
    }
    if (core.coreService.isCursorHidden) state += '\x1b[?25l';
  } catch (_) { /* another xterm version: without them */ }
  return state;
}

class SessionKeeper {
  /**
   * @param {string} options.token What a server must present
   * @param {Function} options.onServer Called with the PID of the server, or null
   * @param {Function} options.onExit Called once, when the keeper is finished
   */
  constructor({ token, onServer = () => {}, onExit, waitMs = WAIT_FOR_SERVER_MS, firstWaitMs = WAIT_FOR_FIRST_SERVER_MS }) {
    this.token = token;
    this.onServer = onServer;
    this.onExit = onExit;
    this.waitMs = waitMs;
    this.server = null; // socket of the connected server
    this.connections = new Map(); // connection id -> entry
    this.ended = new Set(); // ids of sessions that are over
    this.finished = false;
    this.timer = setTimeout(() => this.finish(), firstWaitMs);
  }

  /** A program connected to the local socket. */
  accept(socket) {
    let known = false;
    socket.on('error', () => {});
    const timeout = setTimeout(() => { if (!known) socket.destroy(); }, 5000);
    socket.on('close', () => {
      clearTimeout(timeout);
      if (this.server === socket) this.serverLeft();
    });
    receive(socket, (message) => {
      if (this.server === socket) return this.onMessage(message);
      const refuse = (reason) => { send(socket, { t: 'refused', reason }); socket.end(); };
      if (!sameToken(message.token, this.token)) return refuse('token');
      known = true;
      if (message.t === 'stop') {
        this.finish();
      } else if (message.t === 'hello') {
        if (message.protocol !== PROTOCOL) return refuse('protocol');
        if (this.server) return refuse('busy');
        this.serverCame(socket, message.pid);
      }
    }, () => (known ? Infinity : HELLO_LIMIT));
  }

  serverCame(socket, pid) {
    clearTimeout(this.timer);
    this.server = socket;
    this.onServer(pid);
    socket.on('drain', () => this.serverReads());
    const sessions = [...this.connections.values()].filter((entry) => entry.stream);
    let waiting = sessions.length;
    const welcome = () => this.toServer({ t: 'welcome', version: VERSION, ended: [...this.ended] });
    if (!waiting) return welcome();
    for (const entry of sessions) {
      // The callback runs when everything printed until now is on the screen.
      // What arrives in the meantime follows after the snapshot.
      entry.later = [];
      entry.terminal.write('', () => {
        if (this.server !== socket) return;
        if (this.connections.get(entry.id) === entry) {
          const { cols, rows } = entry.terminal;
          this.toServer({ t: 'session', id: entry.id, info: entry.info, cols, rows, screen: serialize(entry) });
          const later = entry.later;
          entry.later = null;
          for (const text of later) this.toServer({ t: 'data', id: entry.id, data: text });
        }
        if (--waiting === 0) welcome();
      });
    }
  }

  serverLeft() {
    this.server = null;
    this.serverReads();
    this.onServer(null);
    if (this.finished) return;
    for (const entry of [...this.connections.values()]) {
      entry.later = null;
      if (!entry.stream) this.close(entry); // still logging in: nobody waits for it
    }
    this.timer = setTimeout(() => this.finish(), this.waitMs);
    this.finishIfUnused();
  }

  finishIfUnused() {
    if (!this.server && ![...this.connections.values()].some((entry) => entry.stream)) this.finish();
  }

  finish() {
    if (this.finished) return;
    this.finished = true;
    clearTimeout(this.timer);
    for (const entry of [...this.connections.values()]) this.close(entry);
    this.onExit([...this.ended]);
  }

  toServer(message) {
    return this.server ? send(this.server, message) : true;
  }

  serverReads() {
    for (const entry of this.connections.values()) {
      entry.serverIsSlow = false;
      this.regulate(entry);
    }
  }

  onMessage(message) {
    if (message.t === 'stop') return this.finish();
    if (message.t === 'connect') return this.connect(message);
    const entry = this.connections.get(message.id);
    if (!entry) return;
    switch (message.t) {
      case 'answers': {
        const finish = entry.answer;
        entry.answer = null;
        if (finish) finish(message.answers);
        break;
      }
      case 'shell': this.shell(entry, message.window); break;
      case 'input':
        if (entry.stream && !entry.stream.write(message.data)) {
          this.toServer({ t: 'full', id: entry.id });
          entry.stream.once('drain', () => this.toServer({ t: 'drain', id: entry.id }));
        }
        break;
      case 'resize':
        if (!entry.stream) break;
        try {
          entry.stream.setWindow(message.rows, message.cols);
          entry.terminal.resize(message.cols, message.rows);
        } catch (_) { /* a size the terminal refuses */ }
        break;
      case 'close': this.close(entry); break;
    }
  }

  connect({ id, info, config }) {
    const conn = new Client();
    const entry = { id, info, conn, stream: null, terminal: null, later: null, unread: 0, serverIsSlow: false, paused: false };
    this.connections.set(id, entry);
    conn.on('keyboard-interactive', (name, instructions, lang, prompts, finish) => {
      entry.answer = finish;
      this.toServer({ t: 'prompts', id, name, instructions, lang, prompts });
    });
    conn.on('ready', () => this.toServer({ t: 'ready', id }));
    conn.on('error', (err) => {
      this.toServer({ t: 'error', id, error: describeError(err) });
      if (!entry.stream) this.close(entry);
    });
    conn.on('close', () => this.remove(entry));
    try {
      conn.connect(config);
    } catch (err) {
      this.toServer({ t: 'error', id, error: describeError(err) });
      this.remove(entry);
    }
  }

  shell(entry, window) {
    const { id, conn, info } = entry;
    const opened = (err, stream) => {
      if (err) return this.toServer({ t: 'shell', id, error: describeError(err) });
      entry.stream = stream;
      this.ended.delete(info.sessionId); // the id of an ended session can be used again
      Object.assign(entry, createHeadlessTerminal({ cols: window.cols, rows: window.rows, scrollback: info.scrollback }));
      this.toServer({ t: 'shell', id });

      for (const source of [stream, stream.stderr]) {
        const decoder = new StringDecoder('utf8');
        source.on('data', (data) => this.output(entry, decoder.write(data)));
      }
      stream.on('exit', (code, signal) => {
        this.toServer({ t: 'exit', id, code, signal });
        // Normally the stream closes right after this.
        entry.exitTimer = setTimeout(() => this.close(entry), 1000);
      });
      stream.on('error', (error) => this.toServer({ t: 'stream-error', id, error: describeError(error) }));
      stream.on('close', () => {
        this.toServer({ t: 'stream-close', id });
        this.close(entry);
      });
    };
    try {
      conn.shell(window, opened);
    } catch (err) {
      opened(err);
    }
  }

  output(entry, text) {
    if (!text || !this.connections.has(entry.id)) return;
    entry.unread += text.length;
    entry.terminal.write(text, () => {
      entry.unread -= text.length;
      this.regulate(entry);
    });
    if (entry.later) entry.later.push(text);
    else if (!this.toServer({ t: 'data', id: entry.id, data: text })) entry.serverIsSlow = true;
    this.regulate(entry);
  }

  regulate(entry) {
    const pause = entry.serverIsSlow || entry.unread > MAX_UNREAD;
    if (!entry.stream || pause === entry.paused) return;
    entry.paused = pause;
    if (pause) entry.stream.pause();
    else entry.stream.resume();
  }

  // Ends a connection. A server that doesn't answer may take forever to agree.
  close(entry) {
    const { conn, stream } = entry;
    try { if (stream) stream.end(); } catch (_) { /* already closed */ }
    try { conn.end(); } catch (_) { /* not connected */ }
    setTimeout(() => { try { conn.destroy(); } catch (_) { /* already gone */ } }, 2000).unref();
    this.remove(entry);
  }

  remove(entry) {
    if (this.connections.get(entry.id) !== entry) return;
    this.connections.delete(entry.id);
    clearTimeout(entry.exitTimer);
    const { sessionId } = entry.info;
    const replaced = [...this.connections.values()].some((other) => other.info.sessionId === sessionId);
    // Not when the keeper itself gives up: then the tab may connect again.
    if (entry.stream && !replaced && !this.finished) {
      this.ended.add(sessionId);
      if (this.ended.size > MAX_ENDED) this.ended.delete(this.ended.values().next().value);
    }
    if (entry.terminal) entry.terminal.dispose();
    this.toServer({ t: 'closed', id: entry.id });
    this.finishIfUnused();
  }
}

// In the data folder, or in a private one if the path is too long for a socket
// or the folder can't hold one (some Docker volumes).
async function listen(server, dataDir, port) {
  const tryAddress = (address) => new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(address, () => {
      server.removeListener('error', reject);
      resolve(address);
    });
  });
  if (process.platform === 'win32') return tryAddress(`\\\\.\\pipe\\sshift-${crypto.randomBytes(16).toString('hex')}`);

  process.umask(0o077);
  const address = path.join(dataDir, `session-keeper-${port}.sock`);
  if (Buffer.byteLength(address) < 100) {
    fs.rmSync(address, { force: true });
    try {
      return await tryAddress(address);
    } catch (_) { /* below */ }
  }
  return tryAddress(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sshift-')), 'keeper.sock'));
}

async function main([stateFile, port, startId, dev]) {
  const token = crypto.randomBytes(32).toString('hex');
  const state = { address: null, token, pid: process.pid, serverPid: null, dev: dev === 'dev', startId };
  const isMine = () => (readJson(stateFile) || {}).token === token;

  const keeper = new SessionKeeper({
    token,
    onServer(pid) {
      if (!pid) return; // `sshift --stop` looks for the keeper of a server that is gone
      state.serverPid = pid;
      if (isMine()) writeJson(stateFile, state);
    },
    onExit(ended) {
      // The next server must know which sessions are over. It has to connect
      // the others again. `sshift --stop` waits for the end of this process.
      if (isMine()) writeJson(stateFile, { dev: state.dev, pid: state.pid, ended });
      if (process.platform !== 'win32' && state.address) {
        fs.rmSync(state.address, { force: true });
        if (path.dirname(state.address) !== path.dirname(stateFile)) fs.rmdirSync(path.dirname(state.address));
      }
      setTimeout(() => process.exit(0), 300); // the SSH servers still get the goodbye
    }
  });
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => keeper.finish());
  process.on('SIGHUP', () => {}); // the terminal that started sshift was closed
  // One broken session must not end the others.
  process.on('uncaughtException', () => { if (!state.address) process.exit(1); });
  process.on('unhandledRejection', () => { if (!state.address) process.exit(1); });

  const server = net.createServer((socket) => keeper.accept(socket));
  state.address = await listen(server, path.dirname(stateFile), port);
  writeJson(stateFile, state);
}

if (isProgram) main(process.argv.slice(2));

module.exports = { SessionKeeper, WAIT_FOR_SERVER_MS };
