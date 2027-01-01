/**
 * Tab management utility
 * Tracks open tabs across all clients
 */

const { readJson, writeJson } = require('../session-keeper/state');

// Track open tabs across all clients
// Map: sessionId -> { name, type, connectionData, activeSockets: Set }
const openTabs = new Map();

// Array of sessionIds in order
let tabOrder = [];

// Active tab per panel: Map<panelId, sessionId>
const activeTabsByPanel = new Map();

// Most recently focused tab on the client that last saved tab state.
let activeSessionId = null;

// Current layout for sync
let currentLayout = 'single';

// Theme and accent for cross-device sync
let currentTheme = 'dark';
let currentAccent = 'fuchsia';

// The list of tabs on disk, so that they come back after a restart.
let store = null; // { file, owner, timer }
const SAVE_DELAY_MS = 200;

/**
 * Save the tabs to a file from now on, shortly after every change.
 * @param {string} file - Where to save them
 * @param {Object} owner - Saved with them: which server they belong to
 */
function saveTabsTo(file, owner) {
  store = { file, owner, timer: null };
  tabsChanged();
}

function tabsChanged() {
  if (!store || store.timer) return;
  store.timer = setTimeout(saveTabsNow, SAVE_DELAY_MS);
  store.timer.unref();
}

/** Write a change that is still waiting. Call it before the process ends. */
function flushTabs() {
  if (store && store.timer) saveTabsNow();
}

function saveTabsNow() {
  clearTimeout(store.timer);
  store.timer = null;
  const active = new Set(activeTabsByPanel.values());
  const tabs = [];
  for (const sessionId of tabOrder) {
    const tab = openTabs.get(sessionId);
    if (!tab || !tab.sticky) continue;
    // Field by field: connectionData can hold a password.
    const { host, port, username } = tab.connectionData || {};
    tabs.push({
      sessionId, name: tab.name, type: tab.type, host, port, username,
      panelId: tab.panelId, active: active.has(sessionId)
    });
  }
  try {
    writeJson(store.file, { ...store.owner, tabs, activeSessionId });
  } catch (err) {
    console.error('[TAB] Could not save the open tabs:', err.message);
  }
}

/**
 * Load the tabs of an earlier server. They are `lost` until their session is
 * picked up or connected again.
 * @param {string} file - File written by saveTabsTo
 * @param {Set<string>} ended - Sessions that are over: their tabs don't return
 */
function loadTabs(file, ended) {
  const saved = readJson(file);
  if (!saved || !Array.isArray(saved.tabs)) return;
  for (const tab of saved.tabs) {
    if (!tab || !tab.sessionId || ended.has(tab.sessionId)) continue;
    addTab(tab.sessionId, {
      name: tab.name,
      type: tab.type,
      connectionData: { name: tab.name, host: tab.host, port: tab.port, username: tab.username },
      activeSockets: new Set(),
      sticky: true,
      panelId: tab.panelId,
      lost: true
    });
    if (tab.active) setActiveTab(tab.panelId || 'panel-0', tab.sessionId);
  }
  setActiveSession(saved.activeSessionId);
}

/**
 * Get all open tabs
 * @returns {Map} Map of open tabs
 */
function getOpenTabs() {
  return openTabs;
}

/**
 * Get tab order array
 * @returns {Array} Array of sessionIds
 */
function getTabOrder() {
  return tabOrder;
}

/**
 * Set tab order array
 * @param {Array} order - Array of sessionIds
 */
function setTabOrder(order) {
  // Client-supplied: keep it an array of unique session-id strings, or a
  // bad payload breaks every later connection (tabOrder.filter) until a
  // restart. Server tabs the client did not list (e.g. one opened by the
  // remote-control plugin a moment ago) are kept at the end, so a client
  // with a stale view cannot hide a live tab from everyone.
  if (!Array.isArray(order)) return;
  const seen = new Set();
  const next = [];
  for (const id of order) {
    if (typeof id !== 'string' || !id || seen.has(id)) continue;
    seen.add(id);
    next.push(id);
  }
  for (const id of tabOrder) {
    if (!seen.has(id) && openTabs.has(id)) {
      seen.add(id);
      next.push(id);
    }
  }
  tabOrder = next;
  tabsChanged();
}

