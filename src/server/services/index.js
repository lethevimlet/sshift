/**
 * Services module index
 * Re-exports all service modules
 */

const sshManager = require('./ssh-manager');
const sftpManager = require('./sftp-manager');
const reopenTabs = require('./reopen-tabs');

module.exports = {
  sshManager,
  sftpManager,
  reopenTabs
};