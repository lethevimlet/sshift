---
layout: page
title: Testing
---

## Prerequisites

### Chrome/Chromium for Browser Tests

Browser tests require Chrome or Chromium with system dependencies.

#### Linux (Debian/Ubuntu)

```bash
# Install Chrome dependencies
sudo apt-get install -y libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 \
  libcups2 libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 \
  libxrandr2 libgbm1 libasound2 libpango-1.0-0 libcairo2

# Install Chrome for Puppeteer
npx puppeteer browsers install chrome
```

#### Windows

```powershell
# Chrome is typically already installed
# If not, install Chrome or run:
npx puppeteer browsers install chrome
```

## Running Tests

### Everything at once

```bash
npx puppeteer browsers install chrome
npx puppeteer browsers install firefox
npm run test:all
```

This starts a server with its own HOME, data folder and free port, runs every
suite against it (the end-to-end tests in Chrome and in Firefox) and stops it
again, also when a test fails. It never touches an installed sshift or your
settings. `npm run test:all app chrome` runs only a part of it: `app` (unit,
integration and browser tests), `chrome` or `firefox` (end-to-end tests),
`android` or `iphone` (see [Phone tests](#phone-tests-testsphone)).

### Important: Test Requirements

**Unit tests** run without any prerequisites.

**End-to-end tests** start their own server and SSH server.

**Integration and Browser tests** require a running server. `npm run dev` alone
uses your real settings and logins, so give it its own folder:

```bash
# Terminal 1: Start development server
export DEV_HOME="$(mktemp -d)"
HOME="$DEV_HOME" SSHIFT_DATA_DIR="$DEV_HOME/data" node sshift --dev --port 3000

# Terminal 2: Run tests
SERVER_URL=https://localhost:3000 npm test
```

### Run All Tests

```bash
# Run all test suites (requires running server for integration/browser tests)
npm test

# Run with verbose output
npm test -- --verbose

# Run with debug output
DEBUG=* npm test
```

### Run Specific Test Suites

```bash
# Unit tests only (no server required)
npm run test:unit

# Integration tests only (requires running server)
npm run test:integration

# Browser/UI tests only (requires running server)
npm run test:browser

# Alternative: Run specific test paths
npm test -- tests/unit/
npm test -- tests/integration/
npm test -- tests/browser/

# Specific test file
npm test -- tests/browser/ui.test.js

# Run tests matching a pattern
npm test -- --testNamePattern="should load"
```

### Quick Test Commands

```bash
# Run only unit tests (fast, no server needed)
npm run test:unit

# Run integration tests (requires: npm run dev in another terminal)
npm run test:integration

# Run browser tests (requires: npm run dev in another terminal)
npm run test:browser
```

## Test Suites

### Unit Tests (`tests/unit/`)

- Test individual components in isolation
- Fast execution, no external dependencies
- Mock SSH connections and file operations

### Integration Tests (`tests/integration/`)

- Test component interactions
- Require actual SSH server connection
- Test Socket.IO communication
- Test REST API endpoints

### Browser Tests (`tests/browser/`)

- Test UI functionality with Puppeteer
- Test page loading and rendering
- Test user interactions (modals, forms)
- Test WebSocket connections
- **Requirements**: Chrome/Chromium with system dependencies

### End-to-End Tests (`tests/e2e/`)

- Use the app as people do, in a real browser: `npm run test:e2e`
- Every test gets its own copy of the app and an SSH server that prints
  exactly what the test tells it to (`tests/helpers/isolated-app.js`). The copy
  has only the files of the npm package
- `main-features.test.js` goes through SSH, bookmarks and SFTP
- `E2E_BROWSER=firefox` runs them in Firefox instead of Chrome
- `E2E_ARTIFACTS=<folder>` keeps a screenshot and the server log of each test

| Platform | Where it is tested |
|----------|--------------------|
| Linux, Chrome and Firefox | `npm run test:all` and GitHub Actions |
| macOS and Windows, Chrome | GitHub Actions: `npm run test:all app chrome` |
| Android, Chrome | `npm run test:all` on Linux with KVM: an Android emulator |
| iPhone, Safari | GitHub Actions: `npm run test:all iphone` in Apple's simulator |
| Physical phones | [By hand](#check-on-a-physical-phone) |

Firefox skips the phone tests (Puppeteer can't emulate one in it) and the
WebGL tests (headless Firefox has no WebGL without a graphics driver).

### Phone Tests (`tests/phone/`)

- Links and text selection in the phone's own browser, with real touches and the
  real on-screen keyboard. The emulated phone in the end-to-end tests has
  neither: it missed that Chrome on Android closes the keyboard on a long press
- `npm run test:all android` downloads the Android emulator once (2 GB, to
  `~/Android/Sdk` or `$ANDROID_HOME`) and needs about 3 GB of free memory. It
  uses its own phone and adb server and removes them again
- `npm run test:all iphone` needs macOS with Xcode. Run
  `sudo safaridriver --enable` once, and turn off I/O > Keyboard > Connect
  Hardware Keyboard in the Simulator, for the newest iPhone in its list. A new
  simulator keeps a small computer busy for minutes, and Safari can't be driven
  until that is over, so the tests wait for it. Simulator can connect a hardware
  keyboard although that is off. The tests try the keyboard in a plain text
  field first, and use that menu when none opens (macOS may ask to allow it).
  When Safari still doesn't start, or no keyboard opens, `E2E_ARTIFACTS` also
  gets what the phone showed and logged (`safari-start-*`, `no-keyboard.*`)
- `E2E_ARTIFACTS=<folder>` keeps a screenshot of each test. For the iPhone also
  the logs of safaridriver, and which touches and clicks reached the page
  (`*.events.txt`)
- Up to iOS 26.5 safaridriver leaves the finger on the screen until its next
  command ([WebKit bug 319610](https://bugs.webkit.org/show_bug.cgi?id=319610)),
  which made every tap a long press. `helpers/iphone.js` sends that command
- The letters in the terminal look broken or are missing in the emulator's
  screenshots. That is its software graphics driver (it changes with
  `hw.gpu.mode`), so these tests can't judge how text is drawn

#### Check on a physical phone

An emulator and a simulator run the real system and browser, but not the
phone's own keyboard app, graphics chip or a real finger. Before a release that
changes touch, keyboard or terminal drawing, do this on an Android phone with
Chrome and on an iPhone with Safari:

1. Open an SSH tab, run `seq 1 200` and tap the terminal: the keyboard opens and
   the text is sharp.
2. Long-press a number: it is selected, the keyboard stays open and the text
   doesn't move.
3. Drag a handle over more lines and tap **Copy**: again nothing moves. Paste it
   somewhere else.
4. Tap the terminal and type a few words, also with suggestions: nothing is
   repeated.
5. Close the keyboard and long-press again: it stays closed.
6. Run `echo https://example.com` and tap the address: it opens in a new tab.
7. Run `printf '\e]8;;https://example.com\e\\named link\e]8;;\e\\\n'` and tap the
   text: it opens without a warning.

### Errors in the page

Every browser and end-to-end test fails on an uncaught error or a console error
in a page (`tests/helpers/page-errors.js`). A test that causes one on purpose
names it with `expectError(/pattern/)`.

### SSH server for the tests

The integration and browser tests log in to the OpenSSH container in
`docker/test-ssh`. Without Docker they use the SSH and SFTP server in
`tests/helpers/fake-ssh-server.js`, so they are not skipped on macOS and Windows.

## Test Files

### Core Test Files

- `tests/unit/ssh.test.js` - SSH connection unit tests
- `tests/unit/sftp.test.js` - SFTP operations unit tests
- `tests/integration/socket.test.js` - Socket.IO integration tests
- `tests/browser/ui.test.js` - Browser UI tests
- `tests/browser/console.test.js` - Console error detection
- `tests/browser/settings-modal.test.js` - Settings modal tests

### Test Utilities

- `tests/helpers/test-utils.js` - Test utilities and helpers
- `tests/helpers/isolated-app.js` - Isolated copy of the app for end-to-end tests
- `tests/helpers/page-errors.js` - Fails a test on errors in its pages
- `tests/helpers/android-phone.js`, `android-emulator.js` - Chrome on an Android emulator
- `tests/helpers/iphone.js` - Safari in the iPhone simulator
- `tests/run-all.js` - Runs every suite (`npm run test:all`)
- `tests/setup.js` - Jest setup configuration

## Continuous Integration

For CI/CD pipelines, ensure:

1. **Chrome dependencies** are installed
2. **`npm run test:all`** runs the tests: it starts, waits for and stops the server itself

### Example GitHub Actions

```yaml
- name: Install Chrome dependencies
  run: |
    sudo apt-get update
    sudo apt-get install -y \
      libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 \
      libcups2 libdrm2 libxkbcommon0 libxcomposite1 \
      libxdamage1 libxfixes3 libxrandr2 libgbm1 \
      libasound2 libpango-1.0-0 libcairo2

- name: Install Chrome for Puppeteer
  run: npx puppeteer browsers install chrome

- name: Run tests
  run: npm run test:all app chrome
```

## Troubleshooting Tests

### Tests Hang or Timeout

**Problem**: Tests hang indefinitely or timeout

**Cause**: Integration and browser tests require a running development server

**Solution**: Let the test command start one, or see [Test Requirements](#important-test-requirements):

```bash
npm run test:all app

# Or run only unit tests (no server needed)
npm run test:unit
```

### Browser Tests Fail with "Code: 127"

**Problem**: Chrome fails to launch with error code 127

**Solution**: Install Chrome dependencies:

```bash
# Linux (Debian/Ubuntu)
sudo apt-get install -y libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 \
  libcups2 libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 \
  libxrandr2 libgbm1 libasound2 libpango-1.0-0 libcairo2

# Install Chrome for Puppeteer
npx puppeteer browsers install chrome
```

### Tests Fail with "waitForTimeout is not a function"

**Problem**: Puppeteer v21+ removed `page.waitForTimeout()`

**Solution**: The codebase uses the `sleep()` utility function from `tests/helpers/test-utils.js`. If you see this error, ensure you're using the latest test files.

### SSH Connection Tests Fail

**Problem**: Cannot connect to SSH server

**Solutions**:

1. Verify SSH credentials in `.env/.env.local`
2. Ensure SSH server is running and accessible
3. Check firewall rules allow SSH connections
4. Verify SSH server supports password authentication

### Browser Tests Timeout

**Problem**: Tests timeout waiting for page load

**Solutions**:

1. Increase Jest timeout: `jest.setTimeout(60000)`
2. Ensure development server is running on correct port
3. Check `SERVER_URL` environment variable matches server

### Module Not Found Errors

**Problem**: Test files can't find modules

**Solution**: Install dependencies:

```bash
npm install
```

## Test Coverage

Generate test coverage reports:

```bash
# Run tests with coverage
npm test -- --coverage

# View coverage report
open coverage/lcov-report/index.html
```