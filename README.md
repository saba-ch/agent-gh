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

> **Status:** early development. Milestone 1 (skeleton and CI) is in place:
> the Worker, the D1 schema and the test setup. Login, token minting, webhooks
> and the git and gh integration are not built yet, so nothing above works yet.

## Repo layout

```
apps/broker/            Cloudflare Worker (Hono) + D1
  src/                  routes (today: GET /healthz)
  migrations/           D1 schema migrations
  test/                 vitest tests running in workerd with a local D1
  wrangler.jsonc        Worker and D1 config
packages/cli/           the agent-gh CLI (Node 22, no runtime deps)
packages/shared/        types shared by broker and CLI (roles)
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

## License

[Apache-2.0](LICENSE)
