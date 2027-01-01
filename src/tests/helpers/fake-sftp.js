/** SFTP side of the fake SSH server: files in memory, no permissions. */
const path = require('path').posix;
const { utils: { sftp: { STATUS_CODE, OPEN_MODE } } } = require('ssh2');

const HOME = '/home/tester';

// Path -> content, or null for a folder.
function createFiles() {
  return new Map([['/', null], ['/home', null], [HOME, null], [`${HOME}/hello.txt`, Buffer.from('hello from the server\n')]]);
}

function serveSftp(sftp, files) {
  const handles = new Map(); // number -> { file } or { folder, listed }
  let lastHandle = 0;
  const full = (name) => path.resolve(HOME, name);
  const attrs = (file) => {
    const content = files.get(file);
    return {
      mode: content === null ? 0o040755 : 0o100644, uid: 0, gid: 0,
      size: content === null ? 0 : content.length, atime: 0, mtime: 0
    };
  };
  const inside = (folder) => [...files.keys()].filter((file) => file !== folder && path.dirname(file) === folder);
  const status = (id, code) => sftp.status(id, STATUS_CODE[code]);
  const open = (id, handle) => {
    const key = Buffer.alloc(4);
    key.writeUInt32BE(++lastHandle);
    handles.set(lastHandle, handle);
    sftp.handle(id, key);
  };
  const find = (key) => handles.get(key.readUInt32BE(0));
  const sendAttrs = (id, file) => (files.has(file) ? sftp.attrs(id, attrs(file)) : status(id, 'NO_SUCH_FILE'));

  sftp.on('REALPATH', (id, name) => sftp.name(id, [{ filename: full(name), longname: full(name), attrs: {} }]));
  sftp.on('STAT', (id, name) => sendAttrs(id, full(name)));
  sftp.on('LSTAT', (id, name) => sendAttrs(id, full(name)));
  sftp.on('FSTAT', (id, key) => sendAttrs(id, find(key).file));
  sftp.on('SETSTAT', (id) => status(id, 'OK'));
  sftp.on('FSETSTAT', (id) => status(id, 'OK'));

  sftp.on('OPENDIR', (id, name) => {
    if (files.get(full(name)) !== null) return status(id, 'NO_SUCH_FILE');
    open(id, { folder: full(name), listed: false });
  });
  sftp.on('READDIR', (id, key) => {
    const handle = find(key);
    if (handle.listed) return status(id, 'EOF');
    handle.listed = true;
    const names = inside(handle.folder).map((file) => ({
      filename: path.basename(file), longname: path.basename(file), attrs: attrs(file)
    }));
    if (names.length) sftp.name(id, names);
    else status(id, 'EOF');
  });

  sftp.on('OPEN', (id, name, flags) => {
    const file = full(name);
    if (flags & OPEN_MODE.WRITE) {
      if (files.get(path.dirname(file)) !== null || files.get(file) === null) return status(id, 'FAILURE');
      if (!files.has(file) || flags & OPEN_MODE.TRUNC) files.set(file, Buffer.alloc(0));
    } else if (!files.get(file)) return status(id, 'NO_SUCH_FILE');
    open(id, { file });
  });
  sftp.on('READ', (id, key, offset, length) => {
    const content = files.get(find(key).file);
    if (offset >= content.length) return status(id, 'EOF');
    sftp.data(id, content.subarray(offset, offset + length));
  });
  sftp.on('WRITE', (id, key, offset, data) => {
    const { file } = find(key);
    const old = files.get(file);
    const content = Buffer.alloc(Math.max(old.length, offset + data.length));
    old.copy(content);
    data.copy(content, offset);
    files.set(file, content);
    status(id, 'OK');
  });
  sftp.on('CLOSE', (id, key) => {
    handles.delete(key.readUInt32BE(0));
    status(id, 'OK');
  });

  sftp.on('MKDIR', (id, name) => {
    if (files.has(full(name))) return status(id, 'FAILURE');
    files.set(full(name), null);
    status(id, 'OK');
  });
  sftp.on('RMDIR', (id, name) => {
    if (files.get(full(name)) !== null || inside(full(name)).length) return status(id, 'FAILURE');
    files.delete(full(name));
    status(id, 'OK');
  });
  sftp.on('REMOVE', (id, name) => {
    if (!files.get(full(name))) return status(id, 'NO_SUCH_FILE');
    files.delete(full(name));
    status(id, 'OK');
  });
  sftp.on('RENAME', (id, from, to) => {
    if (!files.has(full(from)) || files.has(full(to))) return status(id, 'FAILURE');
    for (const file of [...files.keys()]) {
      if (file !== full(from) && !file.startsWith(`${full(from)}/`)) continue;
      files.set(full(to) + file.slice(full(from).length), files.get(file));
      files.delete(file);
    }
    status(id, 'OK');
  });
}

module.exports = { createFiles, serveSftp, HOME };
