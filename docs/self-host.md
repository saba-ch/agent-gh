# Self-hosting the broker

The broker is one Cloudflare Worker with one D1 database. You need a
Cloudflare account, a GitHub App, and a GitHub repo to deploy from (a fork of
this one works).

## 1. Cloudflare

1. Note your account ID (Workers & Pages, right-hand side).
2. Make an API token from the **Edit Cloudflare Workers** template and add
   **Account → D1 → Edit**. Scope it to that one account.
3. Open Workers & Pages once if the account has never used Workers, so it has
   a `workers.dev` subdomain.

## 2. The GitHub App

Make an App under the account or org that owns the repos agents will use.
Either fill in `app-manifest.json` (replace `BROKER_HOST`) and register it with
GitHub's [manifest flow](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest),
or set it up by hand:

| Setting           | Value                                                                           |
| ----------------- | ------------------------------------------------------------------------------- |
| Callback URL      | `https://BROKER_HOST/device/callback`                                           |
| Webhook           | active, URL `https://BROKER_HOST/webhooks/github`                               |
| Webhook secret    | a random value, e.g. `openssl rand -hex 32`                                     |
| Repo permissions  | Contents, Pull requests, Issues, Actions, Workflows: read & write; Checks: read |
| Events            | none needed (installation events are always sent)                               |
| Where installable | only this account, unless others will use your broker                           |

Then generate a client secret and a private key, and install the App on the
repos agents may ask for. Each role is cut down from these permissions at mint
time, so the App needs all of them on every install. `BROKER_HOST` is
`agent-gh-broker.<your-subdomain>.workers.dev` unless you add a custom domain;
the deploy prints it.

## 3. Repo settings

In your copy of this repo, Settings → Secrets and variables → Actions:

| Kind     | Name                    | Value                    |
| -------- | ----------------------- | ------------------------ |
| secret   | `CLOUDFLARE_API_TOKEN`  | the token from step 1    |
| variable | `CLOUDFLARE_ACCOUNT_ID` | your account ID          |
| secret   | `AGH_PRIVATE_KEY`       | the App's `.pem`, as is  |
| variable | `AGH_CLIENT_ID`         | the App's client ID      |
| secret   | `AGH_CLIENT_SECRET`     | the App's client secret  |
| secret   | `AGH_WEBHOOK_SECRET`    | the App's webhook secret |

## 4. Deploy

Run the **Deploy broker** workflow. It makes the `agent-gh` D1 database if it
is missing (location hint `weur`; change it in `deploy.yml`), applies the
migrations, deploys the Worker with its four secrets, and checks `/healthz`.
The run's summary shows the broker URL and the two App URLs.

To deploy from your own machine instead:

```sh
cd apps/broker
pnpm exec wrangler d1 create agent-gh   # once
pnpm exec wrangler d1 migrations apply agent-gh --remote
pnpm exec wrangler deploy --secrets-file secrets.json   # then delete secrets.json
```

`secrets.json` holds `GH_APP_KEY`, `GH_APP_CLIENT_ID`, `GH_APP_CLIENT_SECRET`
and `GH_WEBHOOK_SECRET`. After the first deploy, `wrangler secret put` changes
one secret at a time.

## 5. Use it

```sh
agent-gh login --broker https://BROKER_HOST --repo OWNER/REPO --role contributor
```

Or put `broker = "https://BROKER_HOST"` in `~/.config/agent-gh/config.toml`.
See [security.md](security.md) for what the broker holds and what to watch.