/**
 * Add sessionId to tab order
 * @param {string} sessionId - Session ID
 */
function addToTabOrder(sessionId) {
  if (!tabOrder.includes(sessionId)) {
    tabOrder.push(sessionId);
  }
}

/**
 * Get current layout
 * @returns {string} Current layout ID
 */
function getCurrentLayout() {
  return currentLayout;
}

/**
 * Set current layout
 * @param {string} layoutId - Layout ID
 */
function setCurrentLayout(layoutId) {
  currentLayout = layoutId;
}

/**
 * Add a tab
 * @param {string} sessionId - Session ID
 * @param {Object} tabData - Tab data
 */
function addTab(sessionId, tabData) {
  recentlyClosed.delete(sessionId);
  openTabs.set(sessionId, tabData);
  if (!tabOrder.includes(sessionId)) {
    tabOrder.push(sessionId);
  }
  tabsChanged();
}

/**
 * Get a tab by session ID
 * @param {string} sessionId - Session ID
 * @returns {Object|undefined} Tab data
 */
function getTab(sessionId) {
  return openTabs.get(sessionId);
}

/**
 * Remove a tab
 * @param {string} sessionId - Session ID
 */
// Sessions that ended while this process was running (closed tab, remote
// exit, dropped connection). A client that reconnects after a sleep and
// asks to join one of these must drop the tab, not recreate the SSH
// connection from its stored credentials (that is only right when the id is
// unknown, or its session got lost with the session keeper).
const recentlyClosed = new Map(); // sessionId -> time
const RECENTLY_CLOSED_MAX = 1000;

function wasRecentlyClosed(sessionId) {
  return recentlyClosed.has(sessionId);
}

/**
 * Remember that a session is over
 * @param {string} sessionId - Session ID
 */
function markClosed(sessionId) {
  recentlyClosed.delete(sessionId);
  recentlyClosed.set(sessionId, Date.now());
  while (recentlyClosed.size > RECENTLY_CLOSED_MAX) {
    recentlyClosed.delete(recentlyClosed.keys().next().value);
  }
}

function removeTab(sessionId) {
  if (openTabs.has(sessionId)) markClosed(sessionId);
  openTabs.delete(sessionId);
  tabOrder = tabOrder.filter(id => id !== sessionId);
  // Clean up active tab references
  for (const [panelId, activeId] of activeTabsByPanel) {
    if (activeId === sessionId) {
      activeTabsByPanel.delete(panelId);
    }
  }
  if (activeSessionId === sessionId) activeSessionId = null;
  tabsChanged();
}

/**
 * Add a socket to a tab
 * @param {string} sessionId - Session ID
 * @param {string} socketId - Socket ID
 */
function addSocketToTab(sessionId, socketId) {
  const tab = openTabs.get(sessionId);
  if (tab) {
    tab.activeSockets.add(socketId);
  }
}

/**
 * Remove a socket from a tab
 * @param {string} sessionId - Session ID
 * @param {string} socketId - Socket ID
 */
function removeSocketFromTab(sessionId, socketId) {
  const tab = openTabs.get(sessionId);
  if (tab) {
    tab.activeSockets.delete(socketId);
  }
}

/**
 * Check if a tab has any active sockets
 * @param {string} sessionId - Session ID
 * @returns {boolean} True if tab has active sockets
 */
function hasActiveSockets(sessionId) {
  const tab = openTabs.get(sessionId);
  return tab && tab.activeSockets.size > 0;
}

/**
 * Get the number of active sockets for a tab
 * @param {string} sessionId - Session ID
 * @returns {number} Number of active sockets
 */
function getActiveSocketCount(sessionId) {
  const tab = openTabs.get(sessionId);
  return tab ? tab.activeSockets.size : 0;
}

/**
 * Set close timer for a tab
 * @param {string} sessionId - Session ID
 * @param {NodeJS.Timeout} timer - Timer reference
 */
