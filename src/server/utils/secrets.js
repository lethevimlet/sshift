/**
 * Secrets from the sm secret manager (https://github.com/lethevimlet/secret-manager).
 *
 * Bookmark credentials (password, privateKey, passphrase) and the speech/LLM
 * auth keys may be references of the form "$NAME" instead of the value. They
 * are resolved only on the server, right before an SSH/SFTP connection or an
 * upstream request, so the value is never stored in config.json and never sent
 * to the browser (which only ever sees "$NAME").
 *
 * Only names that were declared as secrets are references: the variables sm
 * lists in __SM_SECRET_VARS, plus an optional space-separated SSHIFT_SECRET_VARS
 * for setups without sm. Every other value, including a real password that
 * happens to start with "$" (e.g. "$ecretPass1" or "$HOME"), is used literally,
 * exactly as before. Without sm nothing changes.
 *
 * Run sshift through sm with only the needed secrets, e.g. in the systemd unit
 *   Environment=SM_AUTO_ENV=0
 *   Environment=LEVISTATION_PASSWORD={{secret:LEVISTATION_PASSWORD}}
 *   ExecStart=/usr/local/bin/sm -c 'exec node …/sshift'
 * At startup captureSecretsFromEnv() moves them out of process.env into memory,
 * so nothing sshift starts (key converter, updater, plugins) inherits them.
 */

const SECRET_REF = /^\$([A-Za-z_][A-Za-z0-9_]*)$/;
const captured = new Map();

/**
 * Move every variable sm reports in __SM_SECRET_VARS from the environment into
 * memory, and drop sm's own markers. Returns the number of captured secrets.
 */
function captureSecretsFromEnv(env = process.env) {
  const names = `${env.__SM_SECRET_VARS || ''} ${env.SSHIFT_SECRET_VARS || ''}`.split(/\s+/).filter(Boolean);
  for (const name of names) {
    if (env[name] !== undefined) {
      captured.set(name, env[name]);
      delete env[name];
    }
  }
  delete env.__SM_SECRET_VARS;
  delete env.SSHIFT_SECRET_VARS;
  delete env.SM_ACTIVE;
  if (env.BASH_ENV && /sm-agents\.bash$/.test(env.BASH_ENV)) {
    if (env.__SM_USER_BASH_ENV) env.BASH_ENV = env.__SM_USER_BASH_ENV;
    else delete env.BASH_ENV;
  }
  delete env.__SM_USER_BASH_ENV;
  return names.length;
}

/** True only for "$NAME" where NAME was declared as a secret at startup. */
function isSecretRef(value) {
  const m = typeof value === 'string' && SECRET_REF.exec(value);
  return Boolean(m) && captured.has(m[1]);
}

/**
 * "$NAME" of a declared secret -> its value. Anything else, including "$WORD"
 * values that aren't declared secrets, is returned unchanged.
 */
function resolveSecret(value) {
  return isSecretRef(value) ? captured.get(SECRET_REF.exec(value)[1]) : value;
}

/**
 * Like resolveSecret, but a reference that can't be resolved is an error with
 * a clear message instead of an empty credential.
 */
function resolveSecretStrict(value, what = 'secret') {
  const resolved = resolveSecret(value);
  if (isSecretRef(value) && !resolved) {
    throw new Error(`${what} ${value} is empty: check the secret ${value.slice(1)} in sm`);
  }
  return resolved;
}

/** Resolve the credential fields of SSH/SFTP connection options. */
function resolveConnectionSecrets(options) {
  const out = { ...options };
  for (const field of ['password', 'privateKey', 'passphrase']) {
    if (isSecretRef(out[field])) out[field] = resolveSecretStrict(out[field], field);
  }
  return out;
}

module.exports = { SECRET_REF, captureSecretsFromEnv, isSecretRef, resolveSecret, resolveSecretStrict, resolveConnectionSecrets, _captured: captured };
