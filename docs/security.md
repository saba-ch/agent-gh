# Security

## What the broker holds

- **The App's private key** (`GH_APP_KEY`). Whoever has it can mint tokens for
  every repo the App is installed on, with every permission the App has. It
  lives only as a Worker secret and, for the deploy, as an Actions secret.
  Rotate it in the App settings if it might have leaked, then redeploy.
- **Session tokens**, stored as SHA-256 hashes only. A session lasts 8 hours
  and is rechecked on every `POST /token`: live, installation active, repo
  still installed, role allowed.
- **No GitHub tokens.** Installation tokens are minted per call, scoped to one
  repo and the role's permissions, live 1 hour, and are never stored. The
  approver's GitHub user token is used once for the permission check, then
  dropped.
- **An audit log** in D1: every login, approval, denial, mint, revoke and
  webhook event, with who and from where.

## Who can approve

The approver signs in with GitHub on the broker's page and must have the
role's permission on the repo: `read` needs read, `contributor` needs write,
`maintainer` needs admin. The page shows the repo, role, machine, IP, country
and the code to match; approve only a code you started yourself.

## What a role can do

`contributor` has no `workflows` permission, so it can't change
`.github/workflows` to reach the repo's Actions secrets. `maintainer` can, so
give it only to agents you'd trust with those secrets.

## Turning access off

- One agent: `agent-gh logout` on its machine, which also deletes its live
  token.
- Every agent on a repo: remove the repo from the App's installation. The
  webhook revokes the sessions; the next `POST /token` also finds the repo
  gone.
- Everything: suspend or uninstall the App. A token already minted lives until
  it expires (at most 1 hour) unless deleted.

## Deploy secrets

The deploy workflow runs only when started by hand, never on a pull request,
so a fork or PR can't reach the App key or the Cloudflare token. The Cloudflare
token needs only Workers and D1 on one account.

## Known gaps

See [Known gaps](../README.md#known-gaps) in the README.
