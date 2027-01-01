/**
 * Connects a test to a page in a browser that nothing drives: a phone's own
 * browser opens the address of this proxy, which shows the app at `target` with
 * a script added. Through it the test runs functions in the page, and learns
 * about its errors, its touches and the tabs it opens.
 */
const http = require('http');
const net = require('net');
const { Server } = require('socket.io');

const PATH = '/__test';

// Runs in the page, before the app.
function connectPage(path) {
  const id = Math.random().toString(36).slice(2);
  const socket = window.io({ path });
  socket.on('connect', () => socket.emit('page', id));
  socket.on('run', async (source, args, answer) => {
    try {
      const value = await (0, eval)(`(${source})`)(...args); // eslint-disable-line no-eval
      answer({ value: value === undefined ? null : value });
    } catch (err) {
      answer({ error: String((err && err.stack) || err) });
    }
  });

  const problem = (text) => socket.emit('problem', text);
  window.addEventListener('error', (event) => problem(`uncaught: ${event.message}`));
  window.addEventListener('unhandledrejection', (event) => problem(`uncaught: ${event.reason}`));
  const log = console.error;
  console.error = (...args) => { problem(`console: ${args.join(' ')}`); log.apply(console, args); };

  // So that a failed test shows whether the phone or the app ignored a tap.
  const note = (text) => socket.emit('note', `${Math.round(performance.now())} ${text}`);
  for (const name of ['touchstart', 'touchend', 'touchcancel', 'mousedown', 'mouseup', 'click', 'contextmenu', 'focusin', 'focusout']) {
    window.addEventListener(name, (event) => {
      const spot = event.changedTouches ? event.changedTouches[0] : event;
      const at = spot.clientX === undefined ? '' : ` at ${Math.round(spot.clientX)},${Math.round(spot.clientY)}`;
      note(`${name}${at} on ${event.target.tagName || 'the page'} ${event.target.className || ''}`);
    }, { capture: true, passive: true });
  }
  window.visualViewport.addEventListener('resize', () => note(`visible height ${window.visualViewport.height}`));
  window.addEventListener('pagehide', () => socket.emit('left'));
}

async function linkPage(target) {
  const { hostname, port } = new URL(target);
  let page = null; // the newest one
  const older = new Set();
  let errors = [];
  let notes = [];
  let opened = new Set(); // addresses of other pages
  let left = false; // the page itself went somewhere else

  function forget() {
    if (page) older.add(page.id);
    page = null;
    left = false;
  }

  const server = http.createServer((req, res) => {
    const headers = { ...req.headers, 'accept-encoding': 'identity' };
    const isApp = req.url === '/';
    if (isApp) {
      delete headers['if-none-match'];
      delete headers['if-modified-since'];
    } else if (/text\/html/.test(req.headers.accept)) {
      opened.add(`http://${req.headers.host}${req.url}`);
    }
    const forward = http.request({ hostname, port, path: req.url, method: req.method, headers }, (answer) => {
      if (!isApp || !/text\/html/.test(answer.headers['content-type'])) {
        res.writeHead(answer.statusCode, answer.headers);
        answer.pipe(res);
        return;
      }
      const chunks = [];
      answer.on('data', (chunk) => chunks.push(chunk));
      answer.on('end', () => {
        const script = `<script src="${PATH}/socket.io.js"></script><script>(${connectPage})('${PATH}')</script>`;
        const html = Buffer.from(Buffer.concat(chunks).toString().replace('<head>', () => `<head>${script}`));
        const { 'transfer-encoding': _, ...rest } = answer.headers;
        res.writeHead(answer.statusCode, { ...rest, 'content-length': html.length, 'cache-control': 'no-store' });
        res.end(html);
      });
    });
    forward.on('error', () => res.destroy());
    req.pipe(forward);
  });
  // The WebSocket of the app.
  server.on('upgrade', (req, socket, head) => {
    if (req.url.startsWith(`${PATH}/`)) return;
    const lines = [`${req.method} ${req.url} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    const forward = net.connect(port, hostname, () => {
      forward.write(`${lines.join('\r\n')}\r\n\r\n`);
      forward.write(head);
      forward.pipe(socket).pipe(forward);
    });
    forward.on('error', () => socket.destroy());
    socket.on('error', () => forward.destroy());
  });

  const io = new Server(server, { path: PATH, destroyUpgrade: false });
  io.on('connection', (socket) => {
    let id = null;
    socket.on('page', (name) => {
      id = name;
      if (page && page.id === id) page.socket = socket; // connected again
      else if (!older.has(id)) {
        forget();
        page = { id, socket };
      }
    });
    const current = (action) => (...args) => { if (page && page.id === id) action(...args); };
    socket.on('problem', current((text) => errors.push(text)));
    socket.on('note', current((text) => notes.push(text)));
    socket.on('left', current(() => { left = true; }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    url: `http://localhost:${server.address().port}`,
    // Before the browser opens the address (again).
    forget,
    isOpen: () => !!page,
    async evaluate(fn, ...args) {
      if (!page) throw new Error('The page is not open');
      const { value, error } = await page.socket.timeout(60000).emitWithAck('run', String(fn), args);
      if (error) throw new Error(`In the page: ${error}`);
      return value;
    },
    takeErrors: () => errors.splice(0),
    takeNotes: () => notes.splice(0),
    // Addresses that the page opened in a new tab since the last call.
    takeOpened() {
      const urls = [...opened];
      opened = new Set();
      return left ? urls.map((url) => `${url} in the same tab`) : urls;
    },
    async stop() {
      await io.close(); // and the server
      server.closeAllConnections();
    }
  };
}

module.exports = { linkPage };