function setCloseTimer(sessionId, timer) {
  const tab = openTabs.get(sessionId);
  if (tab) {
    tab.closeTimer = timer;
  }
}

/**
 * Clear close timer for a tab
 * @param {string} sessionId - Session ID
 */
function clearCloseTimer(sessionId) {
  const tab = openTabs.get(sessionId);
  if (tab && tab.closeTimer) {
    clearTimeout(tab.closeTimer);
    tab.closeTimer = null;
  }
}

/**
 * Get close timer for a tab
 * @param {string} sessionId - Session ID
 * @returns {NodeJS.Timeout|null} Timer reference
 */
function getCloseTimer(sessionId) {
  const tab = openTabs.get(sessionId);
  return tab ? tab.closeTimer : null;
}

/**
 * Update tab name
 * @param {string} sessionId - Session ID
 * @param {string} name - New name
 */
function updateTabName(sessionId, name) {
  const tab = openTabs.get(sessionId);
  if (tab) {
    tab.name = name;
    tabsChanged();
  }
}

/**
 * Update tab panel assignment
 * @param {string} sessionId - Session ID
 * @param {string} panelId - Panel ID
 */
function updateTabPanel(sessionId, panelId) {
  const tab = openTabs.get(sessionId);
  if (tab) {
    tab.panelId = panelId;
    tabsChanged();
  }
}

/**
 * Set active tab for a panel
 * @param {string} panelId - Panel ID
 * @param {string} sessionId - Session ID that is active
 */
function setActiveTab(panelId, sessionId) {
  if (sessionId && openTabs.has(sessionId)) {
    activeTabsByPanel.set(panelId, sessionId);
    tabsChanged();
  }
}

/**
 * Get active tab for a panel
 * @param {string} panelId - Panel ID
 * @returns {string|undefined} Session ID of active tab
 */
function getActiveTab(panelId) {
  return activeTabsByPanel.get(panelId);
}

/**
 * Get all active tabs by panel
 * @returns {Map} Map of panelId -> sessionId
 */
function getActiveTabsByPanel() {
  return activeTabsByPanel;
}

// Keep the id even if the tab is not registered yet: a client that opens a
// tab can report focus before its ssh-connect completes on the server.
function setActiveSession(sessionId) {
  activeSessionId = sessionId || null;
  tabsChanged();
}

function getActiveSession() {
  return activeSessionId && openTabs.has(activeSessionId) ? activeSessionId : null;
}

/**
 * Get current theme
 * @returns {string} Current theme
 */
function getCurrentTheme() {
  return currentTheme;
}

/**
 * Set current theme
 * @param {string} theme - Theme name
 */
function setCurrentTheme(theme) {
  currentTheme = theme;
}

/**
 * Get current accent
 * @returns {string} Current accent color
 */
function getCurrentAccent() {
  return currentAccent;
}

/**
 * Set current accent
 * @param {string} accent - Accent color name
 */
function setCurrentAccent(accent) {
  currentAccent = accent;
}

/**
 * Iterate over all tabs
 * @param {Function} callback - Callback function (sessionId, tab) => void
 */
function forEachTab(callback) {
  openTabs.forEach(callback);
}

module.exports = {
  saveTabsTo,
  loadTabs,
  flushTabs,
  markClosed,
  getOpenTabs,
  getTabOrder,
  setTabOrder,
  addToTabOrder,
  getCurrentLayout,
  setCurrentLayout,
  addTab,
  getTab,
  removeTab,
  wasRecentlyClosed,
  addSocketToTab,
  removeSocketFromTab,
  hasActiveSockets,
  getActiveSocketCount,
  setCloseTimer,
  clearCloseTimer,
  getCloseTimer,
  updateTabName,
  updateTabPanel,
  setActiveTab,
  getActiveTab,
  getActiveTabsByPanel,
  setActiveSession,
  getActiveSession,
  getCurrentTheme,
  setCurrentTheme,
  getCurrentAccent,
  setCurrentAccent,
  forEachTab
};
