/**
 * How the iPhone tests use the phone (`helpers/iphone.js`), with Chrome in its
 * place (`helpers/fake-iphone.js`), so that it can be checked without a Mac.
 */
const http = require('http');
const os = require('os');

const mockActual = jest.requireActual('child_process');
let mockIphone = null;
jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  execFile: (file, ...rest) => (file === 'xcrun' ? mockIphone.execFile(file, ...rest) : mockActual.execFile(file, ...rest))
}));

const { startFakeIphone } = require('../helpers/fake-iphone');

jest.setTimeout(120000);

describe('the iPhone helper', () => {
  let site;
  let phone;
  let loads;
  let script; // of the page

  beforeEach(async () => {
    loads = [];
    script = '';
    process.env.WDA_APP = 'WebDriverAgentRunner-Runner.app';
    process.env.PHONE_KEYBOARD_WAIT = '3000';
    process.env.E2E_ARTIFACTS = '';
    jest.resetModules();
    jest.spyOn(process.stderr, 'write').mockReturnValue(true);
    site = http.createServer((req, res) => {
      loads.push(req.url);
      res.setHeader('content-type', 'text/html');
      res.end(req.url === '/' ? `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width"></head><body style="margin:0">
        <input id="field" style="position:absolute;left:10px;top:20px;width:100px;height:30px">
        <a href="/new" target="_blank" style="position:absolute;left:10px;top:100px;width:100px;height:30px">new</a>
        <a href="/same" style="position:absolute;left:10px;top:200px;width:100px;height:30px">same</a><script>${script}</script>` : 'another page');
    });
    await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
  });

  afterEach(async () => {
    if (phone) await phone.stop();
    phone = null;
    await mockIphone.stop();
    site.closeAllConnections();
    await new Promise((resolve) => site.close(resolve));
    jest.restoreAllMocks();
    for (const name of ['WDA_APP', 'PHONE_KEYBOARD_WAIT', 'E2E_ARTIFACTS']) delete process.env[name];
  });

  async function openPhone(options) {
    mockIphone = await startFakeIphone(options);
    phone = await require('../helpers/iphone').startIphone();
    return phone.open(`http://127.0.0.1:${site.address().port}`);
  }

  test('a touch arrives where it was meant, and the keyboard is noticed', async () => {
    await openPhone();

    await phone.touch({ x: 50, y: 35 });
    await phone.evaluate(() => new Promise((resolve) => setTimeout(resolve, 500)));

    expect(await phone.evaluate(() => document.activeElement.id)).toBe('field');
    expect(await phone.keyboardOpen()).toBe(true);
    expect(phone.takeEvents().join('\n')).toMatch(/touchstart at 50,35 on INPUT/);
    await phone.hideKeyboard();
    expect(await phone.keyboardOpen()).toBe(false);
    expect((await phone.screenshot()).subarray(1, 4).toString()).toBe('PNG');
  });

  test('a new tab is told from a page that replaces this one, and the page is opened again', async () => {
    const address = await openPhone();
    expect(await phone.openedTabs()).toEqual([]);

    const opens = async (y) => {
      await phone.touch({ x: 50, y });
      await phone.evaluate(() => new Promise((resolve) => setTimeout(resolve, 1000))).catch(() => {});
      return phone.openedTabs();
    };
    expect(await opens(115)).toEqual([`${address}/new`]);
    expect(await phone.evaluate((a, b) => a + b, 1, 2)).toBe(3);
    await phone.touch({ x: 50, y: 215 });
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(await phone.openedTabs()).toEqual([`${address}/same in the same tab`]);
    expect(loads.filter((url) => url === '/')).toHaveLength(3);
  });

  // As the app does when it restores its tabs.
  test('a keyboard that opens while the page is opened again is noticed', async () => {
    await openPhone();
    script = "addEventListener('load', () => setTimeout(() => document.getElementById('field').focus(), 300))";

    await phone.touch({ x: 50, y: 115 });
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await phone.openedTabs();

    await phone.evaluate(() => new Promise((resolve) => setTimeout(resolve, 1000)));
    expect(await phone.keyboardOpen()).toBe(true);
    await phone.hideKeyboard();
    expect(await phone.keyboardOpen()).toBe(false);
  });

  test('errors in the page are reported', async () => {
    await openPhone();

    await phone.evaluate(() => { console.error('first', 1); setTimeout(() => { throw new Error('second'); }); });
    await phone.evaluate(() => new Promise((resolve) => setTimeout(resolve, 200)));

    expect(phone.takeErrors()).toEqual(['console: first 1', expect.stringMatching(/^uncaught: .*second/)]);
    await expect(phone.evaluate(() => window.missing.value)).rejects.toThrow('In the page: TypeError');
  });

  test('it waits for a busy computer, and tries again when something does not start', async () => {
    const load = jest.spyOn(os, 'loadavg').mockReturnValueOnce([100000, 0, 0]).mockReturnValue([0, 0, 0]);
    await openPhone({ failures: 2 });
    await phone.stop();
    phone = null;

    const steps = mockIphone.calls.map((call) => call.split(' ')).filter(([name]) => !['spawn', 'io'].includes(name));
    expect(steps.map(([name]) => name)).toEqual([
      'list', 'bootstatus', 'install', 'launch', 'launch', 'launch',
      'terminate', 'openurl', 'terminate', 'openurl', 'terminate', 'openurl', 'shutdown'
    ]);
    expect(steps[1]).toContain('PHONE'); // the one with the newest iOS
    expect(load.mock.calls.length).toBeGreaterThan(1);
  }, 240000);

  test('a phone without a keyboard is reported as that', async () => {
    await expect(openPhone({ keyboard: false })).rejects.toThrow('The simulator shows no keyboard, not even for a plain text field');
  });
});
