# Vault GitHub Token Buildkite plugin

Sets an environment variable (`GITHUB_TOKEN` by default) to a short-lived
GitHub token before the step's command runs. The token comes from Vault's
`github/` secrets engine, which mints it from a GitHub App installation. The
step needs no GitHub App key and no personal access token: the job pod logs in
to Vault with its own Kubernetes service-account token.

It works on any step, including steps with `skipCheckout`.

## Usage

Pin the plugin to a full commit SHA, never a tag or a branch: a tag can be
moved, and this code runs with Vault access in every job that loads it.

```yaml
steps:
  - label: ':github: Comment on the PR'
    command: scripts/comment.sh
    plugins:
      - https://github.com/StackAdapt/vault-github-token-buildkite-plugin.git#<commit-sha>:
          permission-set: buildkite-web-pr-write
```

## Configuration

| Option | Required | Default | Description |
|---|---|---|---|
| `permission-set` | yes | — | The Vault permission set to read, from `github/token/<set>`. Lowercase letters, digits and dashes. |
| `env-var-name` | no | `GITHUB_TOKEN` | The variable to set. |

Pick the narrowest set the step needs. Sets are defined in Vault, which
decides the repositories and permissions each one's token gets; this plugin
only names one.

## How it works

1. Reads the pod's service-account token from
   `/var/run/secrets/kubernetes.io/serviceaccount/token`.
2. Logs in to Vault's `k8s-runner` auth mount as the role
   `buildkite-github-token`. Vault accepts only a token for the service
   account and namespace that role is bound to.
3. Reads `github/token/<permission-set>`. Vault asks GitHub for an
   installation token limited to the set's repositories and permissions.
4. Exports the token as `env-var-name`. The agent sources the hook, so the
   step's command sees the variable.

Vault revokes the GitHub token when the login that read it expires, after at
most one hour.

## Security

- The repository holds no secrets. Knowing the Vault address, mount and role
  is not enough to log in: Vault needs a service-account token signed by the
  cluster, for the bound service account.
- The Vault address, role and service-account token path are fixed in the
  hook, not read from the environment. Anyone who can start a build can set
  its environment, and could otherwise point the hook at their own server and
  collect the service-account token.
- The JWT and the Vault token go to `curl` on stdin, never as arguments, and
  the GitHub token is never printed.
- The token is registered with `buildkite-agent redactor`, so Buildkite masks
  it in logs whatever `env-var-name` is. Shell tracing (`set -x`) is off while
  the hook runs.
- `curl` speaks HTTPS only (`--proto =https`, TLS 1.2 or later).
- `permission-set` and `env-var-name` are checked before any request, so
  neither can change the Vault path or set an unexpected variable.
- Any failure fails the step with a `+++ :vault:` line naming the stage that
  failed and Vault's error.
- `main` is protected: changes go through a reviewed pull request from a code
  owner, and history can't be rewritten.

## Runtime requirements

- `bash`, `curl` and `jq` on `PATH`.
- A Kubernetes job pod with the service-account token mounted. The hook fails
  on any other agent.
- A `buildkite-agent` that has `redactor add`, to mask the token whatever its
  variable's name. On an agent without it, the hook warns and goes on.

## Development

```sh
shellcheck hooks/*
node --test tests/*.test.mjs
```

The tests source a copy of the hook, pointed at a stub service-account token,
against a fake `curl` and `buildkite-agent`. They need only Node 20 or later.

## Releasing

Merge to `main`, then update callers to the new commit SHA.
