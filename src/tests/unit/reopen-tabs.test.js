/**
 * After a restart: the saved list of tabs, and tabs whose session is gone.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { startFakeSshServer } = require('../helpers/fake-ssh-server');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let dir;
let file;
let ssh;
let io;
let sticky;
let bookmarks;
let tabManager;
let sshManager;
let reopenTabs;

// A server that starts: nothing is left in memory.
function startServer() {
  if (tabManager) tabManager.flushTabs();
  jest.resetModules();
  jest.doMock('../../server/utils/config', () => ({
    loadConfig: () => ({}), getStickySetting: () => sticky, getScrollback: () => 1000, getDataDir: () => dir
  }));
  jest.doMock('../../server/utils/bookmark-encryption', () => ({ getDecryptedBookmarks: () => bookmarks }));
  tabManager = require('../../server/utils/tab-manager');
  sshManager = require('../../server/services/ssh-manager');
  reopenTabs = require('../../server/services/reopen-tabs');
  sshManager.setIO(io);
}

// Without a session keeper, unless the test gives one.
const restore = (keeper = {}) => reopenTabs.restore(io, {
  dev: true,
  attach: async () => ({ sessions: [], ended: [] }),
  createClient: async () => { throw new Error('not here'); },
  ...keeper
}, file);

const addTab = (id, more) => tabManager.addTab(id, {
  name: id, type: 'ssh', activeSockets: new Set(), sticky: true,
  connectionData: { host: '127.0.0.1', port: ssh.port, username: id, password: 'very-private', privateKey: 'very-private', passphrase: 'very-private' },
  ...more
});

function browser(id) {
  const socket = Object.assign(new EventEmitter(), { id, connected: true, events: [], join() {}, leave() {} });
  socket.emit = (name, data) => { socket.events.push([name, data]); };
  socket.names = () => socket.events.map(([name]) => name);
  return socket;
}

async function until(check) {
  for (const end = Date.now() + 10000; !check();) {
    if (Date.now() > end) throw new Error(`Timed out: ${check}`);
    await wait(10);
  }
}

beforeEach(async () => {
  for (const name of ['log', 'warn', 'error']) jest.spyOn(console, name).mockImplementation(() => {});
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshift-tabs-'));
  file = path.join(dir, 'open-tabs-1.json');
  ssh = await startFakeSshServer();
  sticky = true;
  bookmarks = [];
  tabManager = null;
  const room = { emit: jest.fn() };
  io = { emit: jest.fn(), to: jest.fn(() => room), room };
  startServer();
  await restore();
});
afterEach(async () => {
  for (const id of [...sshManager.sessions.keys()]) sshManager.disconnect(id);
  await ssh.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('the saved list of tabs', () => {
  test('brings back names, order, panels and the tab in front, and holds no login', async () => {
    addTab('one');
    addTab('two', { type: 'sftp' });
    addTab('three');
    addTab('temporary', { sticky: false });
    tabManager.setTabOrder(['three', 'one', 'two']);
    tabManager.updateTabName('one', 'Renamed');
    tabManager.updateTabPanel('two', 'panel-1');
    tabManager.setActiveTab('panel-0', 'one');
    tabManager.setActiveSession('one');
    await until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('Renamed')); // without the end of the server
    const saved = fs.readFileSync(file, 'utf8');
    expect(saved).not.toMatch(/private|passphrase|password/);
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);

    startServer();
    await restore();
    expect(tabManager.getTabOrder()).toEqual(['three', 'one', 'two']);
    expect(tabManager.getTab('one')).toMatchObject({ name: 'Renamed', sticky: true, lost: true, connectionData: { host: '127.0.0.1', port: ssh.port, username: 'one' } });
    expect(tabManager.getTab('two')).toMatchObject({ type: 'sftp', panelId: 'panel-1' });
    expect(tabManager.getActiveTab('panel-0')).toBe('one');
    expect(tabManager.getActiveSession()).toBe('one');
  });

  test('closed tabs and ended sessions stay away', async () => {
    addTab('closed');
    addTab('ended');
    addTab('open');
    tabManager.removeTab('closed');
    startServer();
    await restore({ attach: async () => ({ sessions: [], ended: ['ended'] }) });
    expect(tabManager.getTabOrder()).toEqual(['open']);
    expect(tabManager.wasRecentlyClosed('ended')).toBe(true);
  });

  test('is not used when tabs are not kept', async () => {
    addTab('one');
    sticky = false;
    startServer();
    await restore();
    expect(tabManager.getTabOrder()).toEqual([]);
    tabManager.flushTabs();
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).tabs).toEqual([]);
  });
});

describe('a tab whose session is gone', () => {
  const restart = async () => {
    addTab('alice');
    startServer();
    await restore();
  };

  test('connects again once with the login of one browser, and the others join', async () => {
    await restart();
    const [a, b] = [browser('a'), browser('b')];
    expect(reopenTabs.joinLost(io, a, 'alice')).toBe(false); // no bookmark: the browser is asked
    expect(reopenTabs.joinLost(io, b, 'alice')).toBe(false);
    expect(ssh.logins).toEqual([]);
    expect(reopenTabs.joinLost(io, a, 'alice', { password: 'x' })).toBe(true);
    expect(reopenTabs.joinLost(io, b, 'alice', { password: 'x' })).toBe(true);
    await until(() => b.names().includes('session-reconnected'));
    for (const socket of [a, b]) {
      expect(socket.names()).toEqual(['ssh-screen-sync', 'ssh-joined', 'session-reconnected']);
      expect(Buffer.from(socket.events[0][1].state, 'base64').toString()).toContain('sshift was restarted and this session could not be kept. This is a new connection.');
    }
    expect(ssh.logins).toEqual(['alice']);
    expect(reopenTabs.isLost('alice')).toBe(false);
    expect(sshManager.isController('a', 'alice')).toBe(true);
    expect([...tabManager.getTab('alice').activeSockets]).toEqual(['a', 'b']);
  });

  test('uses only the bookmark with the same type, address and user', async () => {
    await restart();
    const bookmark = { type: 'ssh', host: '127.0.0.1', port: ssh.port, username: 'alice', password: 'x' };
    bookmarks = [{ ...bookmark, type: 'sftp' }, { ...bookmark, username: 'bob' }, { ...bookmark, port: 1 }, { ...bookmark, host: 'other' }, { ...bookmark, password: '' }];
    expect(reopenTabs.joinLost(io, browser('a'), 'alice')).toBe(false);
    bookmarks.push(bookmark);
    const socket = browser('b');
    expect(reopenTabs.joinLost(io, socket, 'alice')).toBe(true);
    await until(() => socket.names().includes('ssh-joined'));
    expect(ssh.logins).toEqual(['alice']);
  });

  test('stays open when the connection fails, and can be tried again', async () => {
    await restart();
    const { port } = ssh;
    await ssh.stop();
    const socket = browser('a');
    reopenTabs.joinLost(io, socket, 'alice', { password: 'x' });
    await until(() => socket.events.length);
    expect(socket.events[0]).toEqual(['ssh-error', expect.objectContaining({ sessionId: 'alice', reconnectFailed: true })]);
    expect(reopenTabs.isLost('alice')).toBe(true);

    ssh = await startFakeSshServer();
    expect(ssh.port).not.toBe(port);
    tabManager.getTab('alice').connectionData.port = ssh.port;
    reopenTabs.joinLost(io, socket, 'alice', { password: 'x' });
    await until(() => socket.names().includes('ssh-joined'));
  });

  test('that is closed meanwhile is not connected', async () => {
    await restart();
    reopenTabs.joinLost(io, browser('a'), 'alice', { password: 'x' });
    tabManager.removeTab('alice');
    await until(() => ssh.logins.length);
    await until(() => ssh.connections() === 0);
    expect(sshManager.hasSession('alice')).toBe(false);
    expect(tabManager.getTab('alice')).toBeUndefined();
  });
});

describe('the session keeper', () => {
  test('without it, sessions live in the server as before, and the log says so', async () => {
    await sshManager.connect(browser('a'), { sessionId: 's', host: '127.0.0.1', port: ssh.port, username: 'alice', password: 'x' });
    expect(ssh.logins).toEqual(['alice']);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('This session will end when sshift restarts'), 'not here');
  });

  // What attach() gives for a session.
  function keptSession(sessionId) {
    const conn = Object.assign(new EventEmitter(), { end: jest.fn(), release: jest.fn() });
    const stream = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), write: () => true, end() {}, destroy() {} });
    const info = { sessionId, name: 'Kept', host: 'h', port: 22, username: 'u', scrollback: 1000, connectedAt: 1 };
    return { conn, stream, info, cols: 90, rows: 20, screen: 'the old screen' };
  }

  test('a session that it held opens with its screen, and the first browser controls it', async () => {
    const session = keptSession('kept');
    startServer();
    await restore({ attach: async () => ({ sessions: [session], ended: [] }) });
    expect(session.conn.release).toHaveBeenCalled();
    expect(reopenTabs.isLost('kept')).toBe(false);
    const socket = browser('a');
    sshManager.joinSession(socket, 'kept');
    expect(socket.events[0][1]).toMatchObject({ cols: 90, rows: 20 });
    expect(Buffer.from(socket.events[0][1].state, 'base64').toString()).toContain('the old screen');
    expect(socket.events[1][1]).toMatchObject({ isController: true });

    // It dies while the server runs: the tab stays and its browsers join again.
    session.conn.emit('lost');
    expect(reopenTabs.isLost('kept')).toBe(true);
    expect(io.to).toHaveBeenLastCalledWith('session-kept');
    expect(io.room.emit).toHaveBeenCalledWith('session-lost', { sessionId: 'kept' });
  });

  test('when tabs are not kept, a session closes after a minute without a browser', async () => {
    sticky = false;
    startServer();
    const sessions = [keptSession('watched'), keptSession('unwatched')];
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    try {
      const restored = restore({ attach: async () => ({ sessions, ended: [] }) });
      for (let i = 0; i < 20; i++) { jest.advanceTimersByTime(1); await new Promise(setImmediate); }
      await restored;
      tabManager.addSocketToTab('watched', 'a');
      jest.advanceTimersByTime(59000);
      expect(sshManager.hasSession('unwatched')).toBe(true);
      jest.advanceTimersByTime(1000);
      expect(sshManager.hasSession('unwatched')).toBe(false);
      expect(sshManager.hasSession('watched')).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });
});
