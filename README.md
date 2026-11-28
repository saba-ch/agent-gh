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

> **Status:** early development. Milestones 1 to 5 are in place: the Worker,
> the D1 schema and the test setup; the token minting core (roles, App key
> loading, App JWTs and per-repo installation tokens); the GitHub webhook that
> keeps the installation registry current and revokes sessions when access is
> removed; device login with the approval page, which ends in a broker
> session; and the token exchange (`POST /token`), logout, the audit log and
> rate limits. The CLI with its git and gh integration is not built yet, so
> the commands above don't work yet.

## Repo layout

```
apps/broker/            Cloudflare Worker (Hono) + D1
  src/                  app and routes, registry, sessions, config, crypto,
                        policy, rate limits
  src/device/           device login API (POST /device/code, POST /device/token)
  src/web/              approval page, approver sign-in and browser sessions
  src/token/            token exchange and logout (POST /token, DELETE /session)
  src/github/           App key loader, App JWT, token minting, OAuth, typed errors
  src/webhooks/         webhook signature check and event handling
  scripts/              local fake GitHub, smoke tests against a real GitHub App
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

For `wrangler dev`, copy `.dev.vars.example` to `.dev.vars` (gitignored), or
let `pnpm dev:fake-github --write-dev-vars` write it (see
[Trying device login locally](#trying-device-login-locally)). No Cloudflare
account is needed for any of this: tests and `wrangler dev` use a local D1. The
`d1_databases` entry in `wrangler.jsonc` has no `database_id` yet; deployment
comes in a later milestone.

After changing bindings in `wrangler.jsonc`, run `pnpm --filter broker types` to
regenerate `worker-configuration.d.ts` (CI fails if it is stale).

### Database

`apps/broker/migrations/0001_init.sql` creates the tables below, and
`0002_web_session_sign_in.sql` adds the OAuth PKCE verifier and the pending
user code to `web_sessions`.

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
against a real App installed on a scratch repo. It looks up the installation
and repo id with the App's own credentials, checks each token covers only that
repo with exactly the role's permissions, and prints permissions and expiry,
never the token.

```sh
cd apps/broker
AGENT_GH_SMOKE_KEY_FILE=./app.private-key.pem \
AGENT_GH_SMOKE_CLIENT_ID=Iv23li... \
AGENT_GH_SMOKE_REPO=OWNER/REPO \
pnpm smoke:mint
```

The same test runs on GitHub Actions with the manual-only
`.github/workflows/smoke-mint.yml`, so the key never leaves GitHub. It reads
the secret `AGH_PRIVATE_KEY` and the variables `AGH_CLIENT_ID` and
`AGH_TEST_REPO`. The App must have every permission the maintainer role mints
with (see `packages/shared/src/roles.ts`), or GitHub refuses each mint with 422.

Keep the key file outside the repo; `*.pem` is gitignored as a backstop.

## Webhooks and the installation registry

The App's webhook URL is `POST /webhooks/github`, and its webhook secret is the
Worker secret `GH_WEBHOOK_SECRET` (declared in `wrangler.jsonc`).

- Every delivery must carry a valid `X-Hub-Signature-256` (HMAC SHA-256 of the
  raw body), checked in constant time with `crypto.subtle.verify` before
  anything else. A bad or missing signature gets 401. Without a secret
  configured, every delivery is refused.
- Each delivery is applied once. Its `X-GitHub-Delivery` id is recorded in the
  same D1 batch as its writes, so a replay or redelivery answers 200 with
  `"duplicate": true` and changes nothing, and a failed batch records nothing.
- Events the broker doesn't handle get 204 and leave no trace.

| Event                       | Action                     | Effect                                           |
| --------------------------- | -------------------------- | ------------------------------------------------ |
| `installation`              | `created`                  | store the installation and its repos             |
| `installation`              | `new_permissions_accepted` | refresh the installation                         |
| `installation`              | `unsuspend`                | mark it active (revoked sessions stay revoked)   |
| `installation`              | `suspend`                  | mark it suspended, revoke its sessions           |
| `installation`              | `deleted`                  | mark it deleted, drop its repos, revoke sessions |
| `installation_repositories` | `added`                    | store the repos                                  |
| `installation_repositories` | `removed`                  | drop the repos, revoke sessions on them          |

Each event writes an audit row, and each revoked session one more
(`session.revoked`, actor `github`). A deleted installation id is never used
again, since GitHub gives a reinstall a new id, so a late or out of order
delivery can't bring it back.

When the registry has no row for a repo (a missed webhook), `resolveRepo` asks
GitHub with `GET /repos/{owner}/{repo}/installation`, then learns the repo's id
by minting a `metadata: read` token for that one repo, which it revokes at once.
The answer is saved, so a missed webhook never blocks a login.

Test fixtures follow the payloads in GitHub's webhook docs and are signed in
the tests. Real deliveries get checked against them with a real App later.

## Device login

An agent logs in with the OAuth 2.0 device flow (RFC 8628), and a human with
access to the repo approves it on the broker's approval page.

1. `POST /device/code` with `repo`, `role` and an optional `machine` (form or
   JSON). The broker checks the App is installed on the repo (asking GitHub if
   the registry has no row) and answers with a `device_code`, a `user_code`
   like `BCDF-GHJK`, `verification_uri` (`/device`),
   `verification_uri_complete`, `expires_in` (600) and `interval` (5).
   Unknown repo: 404 `repo_not_installed`; suspended installation: 403
   `installation_suspended`.
2. The agent prints the code and link, then polls `POST /device/token` with
   `grant_type=urn:ietf:params:oauth:grant-type:device_code` and the
   `device_code`. Answers are the RFC 8628 errors: `authorization_pending`,
   `slow_down` (polling faster than the interval adds 5 s to it, up to 60 s),
   `access_denied` and `expired_token`; an unknown or used code is
   `invalid_grant`.
3. Once approved, the first poll gets the session: `access_token` (`agh_` plus
   32 random bytes), `expires_in` (8 hours), `session_id`, `repo`, `role` and
   `approver`. A code gives one session, once. The session is written in the
   same D1 batch that consumes the code, and only if the App still has the
   repo and the installation is active; otherwise the poll gets `access_denied`.

User codes are 8 letters from `BCDFGHJKLMNPQRSTVWXZ` (no vowels, so codes
don't spell words). Device codes and session tokens are 32 random bytes and
only their SHA-256 is stored.

### The approval page

`GET /device` asks the approver to sign in with GitHub, through the App's own
OAuth (`GH_APP_CLIENT_ID` and `GH_APP_CLIENT_SECRET`), with `state` and PKCE.
The broker reads the GitHub user once, then revokes the user's OAuth token; it
keeps only the login and user id.

The browser session lives in D1 (`web_sessions`) behind a `__Host-agh_web`
cookie (HttpOnly, Secure, SameSite=Lax, 15 minutes); D1 holds only the cookie's
SHA-256. Signing in replaces the session with a new id and CSRF token. Every
`POST /device` needs that CSRF token and, when the browser sends an Origin
header, this broker's origin. Pages send `no-store`, a CSP with no scripts and
`frame-ancestors 'none'`.

After the approver types the code, the page shows the code, repo, role and its
permissions, the machine name the agent gave, the agent's IP and country, when
it asked and when the code expires, then Approve and Deny.

Who may approve: the broker asks GitHub for the approver's permission on the
repo with `GET /repos/{owner}/{repo}/collaborators/{username}/permission`,
using an installation token cut down to `metadata: read` on that one repo
(revoked straight after). That endpoint gives the approver's effective
permission, including what comes through teams and org roles.

| Role asked    | Approver needs on GitHub |
| ------------- | ------------------------ |
| `read`        | read                     |
| `contributor` | write (or maintain)      |
| `maintainer`  | admin                    |

The check runs when the code is reviewed and again on Approve or Deny, and the
App must still have the repo. A refused approver gets 403 and an audit row
(`login.forbidden`). Approving writes `login.approved`, denying
`login.denied`, and the first poll after approval `session.created`.

### Secrets

| Name                   | What                                                  |
| ---------------------- | ----------------------------------------------------- |
| `GH_APP_KEY`           | the App's private key PEM (PKCS#1 or PKCS#8)          |
| `GH_APP_CLIENT_ID`     | the App's client ID (App JWT issuer and OAuth client) |
| `GH_APP_CLIENT_SECRET` | the App's OAuth client secret, for approver sign-in   |
| `GH_WEBHOOK_SECRET`    | the App's webhook secret                              |

`wrangler.jsonc` declares all four as required secrets. The vars `GITHUB_URL`
and `GITHUB_API_URL` default to github.com and api.github.com.

### Trying device login locally

`pnpm dev:fake-github` serves the tests' fake GitHub on port 8788, with one
installation on `acme/docs` and an approver `octocat` with admin access whose
GitHub sign-in succeeds at once. Each run makes a new dev-only App key.

```sh
cd apps/broker
pnpm dev:fake-github --write-dev-vars   # writes .dev.vars for this run, then serves
pnpm db:migrate:local
pnpm dev                                # in another terminal

