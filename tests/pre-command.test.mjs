// Runs the hook the way the Buildkite agent does (sourced by bash), against a
// fake curl. No dependencies: `node --test`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const HOOK = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../hooks/pre-command',
);
const JWT_PATH = '/var/run/secrets/kubernetes.io/serviceaccount/token';

// Logs each call's arguments and stdin, and answers from login/read files
// ("<body>\n<status>"), like `curl -w '\n%{http_code}'`.
const FAKE_CURL = `#!/bin/bash
url="\${@: -1}"
stdin="$(cat)"
printf '%s\\n' "$*" >>"$STUB/argv"
printf '%s\\n' "$stdin" >>"$STUB/stdin"
case "$url" in
  */v1/auth/k8s-runner/login) cat "$STUB/login" ;;
  */v1/github/token/*) printf '%s\\n' "$url" >>"$STUB/reads"; cat "$STUB/read" ;;
  *) printf '{}\\n404' ;;
esac
`;

// Records what `buildkite-agent redactor add` receives; fails if $STUB/redactor-fails exists.
const FAKE_AGENT = `#!/bin/bash
printf '%s\\n' "$*" >>"$STUB/agent-argv"
cat >>"$STUB/agent-stdin"
[[ ! -e "$STUB/redactor-fails" ]]
`;

