import { env } from "cloudflare:workers";
import { DEVICE_CODE_GRANT_TYPE, ROLES } from "@agent-gh/shared";
import { createApp } from "../src/app.ts";
import { setInstallationStatus, upsertInstallation, upsertRepos } from "../src/registry.ts";
import { FakeGitHub, type FakeInstallation, type FakeUser } from "./fake-github.ts";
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
}

export async function makeHarness(
	// Cloned, so a test can change who has access without touching other tests.
	installations: FakeInstallation[] = structuredClone([ACME]),
	envOverrides: { [K in keyof Env]?: unknown } = {},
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
	const app = createApp({ fetch: github.fetch, now: () => now });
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
