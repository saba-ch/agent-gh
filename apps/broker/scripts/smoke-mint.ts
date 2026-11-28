/**
 * Smoke test against a real GitHub App: mint a token per role for one repo,
 * check it reaches that repo, then revoke it. Confirms GitHub accepts our App
 * JWT and our per-repo, per-permission mint body. It prints no token.
 *
 * Needs a real App installed on a scratch repo. Run from apps/broker:
 *
 *   AGENT_GH_SMOKE_KEY_FILE=./app.private-key.pem \
 *   AGENT_GH_SMOKE_CLIENT_ID=Iv23li... \
 *   AGENT_GH_SMOKE_REPO=OWNER/REPO \
 *   pnpm smoke:mint
 *
 * The installation and repo id are looked up from AGENT_GH_SMOKE_REPO with the
 * App's own credentials. To skip the lookup, set AGENT_GH_SMOKE_INSTALLATION_ID
 * and AGENT_GH_SMOKE_REPO_ID instead. AGENT_GH_SMOKE_KEY may hold the PEM
 * itself in place of AGENT_GH_SMOKE_KEY_FILE (the smoke-mint workflow does
 * this, from a repo secret).
 *
 * Optional: AGENT_GH_SMOKE_ROLES=read,contributor (default: all three) and
 * AGENT_GH_SMOKE_API_URL for GitHub Enterprise Server.
 *
 * Runs on Node 22.18+ with built-in TypeScript type stripping.
 */
import { readFileSync } from "node:fs";
import { isRoleName, permissionsFor, ROLE_NAMES, type RoleName } from "@agent-gh/shared";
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

function appKeyPem(): string {
	const inline = process.env.AGENT_GH_SMOKE_KEY;
	if (inline) return inline;
	return readFileSync(required("AGENT_GH_SMOKE_KEY_FILE"), "utf8");
}

const key = await importAppKey(appKeyPem());
const clientId = required("AGENT_GH_SMOKE_CLIENT_ID");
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

// In GitHub Actions, hide each token from the log even if something prints it.
const inActions = process.env.GITHUB_ACTIONS === "true";
function mask(secret: string): void {
	if (inActions) console.log(`::add-mask::${secret}`);
}

let installationId: number;
let repoId: number;
const repoName = process.env.AGENT_GH_SMOKE_REPO;
if (repoName) {
	try {
		const installation = await client.getRepoInstallation(repoName);
		console.log(
			`lookup: ${repoName} is on installation ${installation.id} (${installation.accountType} ${installation.accountLogin}${installation.suspended ? ", SUSPENDED" : ""})`,
		);
		installationId = installation.id;
		const repo = await client.lookupInstalledRepo(installationId, repoName);
		console.log(`lookup: ${repo.fullName} has repo id ${repo.id}`);
		repoId = repo.id;
	} catch (err) {
		const e = err as Error & { kind?: string };
		console.error(`lookup: FAILED ${e.name}${e.kind ? ` (${e.kind})` : ""}: ${e.message}`);
		process.exit(1);
	}
} else {
	installationId = positiveInt("AGENT_GH_SMOKE_INSTALLATION_ID");
	repoId = positiveInt("AGENT_GH_SMOKE_REPO_ID");
}

/** Permissions the role asked for that GitHub left out or lowered. */
function missingPermissions(
	role: RoleName,
	granted: Readonly<Record<string, string | undefined>>,
): string[] {
	return Object.entries(permissionsFor(role))
		.filter(([name, level]) => granted[name] !== level)
		.map(([name, level]) => `${name}:${level}`);
}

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
		mask(minted.token);
		console.log(
			`${role}: minted for repo ${minted.repositoryId} only, expires ${minted.expiresAt}`,
		);
		console.log(`${role}: permissions ${JSON.stringify(minted.permissions)}`);
		const missing = missingPermissions(role, minted.permissions);
		if (missing.length > 0) {
			console.error(`${role}: GitHub left out or lowered ${missing.join(", ")}`);
			failed = true;
		}

		const repo = await fetch(`${apiUrl}/repositories/${repoId}`, {
			headers: tokenHeaders(minted.token),
		});
		const seenName = repo.ok ? ((await repo.json()) as { full_name?: string }).full_name : "";
		console.log(`${role}: GET /repositories/${repoId} -> ${repo.status} ${seenName ?? ""}`);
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
