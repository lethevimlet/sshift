/**
 * The file that tells a server how to reach the keeper of its port:
 * `session-keeper-<port>.json` in the data folder, readable only by its owner.
 */
const fs = require('fs');
const path = require('path');

const keeperFile = (dataDir, port) => path.join(dataDir, `session-keeper-${port}.json`);
const tabsFile = (dataDir, port) => path.join(dataDir, `open-tabs-${port}.json`);

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return null; // missing or damaged: as if there was none
  }
}

// In one step, so nobody reads half a file, also after a power cut.
function writeJson(file, data) {
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(temporary, file);
}

module.exports = { keeperFile, tabsFile, readJson, writeJson };
