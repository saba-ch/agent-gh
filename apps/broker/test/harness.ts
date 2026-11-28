import { env } from "cloudflare:workers";
import { DEVICE_CODE_GRANT_TYPE, ROLES } from "@agent-gh/shared";
import { createApp } from "../src/app.ts";
import { decideDeviceCode, findPendingByUserCode } from "../src/device/store.ts";
import type { Policy } from "../src/policy.ts";
import { setInstallationStatus, upsertInstallation, upsertRepos } from "../src/registry.ts";
import { FakeGitHub, type FakeInstallation, type FakeUser } from "./fake-github.ts";
import { type FakeRateLimiter, fakeRateLimits } from "./fake-rate-limit.ts";
import { generateTestKeyPair, type TestKeyPair } from "./keys.ts";
import { testEnv } from "./test-env.ts";

/**
 * A broker wired to a fake GitHub and a fake clock, for route tests. Requests
 * go through the real Hono app with the test Worker's D1.
 */

export const ORIGIN = "https://broker.test";
export const START_MS = Date.UTC(2026, 10, 28, 12, 0, 0);

let keys: TestKeyPair | undefined;

export const ACME: FakeInstallation = {
	id: 1,
	permissions: ROLES.maintainer,
	account: { login: "acme", type: "Organization" },
	repos: [
		{
			id: 10,
			fullName: "acme/docs",
			collaborators: { octocat: "admin", "writer-wu": "write", "reader-ray": "read" },
		},
		{ id: 11, fullName: "acme/api", collaborators: { octocat: "admin" } },
	],
};

export const USERS: FakeUser[] = [
	{ id: 1, login: "octocat" },
	{ id: 3, login: "writer-wu" },
	{ id: 5, login: "reader-ray" },
	{ id: 6, login: "outsider-oz" },
];

export interface Harness {
	github: FakeGitHub;
	installations: FakeInstallation[];
	/** Current fake time in ms. */
	nowMs(): number;
	nowS(): number;
	advance(seconds: number): void;
	request(path: string, init?: RequestInit): Promise<Response>;
	env: Env;
	/** The fake rate limiters, with production limits on the fake clock. */
	limits: Record<"token" | "deviceCode" | "codeEntry", FakeRateLimiter>;
}

export interface HarnessOptions {
	policy?: Policy;
}

export async function makeHarness(
	// Cloned, so a test can change who has access without touching other tests.
	installations: FakeInstallation[] = structuredClone([ACME]),
	envOverrides: { [K in keyof Env]?: unknown } = {},
	options: HarnessOptions = {},
): Promise<Harness> {
	keys ??= await generateTestKeyPair();
	let now = START_MS;
	const github = new FakeGitHub({
		clientId: env.GH_APP_CLIENT_ID,
		clientSecret: env.GH_APP_CLIENT_SECRET,
		publicKey: keys.publicKey,
		installations,
		users: USERS,
		now: () => now,
	});
	const limits = fakeRateLimits(() => now);
	const app = createApp({
		fetch: github.fetch,
		now: () => now,
		rateLimits: limits,
		...(options.policy ? { policy: options.policy } : {}),
	});
	const workerEnv = testEnv({ GH_APP_KEY: keys.pkcs1Pem, ...envOverrides });
	return {
		github,
		installations,
		nowMs: () => now,
		nowS: () => Math.floor(now / 1000),
		advance(seconds) {
			now += seconds * 1000;
		},
		request: async (path, init) => app.request(`${ORIGIN}${path}`, init, workerEnv),
		env: workerEnv,
		limits,
	};
}

/** Puts an installation and its repos in the registry, as webhooks would. */
export async function register(
	installation: FakeInstallation,
	now: number,
	status: "active" | "suspended" = "active",
): Promise<void> {
	const account = installation.account ?? { login: "acme", type: "Organization" };
	await env.DB.batch([
		upsertInstallation(
			env.DB,
			{
				id: installation.id,
				accountLogin: account.login,
				accountType: account.type as "Organization",
				initialStatus: status,
			},
			now,
		),
		...upsertRepos(env.DB, installation.id, installation.repos, now),
		setInstallationStatus(env.DB, installation.id, status, now),
	]);
}

export function jsonPost(body: unknown, headers: Record<string, string> = {}): RequestInit {
	return {
		method: "POST",
		headers: { "content-type": "application/json", ...headers },
		body: JSON.stringify(body),
	};
}

export function formPost(
	fields: Record<string, string>,
	headers: Record<string, string> = {},
): RequestInit {
	return {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
		body: new URLSearchParams(fields).toString(),
	};
}

export async function startLogin(
	h: Harness,
	body: Record<string, unknown> = { repo: "acme/docs", role: "contributor", machine: "laptop" },
	headers: Record<string, string> = {},
) {
	const res = await h.request("/device/code", jsonPost(body, headers));
	if (res.status !== 200)
		throw new Error(`/device/code answered ${res.status}: ${await res.text()}`);
	return (await res.json()) as {
		device_code: string;
		user_code: string;
		verification_uri: string;
		verification_uri_complete: string;
		expires_in: number;
		interval: number;
	};
}

export async function poll(h: Harness, deviceCode: string) {
	const res = await h.request(
		"/device/token",
		formPost({ grant_type: DEVICE_CODE_GRANT_TYPE, device_code: deviceCode }),
	);
	return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/**
 * A whole device login, approved straight in the store (the approval page
 * has its own tests): returns the session token the agent ends up holding.
 */
export async function loginSession(
	h: Harness,
	body: Record<string, unknown> = { repo: "acme/docs", role: "contributor", machine: "laptop" },
	approver = "octocat",
): Promise<{ token: string; sessionId: string }> {
	const started = await startLogin(h, body, { "cf-connecting-ip": "198.51.100.1" });
	const code = await findPendingByUserCode(env.DB, started.user_code, h.nowS());
	if (!code) throw new Error("loginSession: no pending code");
	if (!(await decideDeviceCode(env.DB, code, "approved", approver, h.nowS()))) {
		throw new Error("loginSession: approval failed");
	}
	const polled = await poll(h, started.device_code);
	if (polled.status !== 200) throw new Error(`loginSession: poll answered ${polled.status}`);
	return {
		token: polled.body.access_token as string,
		sessionId: polled.body.session_id as string,
	};
}

/** Calls POST /token with a session token. */
export async function mintToken(h: Harness, token: string, headers: Record<string, string> = {}) {
	const res = await h.request("/token", {
		method: "POST",
		headers: { authorization: `Bearer ${token}`, ...headers },
	});
	return { res, status: res.status, body: (await res.json()) as Record<string, unknown> };
}
