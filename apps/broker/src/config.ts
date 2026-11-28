import { importAppKey } from "./github/app-key.ts";
import { GitHubClient } from "./github/client.ts";
import { GitHubOAuth } from "./github/oauth.ts";
import type { Policy } from "./policy.ts";
import type { LimitName, RateLimiter } from "./rate-limit.ts";

/**
 * What the broker takes from outside the Worker's env: the fetch used to
 * reach GitHub, the clock, the rate limiters and the policy. Tests swap
 * them; in production they default to the global fetch, Date.now, the
 * Worker's rate limit bindings and the built-in policy.
 */
export interface BrokerDeps {
	fetch?: typeof fetch;
	/** Current time in milliseconds. */
	now?: () => number;
	/** Rate limiters by name; a missing one uses the Worker's binding. */
	rateLimits?: Partial<Record<LimitName, RateLimiter>>;
	/** Which roles are allowed where. Defaults to the built-in policy. */
	policy?: Policy;
}

export interface Clock {
	/** Milliseconds. */
	ms(): number;
	/** Whole Unix seconds. */
	s(): number;
}

export function clockFrom(deps: BrokerDeps): Clock {
	const now = deps.now ?? Date.now;
	return { ms: now, s: () => Math.floor(now() / 1000) };
}

/** Thrown when a secret the broker needs is not set; routes answer 500. */
export class ConfigError extends Error {
	override readonly name = "ConfigError";
}

function requireSecret(env: Env, name: "GH_APP_KEY" | "GH_APP_CLIENT_ID" | "GH_APP_CLIENT_SECRET") {
	const value = env[name];
	if (typeof value !== "string" || value.trim() === "") {
		throw new ConfigError(`${name} is not set`);
	}
	return value.trim();
}

/** GITHUB_API_URL, defaulting to github.com's API. */
export function githubApiUrl(env: Env): string {
	return (env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, "");
}

/** GITHUB_URL, defaulting to github.com. */
export function githubWebUrl(env: Env): string {
	return (env.GITHUB_URL || "https://github.com").replace(/\/+$/, "");
}

// Importing the key costs a little; keep the last one per isolate.
let cachedKey: { pem: string; key: Promise<CryptoKey> } | undefined;

function appKey(pem: string): Promise<CryptoKey> {
	if (cachedKey?.pem !== pem) {
		const key = importAppKey(pem);
		cachedKey = { pem, key };
		// Don't keep a failed import around.
		key.catch(() => {
			if (cachedKey?.key === key) cachedKey = undefined;
		});
	}
	return cachedKey.key;
}

/** A GitHubClient acting as the App, from the Worker's secrets. */
export async function appClientFromEnv(env: Env, deps: BrokerDeps): Promise<GitHubClient> {
	const clientId = requireSecret(env, "GH_APP_CLIENT_ID");
	const key = await appKey(requireSecret(env, "GH_APP_KEY"));
	return new GitHubClient({
		app: { clientId, key },
		apiUrl: githubApiUrl(env),
		...(deps.fetch ? { fetch: deps.fetch } : {}),
		...(deps.now ? { now: deps.now } : {}),
	});
}

/** The App's OAuth client, for the approver's GitHub sign-in. */
export function oauthFromEnv(env: Env, deps: BrokerDeps): GitHubOAuth {
	return new GitHubOAuth({
		clientId: requireSecret(env, "GH_APP_CLIENT_ID"),
		clientSecret: requireSecret(env, "GH_APP_CLIENT_SECRET"),
		webUrl: githubWebUrl(env),
		apiUrl: githubApiUrl(env),
		...(deps.fetch ? { fetch: deps.fetch } : {}),
	});
}
