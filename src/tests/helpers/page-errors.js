/**
 * Makes a browser test fail on anything the page reports as an error:
 * uncaught exceptions and console errors, on every page the test opened.
 *
 * Call `failOnPageErrors()` once in a describe block, before other
 * `afterEach` hooks that close the page, and `watch(page)` for every page.
 * A test that causes an error on purpose names it with `expectError`, one that
 * may cause it with `allowError`.
 */
function failOnPageErrors() {
  let errors = [];
  let expected = [];
  let allowed = [];

  beforeEach(() => { errors = []; expected = []; allowed = []; });
  afterEach(() => {
    const seen = (pattern) => errors.some((error) => pattern.test(error));
    const report = {
      unexpected: errors.filter((error) => ![...expected, ...allowed].some((pattern) => pattern.test(error))),
      missing: expected.filter((pattern) => !seen(pattern)).map(String)
    };
    expect(report).toEqual({ unexpected: [], missing: [] });
  });

  return {
    watch(page) {
      page.on('pageerror', (error) => errors.push(`uncaught: ${error.stack || error.message}`));
      page.on('console', (message) => {
        if (message.type() === 'error') errors.push(`console: ${message.text()} (${message.location().url || 'page'})`);
      });
      return page;
    },
    expectError(pattern) { expected.push(pattern); },
    allowError(pattern) { allowed.push(pattern); }
  };
}

module.exports = { failOnPageErrors };
