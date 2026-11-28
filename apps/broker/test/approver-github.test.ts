import { ROLES } from "@agent-gh/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { sha256Base64Url } from "../src/crypto.ts";
import { importAppKey } from "../src/github/app-key.ts";
import { GitHubClient } from "../src/github/client.ts";
import { GitHubError } from "../src/github/errors.ts";
import { GitHubOAuth, GitHubOAuthError } from "../src/github/oauth.ts";
import { APPROVER_PERMISSION, mayApprove } from "../src/policy.ts";
import { FakeGitHub, json } from "./fake-github.ts";
import { generateTestKeyPair, type TestKeyPair } from "./keys.ts";

const CLIENT_ID = "Iv23liTESTCLIENT01";
const CLIENT_SECRET = "test-client-secret";
const REDIRECT = "https://broker.test/device/callback";
const VERIFIER = "verifier-verifier-verifier-verifier-verifier-1";

let keys: TestKeyPair;
let appKey: CryptoKey;
beforeAll(async () => {
	keys = await generateTestKeyPair();
	appKey = await importAppKey(keys.pkcs8Pem);
});

function setup() {
	const github = new FakeGitHub({
		clientId: CLIENT_ID,
		clientSecret: CLIENT_SECRET,
		publicKey: keys.publicKey,
		users: [
			{ id: 1, login: "octocat" },
			{ id: 2, login: "maintainer-mia" },
			{ id: 3, login: "writer-wu" },
			{ id: 4, login: "triager-tess" },
			{ id: 5, login: "reader-ray" },
			{ id: 6, login: "outsider-oz" },
		],
		installations: [
			{
				id: 1,
				permissions: ROLES.maintainer,
				repos: [
					{
						id: 10,
						fullName: "acme/docs",
						collaborators: {
							octocat: "admin",
							"maintainer-mia": "maintain",
							"Writer-Wu": "write",
							"triager-tess": "triage",
							"reader-ray": "read",
						},
					},
					{ id: 11, fullName: "acme/api" },
				],
			},
		],
	});
	const oauth = new GitHubOAuth({
		clientId: CLIENT_ID,
		clientSecret: CLIENT_SECRET,
		webUrl: "https://github.com",
		apiUrl: "https://api.github.com",
		fetch: github.fetch,
	});
	const client = new GitHubClient({
		app: { clientId: CLIENT_ID, key: appKey },
		fetch: github.fetch,
	});
	return { github, oauth, client };
}

const calls = (github: FakeGitHub) => github.requests.map((r) => `${r.method} ${r.url.pathname}`);

async function signInAt(github: FakeGitHub, oauth: GitHubOAuth, login: string) {
	const authorize = oauth.authorizeUrl({
		state: "state-1",
		redirectUri: REDIRECT,
		codeChallenge: await sha256Base64Url(VERIFIER),
	});
	return github.authorize(authorize, login).searchParams.get("code") ?? "";
}

describe("GitHubOAuth", () => {
	it("sends the browser to GitHub's authorize page with state and PKCE", async () => {
		const { oauth } = setup();
		const url = new URL(
			oauth.authorizeUrl({ state: "s", redirectUri: REDIRECT, codeChallenge: "c" }),
		);
		expect(url.origin + url.pathname).toBe("https://github.com/login/oauth/authorize");
		expect(Object.fromEntries(url.searchParams)).toEqual({
			client_id: CLIENT_ID,
			redirect_uri: REDIRECT,
			state: "s",
			code_challenge: "c",
			code_challenge_method: "S256",
			allow_signup: "false",
		});
	});

	it("learns who signed in, then revokes the user token", async () => {
		const { github, oauth } = setup();
		const code = await signInAt(github, oauth, "octocat");
		const user = await oauth.identify({ code, redirectUri: REDIRECT, codeVerifier: VERIFIER });
		expect(user).toEqual({ id: 1, login: "octocat" });
		expect(calls(github)).toEqual([
			"POST /login/oauth/access_token",
			"GET /user",
			"DELETE /applications/Iv23liTESTCLIENT01/token",
		]);
		expect(github.requests[0]?.body).toEqual({
			client_id: CLIENT_ID,
			client_secret: CLIENT_SECRET,
			code,
			redirect_uri: REDIRECT,
			code_verifier: VERIFIER,
		});
		expect(github.requests[0]?.headers.get("accept")).toBe("application/json");
		expect(github.liveUserTokens.size).toBe(0);
	});

	it.each([
		["a wrong PKCE verifier", { codeVerifier: "not-the-verifier" }],
		["another redirect URI", { redirectUri: "https://evil.test/device/callback" }],
		["a made-up code", { code: "fakecode999999999999" }],
	])("refuses %s", async (_name, override) => {
		const { github, oauth } = setup();
		const code = await signInAt(github, oauth, "octocat");
		const err = await oauth
			.identify({ code, redirectUri: REDIRECT, codeVerifier: VERIFIER, ...override })
			.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(GitHubOAuthError);
		expect(github.liveUserTokens.size).toBe(0);
	});

	it("refuses a code used twice", async () => {
		const { github, oauth } = setup();
		const code = await signInAt(github, oauth, "octocat");
		await oauth.identify({ code, redirectUri: REDIRECT, codeVerifier: VERIFIER });
		const err = await oauth
			.identify({ code, redirectUri: REDIRECT, codeVerifier: VERIFIER })
			.catch((e: unknown) => e);
		expect((err as GitHubOAuthError).code).toBe("bad_verification_code");
	});

	it("refuses an odd GET /user answer, and still revokes the token", async () => {
		const { github, oauth } = setup();
		const code = await signInAt(github, oauth, "octocat");
		const real = github.fetch;
		const wrapped = new GitHubOAuth({
			clientId: CLIENT_ID,
			clientSecret: CLIENT_SECRET,
			webUrl: "https://github.com",
			apiUrl: "https://api.github.com",
			fetch: async (input, init) => {
				const request = new Request(input, init);
				if (new URL(request.url).pathname === "/user") {
					return json(200, { login: "../admin", id: 1 });
				}
				return real(request);
			},
		});
		const err = await wrapped
			.identify({ code, redirectUri: REDIRECT, codeVerifier: VERIFIER })
			.catch((e: unknown) => e);
		expect((err as GitHubOAuthError).code).toBe("user_lookup_failed");
		expect(github.liveUserTokens.size).toBe(0);
	});

	it("reports GitHub being unreachable as an API error", async () => {
		const oauth = new GitHubOAuth({
			clientId: CLIENT_ID,
			clientSecret: CLIENT_SECRET,
			webUrl: "https://github.com",
			apiUrl: "https://api.github.com",
			fetch: async () => {
				throw new TypeError("network down");
			},
		});
		const err = await oauth
			.identify({ code: "c", redirectUri: REDIRECT, codeVerifier: VERIFIER })
			.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(GitHubError);
	});
});

