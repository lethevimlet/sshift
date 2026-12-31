/**
 * How the iPhone tests start Safari, with stand-ins for Apple's programs, so
 * that it can be checked without a Mac: a busy computer, a Safari that does not
 * start in time and a safaridriver that ends must not fail the tests. And how
 * they touch the screen, with the mistake that iOS 26.5 makes.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { promisify } = require('util');
const { execFile } = require('child_process');

// Each one adds a line to calls.txt.
const PROGRAMS = {
  xcrun: `
    if (args[1] === 'list') console.log(JSON.stringify({ devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-26-5': [
      { name: 'iPhone 17', udid: 'PHONE', state: 'Shutdown' }] } }));`,
  open: '',
  pgrep: 'process.exit(1);', // the Simulator app is not open
  pkill: '',
  safaridriver: `
    // As in iOS 26.5: lifting the finger only works with the next command.
    let finger = null;
    const touch = (actions) => actions.forEach(({ type, x, y }) => {
      if (type === 'pointerMove') {
        if (finger && finger.up) { note('finger up'); finger.held = false; }
        finger = { x, y, held: !!finger && finger.held };
      }
      if (type === 'pointerDown') { note('finger down ' + finger.x + ',' + finger.y); finger.held = true; }
      if (type === 'pointerUp') finger.up = true;
    });
    // What the page answers to the scripts of iphone.js.
    const run = (script) => {
      if (script.includes('return window.__caught')) return { x: finger.x, y: finger.y - 10, lifted: !finger.held };
      if (script.includes('window.scrollY')) return { width: 400, height: 700, offsetTop: 0, scrolled: 0 };
      return 700;
    };
    const tries = () => fs.readFileSync(calls, 'utf8').split('session').length - 1;
    require('http').createServer((req, res) => {
      const answer = (status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ value })); };
      if (req.method === 'POST' && req.url === '/session') {
        note('session');
        if (tries() === 1) return answer(500, { error: 'session not created', message: 'timed out while connecting to a Safari instance' });
        if (tries() === 2) process.exit(1);
        return answer(200, { sessionId: 'S', capabilities: {} });
      }
      if (req.url === '/session/S/window/handles') return answer(200, ['old tab', 'page']);
      if (req.url === '/session/S/window' && req.method === 'GET') return answer(200, 'page');
      let body = '';
      req.on('data', (data) => { body += data; });
      req.on('end', () => {
        const { actions, script } = JSON.parse(body || '{}');
        if (actions && req.url.endsWith('/actions')) touch(actions[0].actions);
        answer(200, script ? run(script) : null);
      });
    }).listen(Number(args[1]), '127.0.0.1');`
};

const onUnix = process.platform === 'win32' ? test.skip : test; // Windows can't start scripts by their first line

onUnix('Safari starts on a busy computer, also when the first tries fail', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sshift-fake-mac-'));
  const calls = path.join(folder, 'calls.txt');
  fs.writeFileSync(calls, '');
  for (const [name, code] of Object.entries(PROGRAMS)) {
    fs.writeFileSync(path.join(folder, name), `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
const calls = ${JSON.stringify(calls)};
const note = (text) => fs.appendFileSync(calls, text + '\\n');
note(['${name}', ...args].join(' '));
${code}`, { mode: 0o755 });
  }
  // In its own process, as programs are looked up in the PATH that it started with.
  const script = `
    const fs = require('fs');
    let looks = 0;
    require('os').loadavg = () => {
      fs.appendFileSync(${JSON.stringify(calls)}, 'load\\n');
      return [looks++ ? 0 : 100000, 0, 0];
    };
    require(${JSON.stringify(require.resolve('../helpers/iphone'))}).startIphone().then(async (phone) => {
      const tabs = await phone.openedTabs();
      await phone.open('http://localhost/');
      await phone.touch({ x: 30, y: 40 });
      await phone.stop();
      console.log(JSON.stringify(tabs));
      process.exit(0);
    });`;

  try {
    const { stdout } = await promisify(execFile)(process.execPath, ['-e', script], {
      env: { ...process.env, PATH: `${folder}${path.delimiter}${process.env.PATH}`, E2E_ARTIFACTS: '' }, timeout: 50000
    });

    // Which of the lines matter here, each once in a row.
    const steps = fs.readFileSync(calls, 'utf8').split('\n')
      .map((line) => (line.match(/^(open|session|load|safaridriver|pkill)|bootstatus|launch|terminate|shutdown/) || [''])[0])
      .filter((step, i, all) => step && step !== all[i - 1]);
    const again = ['terminate', 'safaridriver'];
    expect(steps.filter((step) => !again.includes(step))).toEqual([
      'bootstatus', 'open', 'launch', 'load', 'session',
      'open', 'launch', 'load', 'session',
      'open', 'launch', 'load', 'session',
      'shutdown', 'pkill'
    ]);
    expect(steps.filter((step) => again.includes(step)))
      .toEqual(['safaridriver', 'terminate', 'safaridriver', 'terminate', 'safaridriver']);
    expect(fs.readFileSync(calls, 'utf8')).toMatch(/load\nload\n/); // it waited for the high load to end
    // The first one finds out that the page is 10 pixels lower than it says.
    // Each finger is lifted again before the phone does anything else.
    expect(fs.readFileSync(calls, 'utf8').split('\n').filter((line) => line.startsWith('finger')))
      .toEqual(['finger down 200,350', 'finger up', 'finger down 30,50', 'finger up']);
    expect(JSON.parse(stdout)).toEqual([]); // a tab from before is not one that the page opened
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}, 60000);
