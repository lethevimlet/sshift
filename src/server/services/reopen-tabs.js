/**
 * Open tabs after a restart of sshift.
 *
 * `restore` picks up the sessions that the session keeper held and brings back
 * the saved tabs. A tab whose session is gone (the computer was restarted, the
 * container replaced, an SFTP tab) is `lost`: it connects again as soon as a
 * browser joins it, so nothing logs in while nobody is looking.
 */
const { Client } = require('ssh2');
const { loadConfig, getStickySetting, getScrollback } = require('../utils/config');
const { getDecryptedBookmarks } = require('../utils/bookmark-encryption');
const tabManager = require('../utils/tab-manager');
const sshManager = require('./ssh-manager');
const sftpManager = require('./sftp-manager');
const { standInSocket, detachStandIn, HEADLESS_COLS, HEADLESS_ROWS } = require('./headless-open');

const NOTICE = '\x1b[33m⚠ sshift was restarted and this session could not be kept. This is a new connection.\x1b[0m\r\n\r\n';
// Tabs that don't stay open without a browser: time for the page to come back.
const UNWATCHED_MS = 60000;

const managers = { ssh: sshManager, sftp: sftpManager };
const waiting = new Map(); // session id -> sockets that want to join
const connecting = new Set(); // session ids

/**
 * @param {Object} io Socket.IO server
 * @param {Object} keeper Client of the session keeper
 * @param {string} tabsFile Where the open tabs are saved
 */
async function restore(io, keeper, tabsFile) {
  sshManager.createClient = (info) => keeper.createClient(info).catch((err) => {
    console.warn('[KEEPER] This session will end when sshift restarts. The session keeper is not available:', err.message);
    return new Client();
  });
  const { sessions, ended } = await keeper.attach();
  const over = new Set(ended);
  over.forEach(tabManager.markClosed);
  if (getStickySetting()) tabManager.loadTabs(tabsFile, over);
  tabManager.saveTabsTo(tabsFile, { dev: keeper.dev, serverPid: process.pid });

  await Promise.all(sessions.map(async (session) => {
    const { sessionId, name, host, port, username } = session.info;
    const tab = tabManager.getTab(sessionId);
    if (tab) {
      tab.lost = false;
    } else {
      tabManager.addTab(sessionId, {
        name, type: 'ssh', connectionData: { name, host, port, username }, activeSockets: new Set(), sticky: getStickySetting()
      });
    }
    await sshManager.adopt(session);
    if (!getStickySetting()) closeUnlessWatched(io, sessionId);
  }));

  // The keeper ended while this server runs: its tabs connect again.
  sshManager.onSessionLost = (sessionId) => {
    const tab = tabManager.getTab(sessionId);
    if (!tab) return;
    tab.lost = true;
    io.to(`session-${sessionId}`).emit('session-lost', { sessionId });
    io.emit('sessions-updated');
  };
}

function closeUnlessWatched(io, sessionId) {
  tabManager.setCloseTimer(sessionId, setTimeout(() => {
    const tab = tabManager.getTab(sessionId);
    if (!tab || tab.activeSockets.size) return;
    console.log('[TAB] No browser came back, closing session:', sessionId);
    sshManager.disconnect(sessionId);
    tabManager.removeTab(sessionId);
    io.emit('tab-closed', { sessionId });
    io.emit('sessions-updated');
  }, UNWATCHED_MS));
}

const isLost = (sessionId) => !!(tabManager.getTab(sessionId) || {}).lost;

// The login for a lost tab. Without one the browser may still have it.
function findLogin({ type, connectionData }) {
  if (connectionData.password || connectionData.privateKey) return connectionData;
  let bookmarks = [];
  try {
    bookmarks = getDecryptedBookmarks(loadConfig());
  } catch (err) {
    if (err.code !== 'BOOKMARKS_LOCKED') console.error('[TAB] Could not read the bookmarks:', err.message);
  }
  return bookmarks.find((bookmark) => (bookmark.type || 'ssh') === type &&
    bookmark.host === connectionData.host &&
    Number(bookmark.port || 22) === Number(connectionData.port || 22) &&
    bookmark.username === connectionData.username &&
    (bookmark.password || bookmark.privateKey));
}

/**
 * A browser wants to join a lost tab. It joins once the tab is connected.
 * @param {Object} [login] What the browser knows, else a bookmark is used
 * @returns {boolean} False if the browser has to send the login
 */
function joinLost(io, socket, sessionId, login) {
  if (!waiting.has(sessionId)) waiting.set(sessionId, new Set());
  waiting.get(sessionId).add(socket);
  if (connecting.has(sessionId)) return true;
  const options = login || findLogin(tabManager.getTab(sessionId));
  if (!options) return false;
  reconnect(io, sessionId, options);
  return true;
}

async function reconnect(io, sessionId, { password, privateKey, passphrase }) {
  const tab = tabManager.getTab(sessionId);
  const manager = managers[tab.type];
  const config = loadConfig();
  console.log('[TAB] Connecting again:', sessionId);
  connecting.add(sessionId);
  const standIn = standInSocket(io);
  let error = null;
  try {
    await manager.connect(standIn, {
      ...tab.connectionData,
      password, privateKey, passphrase,
      sessionId,
      name: tab.name,
      cols: HEADLESS_COLS,
      rows: HEADLESS_ROWS,
      sshKeepaliveInterval: config.sshKeepaliveInterval || 10000,
      sshKeepaliveCountMax: config.sshKeepaliveCountMax || 1000,
      scrollback: getScrollback(),
      notice: NOTICE,
      reopening: true
    });
    detachStandIn(sessionId, standIn);
  } catch (err) {
    error = err;
    console.error('[TAB] Could not connect again:', sessionId, err.message);
  }
  connecting.delete(sessionId);
  const sockets = [...(waiting.get(sessionId) || [])].filter((socket) => socket.connected);
  waiting.delete(sessionId);

  if (tabManager.getTab(sessionId) !== tab) { // closed in the meantime
    if (!error) manager.disconnect(sessionId);
    return;
  }
  if (!error) tab.lost = false;
  for (const socket of sockets) {
    if (error) {
      socket.emit(`${tab.type}-error`, { sessionId, message: error.message, reconnectFailed: true });
    } else if (manager.joinSession(socket, sessionId)) {
      tabManager.addSocketToTab(sessionId, socket.id);
      if (tab.type === 'sftp') socket.emit('sftp-joined', { sessionId });
      socket.emit('session-reconnected', { sessionId });
    }
  }
  io.emit('sessions-updated');
}

module.exports = { restore, isLost, joinLost, NOTICE };