curl -s localhost:8787/device/code -d repo=acme/docs -d role=contributor -d machine=laptop
# open verification_uri_complete in a browser, sign in, review, approve
curl -s localhost:8787/device/token \
  -d grant_type=urn:ietf:params:oauth:grant-type:device_code -d device_code=...
# then exchange the session for a (fake) installation token, and log out
curl -s -X POST localhost:8787/token -H "authorization: Bearer agh_..."
curl -s -X DELETE localhost:8787/session -H "authorization: Bearer agh_..."
```

The `__Host-` cookie needs HTTPS, which browsers waive for `localhost`.

## Token exchange and logout

The agent holds a broker session token (`agh_…`) for one repo and one role.
It never holds anything long-lived from GitHub.

`POST /token` with `Authorization: Bearer agh_…` and no body mints a fresh
1-hour installation token for the session's repo and role:

```json
{
	"token": "ghs_…",
	"expires_at": "2026-11-28T14:00:00Z",
	"repo": "acme/docs",
	"role": "contributor",
	"permissions": { "metadata": "read", "contents": "write", "…": "…" },
	"session_id": "…",
	"session_expires_at": "2026-11-28T21:00:00Z"
}
```

Every call rechecks everything before minting, and mints nothing when a check
fails:

| Check                                | Refused with                        |
| ------------------------------------ | ----------------------------------- |
| a known session token                | 401 `invalid_token`                 |
| under the session's rate limit       | 429 `rate_limited`                  |
| not revoked                          | 401 `session_revoked`               |
| not expired (8 hours after approval) | 401 `session_expired`               |
| installation not suspended           | 403 `installation_suspended`        |
| installation active and has the repo | 403 `repo_not_installed`            |
| the policy still allows the role     | 403 `role_not_allowed`              |
| GitHub mints as asked                | 403 as above, or 502 `github_error` |

401s carry `WWW-Authenticate: Bearer realm="agent-gh", error="invalid_token"`,
and every reply is `no-store`. When the registry no longer has the repo or the
installation, the session is revoked for good (`session.revoked`, actor
`broker`): GitHub gives a reinstall a new id, and a repo that comes back needs
a new login. When only GitHub says so (a 404 or 422 on the mint, with no
webhook yet), the call is refused and the session kept, since the registry
changes only through webhooks. The error types are in
`packages/shared/src/token.ts`.

The GitHub token is handed out and forgotten: it is never stored or logged.
Its `token.minted` audit row is written before the reply, and if that write
fails the token is revoked at GitHub and the call fails. A token already
minted keeps working until it expires, at most an hour, even past logout or
the session's end; the CLI deletes its own live token with
`DELETE /installation/token` on logout. Calls are keyed by repo id, so a
renamed repo keeps working.

`DELETE /session` with the same header revokes the session (204), writing
`session.revoked` with reason `logout`, actor `agent`. Logging out again, or
out of an expired session, is also 204 and writes nothing. An unknown token
gets 401.

### Policy

`src/policy.ts` holds the built-in policy: every role on every installed repo,
plus the approver permissions above. It is checked when a login starts
(`POST /device/code` answers 403 `role_not_allowed`) and on every mint, so a
stricter policy applies to live sessions at their next mint. An org-level
`agent-gh.yml` comes after the MVP.

## Rate limits

Three Workers Rate Limiting bindings, declared in `wrangler.jsonc` (a test keeps
them in sync with `src/rate-limit.ts`):

| Where                       | Key        | Limit       | Over the limit     |
| --------------------------- | ---------- | ----------- | ------------------ |
| `POST /token`               | session id | 30 per 60 s | 429 `rate_limited` |
| `POST /device/code`         | client IP  | 10 per 60 s | 429 `rate_limited` |
| `POST /device` (code entry) | approver   | 10 per 60 s | 429 page           |

All send `Retry-After: 60`. Counts are per Cloudflare location and approximate,
which is enough to stop a runaway client or a guessing script. `/device/code`
counts every request before reading it, so bad requests and probes for repos
count too. Code entry counts only signed-in POSTs that pass the CSRF check.
If a binding fails at call time the call goes through and the failure is
logged; a binding missing from the config is a 500. The limits sit behind a
small `RateLimiter` interface, and tests use a fixed-window fake on the fake
clock. For a self-hosted broker, each `namespace_id` only has to be unique in
your Cloudflare account.

## Audit log

The `audit` table is append-only. Each row has the time, event, session id
(when there is one), repo, role, actor and a JSON `detail`. No row holds a
token.

| Event                                           | Actor                       | Written when                                       |
| ----------------------------------------------- | --------------------------- | -------------------------------------------------- |
| `login.approved`                                | approver                    | a human approves a code                            |
| `login.denied`                                  | approver                    | a human denies a code                              |
| `login.forbidden`                               | approver                    | someone without the repo permission tries          |
| `login.cancelled`                               | `github`                    | the App lost the repo between approval and poll    |
| `session.created`                               | approver                    | the first poll after approval                      |
| `token.minted`                                  | `agent`                     | every token handed out (expiry, permissions)       |
| `token.denied`                                  | `agent`                     | a known session is refused (detail has the reason) |
| `session.revoked`                               | `agent`, `github`, `broker` | logout, webhooks, or a repo gone at mint           |
| `installation.*`, `installation_repositories.*` | GitHub user who did it      | webhook events                                     |

Refusals that name no session (an unknown token) and 429s write nothing, so
nobody can fill the log by hammering an endpoint.

## Known gaps

- `POST /device/code` answers 404 for a repo the App isn't on and 200 for one
  it is, so anyone can learn whether the App is installed on a given repo
  name. Hiding it would leave agents polling for a login that can never be
  approved; the per-IP limit slows bulk probing instead.
- On a public repo, anyone with read access (everyone) can approve a `read`
  login, which then holds a token for that repo with the role's read
  permissions.

## License

[Apache-2.0](LICENSE)
