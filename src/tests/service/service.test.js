/**
 * sshift as a systemd service, set up by the functions of sshift-install.sh:
 * SSH sessions survive `systemctl restart`, for root and for another user.
 *
 * `npm run test:all service`. Everything happens in a container with its own
 * systemd. Its services have names that no real installation has.
 */
const crypto = require('crypto');
const { io } = require('socket.io-client');
const { startSystemdContainer } = require('../helpers/systemd-container');

const SERVICES = [
  { user: 'root', home: '/root', service: 'sshift-test-root', port: 9001 },
  { user: 'tester', home: '/home/tester', service: 'sshift-test-user', port: 9002 }
];

describe('sshift as a systemd service', () => {
  const password = crypto.randomBytes(12).toString('hex');
  let box;
  let socket;

  beforeAll(async () => {
    box = await startSystemdContainer(SERVICES.map(({ port }) => port));
    await box.exec(`echo tester:${password} | chpasswd; systemctl start ssh`);
  }, 10 * 60000);

  afterEach(() => { if (socket) socket.disconnect(); });
  afterAll(() => { if (box) box.stop(); }, 60000);

  async function until(check, what) {
    for (const end = Date.now() + 30000; !await check();) {
      if (Date.now() > end) throw new Error(`Timed out: ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  // Everything that the session showed since the page was opened.
  async function openPage(port) {
    if (socket) socket.disconnect();
    socket = io(`https://127.0.0.1:${box.hostPorts[port]}`, { rejectUnauthorized: false, transports: ['websocket'], reconnectionDelay: 200, reconnectionDelayMax: 200 });
    let text = '';
    socket.on('ssh-data', (data) => { text += data.data; });
    socket.on('ssh-screen-sync', (data) => { text += Buffer.from(data.state, 'base64').toString(); });
    await until(() => socket.connected, 'the server answers');
    return () => text;
  }
  const type = (data) => socket.emit('ssh-data', { sessionId: 'box', data });
  const shellPid = (text, mark) => (text.match(new RegExp(`${mark}=(\\d+)`)) || [])[1];

  // Runs functions of the installer without running the installer.
  const installer = ({ user, service }, call) => box.exec(
    `source <(sed '$d' "$(npm root -g)/@lethevimlet/sshift/sshift-install.sh"); export USER=${user}; SERVICE_NAME=${service}; ${call}`, user);

  test.each(SERVICES)('sessions survive a restart of the service of $user', async (setup) => {
    const { user, home, service, port } = setup;
    await box.exec(`mkdir -p ${home}/.local/share/sshift/.env && echo '{"port": ${port}, "sticky": true}' > ${home}/.local/share/sshift/.env/config.json`, user);
    await installer(setup, 'setup_autostart');
    const unit = `/etc/systemd/system/${service}.service`;
    if (user !== 'root') {
      // A service from before this version gets the setting too, but only once.
      await box.exec(`sed -i /KillMode/d ${unit}`);
      await installer(setup, 'keep_sessions_on_restart; keep_sessions_on_restart');
    }
    expect((await box.exec(`grep -c KillMode=process ${unit} || true`)).trim()).toBe(user === 'root' ? '0' : '1');

    let shown = await openPage(port);
    socket.emit('ssh-connect', { sessionId: 'box', name: 'box', host: '127.0.0.1', port: 22, username: 'tester', password });
    await until(() => shown().includes('$ '), 'the shell starts');
    type('echo before=$$; for i in $(seq 1 30); do echo tick-$i; sleep 0.2; done; echo after=$$\r');
    await until(() => shown().includes('tick-2'), 'the command runs');
    const shell = shellPid(shown(), 'before');
    const mainPid = () => box.exec(`systemctl show -p MainPID --value ${service}`);
    const server = await mainPid();

    await box.exec(`systemctl restart ${service}`);
    expect(await mainPid()).not.toBe(server);
    shown = await openPage(port);
    socket.emit('ssh-join', { sessionId: 'box' });
    await until(() => shellPid(shown(), 'after'), 'the command ends');
    for (let i = 1; i <= 30; i++) expect(shown()).toMatch(new RegExp(`tick-${i}(?!\\d)`));
    expect(shellPid(shown(), 'before')).toBe(shell);
    expect(shellPid(shown(), 'after')).toBe(shell);

    // The installer's --stop ends the sessions as well.
    const keepers = () => box.exec(`pgrep -u ${user} -f '[s]ession-keeper/keeper.js' || true`);
    expect(await keepers()).not.toBe('');
    await installer(setup, 'stop_app; end_sessions');
    expect(await keepers()).toBe('');
    await until(async () => (await box.exec(`ps -p ${shell} || true`)).trim().split('\n').length === 1, 'the shell ends');
  }, 120000);
});
