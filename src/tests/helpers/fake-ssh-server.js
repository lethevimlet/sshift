/**
 * SSH server for browser tests, inside the Jest process.
 *
 * Accepts any login and starts no shell: the test decides what each session
 * prints (`print`) and can read what the browser typed (`received`). Sessions
 * are told apart by user name.
 */
const util = require('util');
if (typeof util.isDate !== 'function') util.isDate = (d) => d instanceof Date;
const { generateKeyPairSync } = require('crypto');
const { Server } = require('ssh2');

async function startFakeSshServer() {
  const sessions = new Map(); // user name -> { stream, received, cols, rows }
  const clients = new Set();
  // Not with the generator of ssh2: some of its keys can't be read back.
  const { privateKey: hostKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' }
  });

  const server = new Server({ hostKeys: [hostKey] }, (client) => {
    clients.add(client);
    let user = '';
    client.on('authentication', (ctx) => { user = ctx.username; ctx.accept(); });
    client.on('error', () => {});
    client.on('close', () => clients.delete(client));
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept();
        const state = { stream: null, received: '', cols: 0, rows: 0 };
        const resize = (ok, reject, info) => {
          state.cols = info.cols;
          state.rows = info.rows;
          if (ok) ok();
        };
        session.on('pty', resize);
        session.on('window-change', resize);
        session.on('shell', (ok) => {
          state.stream = ok();
          state.stream.on('data', (data) => { state.received += data.toString('utf8'); });
          sessions.set(user, state);
          state.stream.write(`${user}$ `);
        });
      });
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  return {
    port: server.address().port,
    session: (user) => sessions.get(user),
    print: (user, text) => sessions.get(user).stream.write(text),
    stop: async () => {
      for (const client of clients) client.end();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

module.exports = { startFakeSshServer };
