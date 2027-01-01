/**
 * Terminal without a screen that follows what a session prints, so its
 * contents can be sent to a browser or to a restarted server.
 */
const { Terminal } = require('@xterm/headless');
const { SerializeAddon } = require('@xterm/addon-serialize');
const { Unicode11Addon } = require('@xterm/addon-unicode11');

function createHeadlessTerminal({ cols, rows, scrollback }) {
  const terminal = new Terminal({ cols, rows, scrollback, allowProposedApi: true, logLevel: 'off' });

  // Use Unicode 11 width rules so the headless terminal's character-width
  // calculations match the remote PTY. Without this, wide/ambiguous-width
  // characters (CJK, emojis, box-drawing) would be sized differently,
  // causing the serialized screen state to be misaligned when sent to
  // clients that also use Unicode 11.
  terminal.loadAddon(new Unicode11Addon());
  terminal.unicode.activeVersion = '11';

  const serializeAddon = new SerializeAddon();
  terminal.loadAddon(serializeAddon);
  return { terminal, serializeAddon };
}

module.exports = { createHeadlessTerminal };