describe("GitHubClient.getCollaboratorPermission", () => {
	it.each([
		["octocat", "admin"],
		["maintainer-mia", "write"],
		["writer-wu", "write"],
		["triager-tess", "read"],
		["reader-ray", "read"],
		["outsider-oz", "none"],
		["nobody-at-all", "none"],
	])("reads %s as %s", async (login, permission) => {
		const { github, client } = setup();
		expect(await client.getCollaboratorPermission(1, 10, "acme/docs", login)).toBe(permission);
		expect(calls(github)).toEqual([
			"POST /app/installations/1/access_tokens",
			`GET /repos/acme/docs/collaborators/${login}/permission`,
			"DELETE /installation/token",
		]);
		// Asked with a metadata-only token for the one repo, revoked after.
		expect(github.requests[0]?.body).toEqual({
			repository_ids: [10],
			permissions: { metadata: "read" },
		});
		expect(github.requests[1]?.headers.get("authorization")).toMatch(/^Bearer ghs_fake/);
		expect(github.liveTokens.size).toBe(0);
	});

	it("fails for a repo outside the installation, minting nothing", async () => {
		const { github, client } = setup();
		const err = await client
			.getCollaboratorPermission(1, 99, "acme/secrets", "octocat")
			.catch((e: unknown) => e);
		expect((err as GitHubError).kind).toBe("unprocessable");
		expect(github.liveTokens.size).toBe(0);
	});

	it("fails on an answer with no known permission, and revokes the token", async () => {
		const { github } = setup();
		const fake = github.fetch;
		const client2 = new GitHubClient({
			app: { clientId: CLIENT_ID, key: appKey },
			fetch: async (input, init) => {
				const url = new URL(new Request(input, init).url);
				if (url.pathname.endsWith("/permission")) return json(200, { permission: "owner" });
				return fake(input, init);
			},
		});
		const err = await client2
			.getCollaboratorPermission(1, 10, "acme/docs", "octocat")
			.catch((e: unknown) => e);
		expect((err as GitHubError).kind).toBe("api");
		expect(github.liveTokens.size).toBe(0);
	});

	it.each(["", "-octocat", "octo--cat", "octocat-", "a/b", "x".repeat(40)])(
		"refuses the login %j before calling GitHub",
		async (login) => {
			const { github, client } = setup();
			await expect(client.getCollaboratorPermission(1, 10, "acme/docs", login)).rejects.toThrow(
				TypeError,
			);
			expect(github.requests).toEqual([]);
		},
	);
});

describe("approval policy", () => {
	it("matches the plan: read needs read, contributor write, maintainer admin", () => {
		expect(APPROVER_PERMISSION).toEqual({
			read: "read",
			contributor: "write",
			maintainer: "admin",
		});
	});

	it.each([
		["none", "read", false],
		["read", "read", true],
		["read", "contributor", false],
		["write", "contributor", true],
		["write", "maintainer", false],
		["admin", "maintainer", true],
		["admin", "read", true],
	] as const)("%s may approve %s: %s", (have, role, ok) => {
		expect(mayApprove(have, role)).toBe(ok);
	});
});
