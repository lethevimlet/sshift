const net = require('net');
const { freePort } = require('../helpers/isolated-app');

test('test servers get free ports that the system gives to nobody else', async () => {
  const busy = net.createServer();
  const random = jest.spyOn(Math, 'random').mockReturnValueOnce(0.5);
  const first = await freePort();
  await new Promise((resolve) => busy.listen(first, '127.0.0.1', resolve));

  random.mockReturnValueOnce(0.5);
  const second = await freePort();
  await new Promise((resolve) => busy.close(resolve));

  expect(second).not.toBe(first);
  for (const port of [first, second]) {
    expect(port).toBeGreaterThanOrEqual(20000);
    expect(port).toBeLessThan(32768); // where Linux starts; macOS and Windows at 49152
  }
});
