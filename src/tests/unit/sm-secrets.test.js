/**
 * "$NAME" credential references (sm secret manager): resolved server-side only,
 * and the injected variables are moved out of process.env at startup.
 */
const secrets = require('../../server/utils/secrets');

describe('sm secret references', () => {
  afterEach(() => secrets._captured.clear());

  test('captureSecretsFromEnv moves sm variables into memory and drops sm markers', () => {
    const env = {
      __SM_SECRET_VARS: 'LEVI_PW CI_KEY', LEVI_PW: 'pw-1', CI_KEY: 'key-1', KEEP: 'x',
      SM_ACTIVE: '1', BASH_ENV: '/opt/sm/src/sm-agents.bash',
    };
    expect(secrets.captureSecretsFromEnv(env)).toBe(2);
    expect(env).toEqual({ KEEP: 'x' });
    expect(secrets.resolveSecret('$LEVI_PW')).toBe('pw-1');
  });

  test('a user BASH_ENV saved by sm is restored', () => {
    const env = { __SM_SECRET_VARS: '', BASH_ENV: '/x/sm-agents.bash', __SM_USER_BASH_ENV: '/home/u/.bash_env' };
    secrets.captureSecretsFromEnv(env);
    expect(env).toEqual({ BASH_ENV: '/home/u/.bash_env' });
  });

  test('resolveSecret: only declared secrets are references; everything else is literal', () => {
    secrets._captured.set('A', 'value-a');
    expect(secrets.resolveSecret('$A')).toBe('value-a');
    expect(secrets.resolveSecret('plain-password')).toBe('plain-password');
    expect(secrets.resolveSecret(undefined)).toBe(undefined);
    // Real passwords that look like references stay literal (no behaviour change without sm):
    expect(secrets.resolveSecret('$ecretPass1')).toBe('$ecretPass1');
    expect(secrets.resolveSecret('$HOME')).toBe('$HOME');
    expect(secrets.resolveSecret('$PATH')).toBe('$PATH');
  });

  test('without sm nothing is captured and connection options are unchanged', () => {
    const env = { HOME: '/home/u', PATH: '/usr/bin' };
    expect(secrets.captureSecretsFromEnv(env)).toBe(0);
    expect(env).toEqual({ HOME: '/home/u', PATH: '/usr/bin' });
    const opts = { host: 'h', username: 'u', password: '$HOME', passphrase: '$ecret' };
    expect(secrets.resolveConnectionSecrets(opts)).toEqual(opts);
  });

  test('SSHIFT_SECRET_VARS declares secrets without sm', () => {
    const env = { SSHIFT_SECRET_VARS: 'MY_PW', MY_PW: 'from-env', OTHER: 'x' };
    expect(secrets.captureSecretsFromEnv(env)).toBe(1);
    expect(env).toEqual({ OTHER: 'x' });
    expect(secrets.resolveSecret('$MY_PW')).toBe('from-env');
  });

  test('resolveConnectionSecrets resolves password/privateKey/passphrase', () => {
    secrets._captured.set('PW', 'pw-2');
    secrets._captured.set('KEY', '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----');
    const out = secrets.resolveConnectionSecrets({ host: 'h', username: 'u', password: '$PW', privateKey: '$KEY', passphrase: 'literal' });
    expect(out).toEqual({ host: 'h', username: 'u', password: 'pw-2', privateKey: expect.stringContaining('BEGIN OPENSSH'), passphrase: 'literal' });
    secrets._captured.set('EMPTY', '');
    expect(() => secrets.resolveConnectionSecrets({ password: '$EMPTY' })).toThrow(/\$EMPTY is empty/);
  });
});