describe('vault-github-token pre-command', () => {
  let stub;

  beforeEach(() => {
    stub = mkdtempSync(path.join(tmpdir(), 'vault-github-token-'));
    mkdirSync(path.join(stub, 'bin'));
    writeFileSync(path.join(stub, 'bin', 'curl'), FAKE_CURL);
    chmodSync(path.join(stub, 'bin', 'curl'), 0o755);
    writeFileSync(path.join(stub, 'bin', 'buildkite-agent'), FAKE_AGENT);
    chmodSync(path.join(stub, 'bin', 'buildkite-agent'), 0o755);
    writeFileSync(path.join(stub, 'sa-token'), 'sa.jwt.value\n');
    // The hook fixes the JWT path, so tests run a copy that reads the stub's.
    writeFileSync(
      path.join(stub, 'hook'),
      readFileSync(HOOK, 'utf8').replace(JWT_PATH, path.join(stub, 'sa-token')),
    );
    writeFileSync(
      path.join(stub, 'login'),
      '{"auth":{"client_token":"hvs.vault-token"}}\n200',
    );
    writeFileSync(
      path.join(stub, 'read'),
      '{"data":{"token":"ghs_from_vault"}}\n200',
    );
  });

  afterEach(() => {
    rmSync(stub, { recursive: true, force: true });
  });

  // Sources the hook as the agent does, then prints both variables the way
  // the step's command would see them.
  const run = (
    set,
    env = {},
    script = '. "$HOOK" && echo "GITHUB_TOKEN=$GITHUB_TOKEN GH_TOKEN=$GH_TOKEN"',
  ) =>
    spawnSync('bash', ['-c', script], {
        encoding: 'utf8',
        env: {
          PATH: `${path.join(stub, 'bin')}:${process.env.PATH}`,
          HOOK: path.join(stub, 'hook'),
          STUB: stub,
          ...(set
            ? { BUILDKITE_PLUGIN_VAULT_GITHUB_TOKEN_PERMISSION_SET: set }
            : {}),
          ...env,
        },
      });
  const file = (name) => readFileSync(path.join(stub, name), 'utf8');
  const tryFile = (name) => {
    try {
      return file(name);
    } catch {
      return '';
    }
  };

  it("logs in as buildkite-github-token and exports the set's token", () => {
    const result = run('buildkite-web-read');

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /GITHUB_TOKEN=ghs_from_vault/);
    assert.deepEqual(JSON.parse(file('stdin').split('\n')[0]), {
      role: 'buildkite-github-token',
      jwt: 'sa.jwt.value',
    });
    assert.equal(
      file('reads'),
      'https://vault.stackadapt.dev/v1/github/token/buildkite-web-read\n',
    );
    assert.match(file('stdin'), /X-Vault-Token: hvs\.vault-token/);
  });

  it('ignores Vault address, role and JWT path set in the environment', () => {
    const result = run('buildkite-web-read', {
      VAULT_ADDR: 'https://attacker.example',
      VAULT_GITHUB_TOKEN_ROLE: 'other-role',
      VAULT_K8S_TOKEN_FILE: path.join(stub, 'missing'),
    });

    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(file('argv'), /attacker\.example/);
    assert.match(file('argv'), /https:\/\/vault\.stackadapt\.dev\/v1\/auth\/k8s-runner\/login/);
    assert.equal(JSON.parse(file('stdin').split('\n')[0]).role, 'buildkite-github-token');
  });

  it('registers the token with the redactor on stdin', () => {
    run('buildkite-web-read');

    assert.equal(file('agent-argv'), 'redactor add\n');
    assert.equal(file('agent-stdin'), 'ghs_from_vault');
  });

  it('still sets the token, with a warning, when the redactor fails', () => {
    writeFileSync(path.join(stub, 'redactor-fails'), '');
    const result = run('buildkite-web-read');

    assert.equal(result.status, 0);
    assert.match(result.stdout, /GITHUB_TOKEN=ghs_from_vault/);
    assert.match(result.stderr, /Couldn't register the token/);
  });

  it('keeps the token out of set -x tracing, and restores tracing', () => {
    const result = run(
      'buildkite-web-read',
      {},
      'set -x; . "$HOOK"; case $- in *x*) echo XTRACE_ON ;; esac',
    );

    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /ghs_from_vault/);
    assert.doesNotMatch(result.stderr, /hvs\.vault-token/);
    assert.match(result.stdout, /XTRACE_ON/);
  });

  it('only lets curl use HTTPS', () => {
    run('buildkite-web-read');

    for (const call of file('argv').trim().split('\n')) {
      assert.match(call, /--proto =https/);
    }
  });

  it('keeps the JWT and the Vault token out of arguments, and never prints the token', () => {
    const result = run('buildkite-web-read');

    assert.doesNotMatch(file('argv'), /sa\.jwt\.value/);
    assert.doesNotMatch(file('argv'), /hvs\.vault-token/);
    assert.doesNotMatch(
      result.stdout.replace('GITHUB_TOKEN=ghs_from_vault', ''),
      /ghs_from_vault/,
    );
    assert.doesNotMatch(result.stderr, /ghs_from_vault/);
  });

  it('sets the variable named by env-var-name', () => {
    const result = run('buildkite-web-read', {
      BUILDKITE_PLUGIN_VAULT_GITHUB_TOKEN_ENV_VAR_NAME: 'GH_TOKEN',
    });

    assert.match(result.stdout, /GITHUB_TOKEN= GH_TOKEN=ghs_from_vault/);
  });

  for (const set of ['../sys/seal', 'buildkite-web-read?x=1', 'Web Read']) {
    it(`refuses the permission-set ${JSON.stringify(set)} before calling Vault`, () => {
      const result = run(set);

      assert.equal(result.status, 1);
      assert.match(result.stderr, /permission-set must be/);
      assert.equal(tryFile('argv'), '');
    });
  }

  it('refuses an env-var-name that is not a variable name', () => {
    const result = run('buildkite-web-read', {
      BUILDKITE_PLUGIN_VAULT_GITHUB_TOKEN_ENV_VAR_NAME: 'PATH=/tmp:X',
    });

    assert.equal(result.status, 1);
    assert.match(result.stderr, /env-var-name must be/);
    assert.equal(tryFile('argv'), '');
  });

  it("fails with Vault's error when the login is refused", () => {
    writeFileSync(
      path.join(stub, 'login'),
      '{"errors":["invalid role name \\"buildkite-github-token\\""]}\n400',
    );
    const result = run('buildkite-web-read');

    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /Vault login as role buildkite-github-token failed: HTTP 400: invalid role name/,
    );
    assert.doesNotMatch(result.stdout, /GITHUB_TOKEN=/);
  });

  it('fails when the login returns no Vault token', () => {
    writeFileSync(path.join(stub, 'login'), '{"auth":{}}\n200');
    const result = run('buildkite-web-read');

    assert.equal(result.status, 1);
    assert.match(result.stderr, /returned no token/);
    assert.equal(tryFile('reads'), '');
  });

  it("fails with Vault's error when the policy can't read the set", () => {
    writeFileSync(
      path.join(stub, 'read'),
      '{"errors":["1 error occurred:\\n\\t* permission denied\\n\\n"]}\n403',
    );
    const result = run('buildkite-web-read');

    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /Reading github\/token\/buildkite-web-read failed: HTTP 403/,
    );
  });

  it('fails without a service-account token', () => {
    rmSync(path.join(stub, 'sa-token'));
    const result = run('buildkite-web-read');

    assert.equal(result.status, 1);
    assert.match(result.stderr, /No service-account token/);
  });

  it('fails without a permission-set', () => {
    const result = run('');

    assert.equal(result.status, 1);
    assert.match(result.stderr, /needs a permission-set/);
  });
});
