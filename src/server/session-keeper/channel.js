/**
 * What the server and the session keeper say to each other: one JSON object
 * per line over a local socket.
 *
 * The keeper outlives updates, so a new server can meet an old keeper. Raise
 * PROTOCOL when they would no longer understand each other. `hello`, `refused`
 * and `stop` must never change: they are how such a pair parts.
 */
const PROTOCOL = 1;

/** @returns {boolean} False if the other side reads too slowly. */
function send(socket, message) {
  if (socket.destroyed || !socket.writable) return true;
  return socket.write(`${JSON.stringify(message)}\n`);
}

/**
 * Calls `onMessage` for every message. `limit()` is how many characters one
 * message may have: little, until the other side has shown who it is.
 */
function receive(socket, onMessage, limit = () => Infinity) {
  let parts = [];
  let length = 0;
  socket.setEncoding('utf8'); // never splits a character
  socket.on('data', (text) => {
    let start = 0;
    for (let end; !socket.destroyed && (end = text.indexOf('\n', start)) !== -1; start = end + 1) {
      const line = parts.join('') + text.slice(start, end);
      parts = [];
      length = 0;
      let message;
      try {
        message = JSON.parse(line);
      } catch (_) {
        socket.destroy();
        return;
      }
      onMessage(message || {});
    }
    parts.push(text.slice(start));
    length += text.length - start;
    if (length > limit()) socket.destroy();
  });
}

module.exports = { PROTOCOL, send, receive };
