# agent-gh

Give an agent access to one GitHub repo with one role, after a human approves it.
Then `git` and `gh` just work, with 1-hour tokens minted on demand.

```sh
agent-gh login --repo acme/docs --role contributor   # a human approves the printed code
git push                                              # works
gh pr create --fill                                   # works
```

agent-gh is a small broker on Cloudflare Workers plus a CLI. The broker holds a
GitHub App key, keeps a revocable session per approved agent, and exchanges it
for short-lived installation tokens scoped to one repo and one role. Self-host it
with your own GitHub App, or use a hosted instance running this same code.

> **Status:** early development. Milestones 1 and 2 are in place: the Worker,
> the D1 schema and the test setup, plus the token minting core (roles, App
> key loading, App JWTs and per-repo installation tokens). Login, webhooks and
> the git and gh integration are not built yet, so nothing above works yet.

## Repo layout

```
apps/broker/            Cloudflare Worker (Hono) + D1
  src/                  routes (today: GET /healthz)
  src/github/           App key loader, App JWT, token minting, typed errors
  scripts/              smoke tests against a real GitHub App
  migrations/           D1 schema migrations
  test/                 vitest tests running in workerd with a local D1
  wrangler.jsonc        Worker and D1 config
packages/cli/           the agent-gh CLI (Node 22, no runtime deps)
packages/shared/        types shared by broker and CLI (roles and permissions)
```

## Local development

You need Node 22 and pnpm 10 (`corepack enable` picks the pinned version).

```sh
pnpm install
pnpm test          # all packages; the broker tests run in workerd and apply migrations
pnpm typecheck     # includes `wrangler types --check`
pnpm lint          # Biome lint + format check (`pnpm format` fixes)
```

Run the broker locally:

```sh
cd apps/broker
pnpm db:migrate:local   # applies migrations/ to a local D1 in .wrangler/
pnpm dev                # wrangler dev on http://localhost:8787
curl localhost:8787/healthz
# {"ok":true,"db":true}
```

No Cloudflare account is needed for any of this: tests and `wrangler dev` use a
local D1. The `d1_databases` entry in `wrangler.jsonc` has no `database_id`
yet; deployment comes in a later milestone.

After changing bindings in `wrangler.jsonc`, run `pnpm --filter broker types` to
regenerate `worker-configuration.d.ts` (CI fails if it is stale).

### Database

`apps/broker/migrations/0001_init.sql` creates:

| Table                | Holds                                                      |
| -------------------- | ---------------------------------------------------------- |
| `installations`      | GitHub App installations and their status                  |
| `repos`              | repos granted to each installation                         |
| `device_codes`       | pending RFC 8628 device logins (device code stored hashed) |
| `sessions`           | approved broker sessions (token stored hashed)             |
| `web_sessions`       | approver browser sessions on the approval page             |
| `webhook_deliveries` | processed webhook delivery ids, for dedupe                 |
| `audit`              | append-only log of logins, mints and revokes               |

Secrets that let someone act are stored only as SHA-256 hashes, and GitHub
tokens are never stored. Add schema changes as new numbered files; never edit an
applied migration.

## Roles

Each role is the exact set of GitHub App permissions sent when minting a
token (`packages/shared/src/roles.ts`). The App asks for the maintainer set at
install; every token is cut down to one repo and one role.

| Role          | contents | pull_requests | issues | actions | checks | workflows |
| ------------- | -------- | ------------- | ------ | ------- | ------ | --------- |
| `read`        | read     | read          | read   | read    | read   | none      |
| `contributor` | write    | write         | write  | read    | read   | none      |
| `maintainer`  | write    | write         | write  | write   | read   | write     |

`metadata: read` is sent with every role. `contributor` has no `workflows`, so
an agent can't change `.github/workflows` to reach the repo's secrets.

## Token minting

`apps/broker/src/github/` holds the minting core:

- `importAppKey(pem)` loads the App private key. Paste the PKCS#1 key GitHub
  downloads (`BEGIN RSA PRIVATE KEY`) as is; PKCS#8 (`BEGIN PRIVATE KEY`) works
  too. The key is imported non-extractable, for RS256 signing only.
- `signAppJwt({ key, clientId })` signs the App JWT: iat 60 s in the past, exp
  540 s ahead, iss the App's client ID.
- `new GitHubClient({ app }).mintInstallationToken(installationId, repoId, role)`
  mints a 1-hour token. It always sends `repository_ids` with the one repo and
  the role's permissions, and refuses a token GitHub scoped wider than asked.
- GitHub 401, 404 and 422 become `GitHubAuthError`, `GitHubNotFoundError` and
  `GitHubValidationError`; anything else is `GitHubApiError`. Each has a
  stable `kind`, GitHub's message and request id, and never a token.

Tests run against a fake GitHub (`apps/broker/test/fake-github.ts`) that checks
the App JWT and each installation's repos and permissions the way GitHub does.
Keys are generated per test run; none are committed.

### Smoke test with a real App

`pnpm --filter broker smoke:mint` mints, uses and revokes a token per role
against a real App installed on a scratch repo. It prints permissions and
expiry, never the token.

```sh
cd apps/broker
AGENT_GH_SMOKE_KEY_FILE=./app.private-key.pem \
AGENT_GH_SMOKE_CLIENT_ID=Iv23li... \
AGENT_GH_SMOKE_INSTALLATION_ID=12345678 \
AGENT_GH_SMOKE_REPO_ID=$(gh api repos/OWNER/REPO --jq .id) \
pnpm smoke:mint
```

Keep the key file outside the repo; `*.pem` is gitignored as a backstop.

## License

[Apache-2.0](LICENSE)
