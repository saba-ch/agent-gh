/**
 * Smoke test against a real GitHub App: mint a token per role for one repo,
 * check it reaches that repo, then revoke it. Confirms GitHub accepts our App
 * JWT and our per-repo, per-permission mint body. It prints no token.
 *
 * Needs a real App installed on a scratch repo (milestone 7). Run from
 * apps/broker:
 *
 *   AGENT_GH_SMOKE_KEY_FILE=./app.private-key.pem \
 *   AGENT_GH_SMOKE_CLIENT_ID=Iv23li... \
 *   AGENT_GH_SMOKE_INSTALLATION_ID=12345678 \
 *   AGENT_GH_SMOKE_REPO_ID=$(gh api repos/OWNER/REPO --jq .id) \
 *   pnpm smoke:mint
 *
 * Optional: AGENT_GH_SMOKE_ROLES=read,contributor (default: all three) and
 * AGENT_GH_SMOKE_API_URL for GitHub Enterprise Server.
 *
 * Runs on Node 22.18+ with built-in TypeScript type stripping.
 */
import { readFileSync } from "node:fs";
import { isRoleName, ROLE_NAMES, type RoleName } from "@agent-gh/shared";
import { importAppKey } from "../src/github/app-key.ts";
import {
	GITHUB_API_URL,
	GITHUB_API_VERSION,
	GitHubClient,
	USER_AGENT,
} from "../src/github/client.ts";

function required(name: string): string {
	const value = process.env[name];
	if (!value) {
		console.error(`smoke:mint: set ${name} (see the comment at the top of scripts/smoke-mint.ts)`);
		process.exit(2);
	}
	return value;
}

function positiveInt(name: string): number {
	const value = Number(required(name));
	if (!Number.isSafeInteger(value) || value <= 0) {
		console.error(`smoke:mint: ${name} must be a positive integer`);
		process.exit(2);
	}
	return value;
}

const key = await importAppKey(readFileSync(required("AGENT_GH_SMOKE_KEY_FILE"), "utf8"));
const clientId = required("AGENT_GH_SMOKE_CLIENT_ID");
const installationId = positiveInt("AGENT_GH_SMOKE_INSTALLATION_ID");
const repoId = positiveInt("AGENT_GH_SMOKE_REPO_ID");
const apiUrl = (process.env.AGENT_GH_SMOKE_API_URL ?? GITHUB_API_URL).replace(/\/+$/, "");
const roles: RoleName[] = [];
for (const raw of (process.env.AGENT_GH_SMOKE_ROLES ?? ROLE_NAMES.join(",")).split(",")) {
	const role = raw.trim();
	if (!isRoleName(role)) {
		console.error(`smoke:mint: unknown role ${JSON.stringify(role)}`);
		process.exit(2);
	}
	roles.push(role);
}

const client = new GitHubClient({ app: { clientId, key }, apiUrl });

function tokenHeaders(token: string): Record<string, string> {
	return {
		Accept: "application/vnd.github+json",
		Authorization: `Bearer ${token}`,
		"User-Agent": USER_AGENT,
		"X-GitHub-Api-Version": GITHUB_API_VERSION,
	};
}

let failed = false;
for (const role of roles) {
	try {
		const minted = await client.mintInstallationToken(installationId, repoId, role);
		console.log(`${role}: minted, expires ${minted.expiresAt}`);
		console.log(`${role}: permissions ${JSON.stringify(minted.permissions)}`);

		const repo = await fetch(`${apiUrl}/repositories/${repoId}`, {
			headers: tokenHeaders(minted.token),
		});
		const repoName = repo.ok ? ((await repo.json()) as { full_name?: string }).full_name : "";
		console.log(`${role}: GET /repositories/${repoId} -> ${repo.status} ${repoName ?? ""}`);
		if (!repo.ok) failed = true;

		const revoke = await fetch(`${apiUrl}/installation/token`, {
			method: "DELETE",
			headers: tokenHeaders(minted.token),
		});
		console.log(`${role}: DELETE /installation/token -> ${revoke.status} (204 expected)`);
		if (revoke.status !== 204) failed = true;
	} catch (err) {
		failed = true;
		const e = err as Error & { kind?: string };
		console.error(`${role}: FAILED ${e.name}${e.kind ? ` (${e.kind})` : ""}: ${e.message}`);
	}
}

process.exit(failed ? 1 : 0);
