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

describe('vault-github-token pre-command', () => {
  let stub;

  beforeEach(() => {
    stub = mkdtempSync(path.join(tmpdir(), 'vault-github-token-'));
    mkdirSync(path.join(stub, 'bin'));
    writeFileSync(path.join(stub, 'bin', 'curl'), FAKE_CURL);
    chmodSync(path.join(stub, 'bin', 'curl'), 0o755);
    writeFileSync(path.join(stub, 'sa-token'), 'sa.jwt.value\n');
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
  const run = (set, env = {}) =>
    spawnSync(
      'bash',
      ['-c', '. "$HOOK" && echo "GITHUB_TOKEN=$GITHUB_TOKEN GH_TOKEN=$GH_TOKEN"'],
      {
        encoding: 'utf8',
        env: {
          PATH: `${path.join(stub, 'bin')}:${process.env.PATH}`,
          HOOK,
          STUB: stub,
          VAULT_ADDR: 'https://vault.example',
          VAULT_K8S_TOKEN_FILE: path.join(stub, 'sa-token'),
          ...(set
            ? { BUILDKITE_PLUGIN_VAULT_GITHUB_TOKEN_PERMISSION_SET: set }
            : {}),
          ...env,
        },
      },
    );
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
      'https://vault.example/v1/github/token/buildkite-web-read\n',
    );
    assert.match(file('stdin'), /X-Vault-Token: hvs\.vault-token/);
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
    const result = run('buildkite-web-read', {
      VAULT_K8S_TOKEN_FILE: path.join(stub, 'missing'),
    });

    assert.equal(result.status, 1);
    assert.match(result.stderr, /No service-account token/);
  });

  it('fails without a permission-set', () => {
    const result = run('');

    assert.equal(result.status, 1);
    assert.match(result.stderr, /needs a permission-set/);
  });
});
