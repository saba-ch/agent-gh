import { type Permissions, ROLE_NAMES, ROLES } from "@agent-gh/shared";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { importAppKey } from "../src/github/app-key.ts";
import { GITHUB_API_VERSION, GitHubClient, USER_AGENT } from "../src/github/client.ts";
import {
	GitHubApiError,
	GitHubAuthError,
	GitHubError,
	GitHubNotFoundError,
	GitHubScopeError,
	GitHubValidationError,
} from "../src/github/errors.ts";
import { FakeGitHub, json } from "./fake-github.ts";
import { decodeJwt, verifyJwt } from "./jwt-verify.ts";
import { generateTestKeyPair, type TestKeyPair } from "./keys.ts";

const CLIENT_ID = "Iv23liTESTCLIENT01";
const NOW_MS = Date.UTC(2026, 10, 28, 12, 0, 0);
const INSTALLATION_ID = 123;
const REPO_ID = 456;
const OTHER_REPO_ID = 789;

let keys: TestKeyPair;
let appKey: CryptoKey;
let github: FakeGitHub;
let client: GitHubClient;

beforeAll(async () => {
	keys = await generateTestKeyPair();
	appKey = await importAppKey(keys.pkcs1Pem);
});

function makeFake(installationPermissions: Permissions = ROLES.maintainer) {
	return new FakeGitHub({
		clientId: CLIENT_ID,
		publicKey: keys.publicKey,
		now: () => NOW_MS,
		installations: [
			{
				id: INSTALLATION_ID,
				permissions: installationPermissions,
				repos: [
					{ id: REPO_ID, fullName: "acme/docs" },
					{ id: OTHER_REPO_ID, fullName: "acme/secrets" },
				],
			},
			{ id: 999, permissions: ROLES.read, repos: [{ id: 1000, fullName: "other/repo" }] },
		],
	});
}

function makeClient(fake: FakeGitHub, overrides: { key?: CryptoKey; clientId?: string } = {}) {
	return new GitHubClient({
		app: { clientId: overrides.clientId ?? CLIENT_ID, key: overrides.key ?? appKey },
		fetch: fake.fetch,
		now: () => NOW_MS,
	});
}

async function mintError(promise: Promise<unknown>): Promise<GitHubError> {
	const err = await promise.then(
		() => {
			throw new Error("expected the mint to fail");
		},
		(e: unknown) => e,
	);
	expect(err).toBeInstanceOf(GitHubError);
	return err as GitHubError;
}

beforeEach(() => {
	github = makeFake();
	client = makeClient(github);
});

describe("mintInstallationToken: the mint request", () => {
	it.each(ROLE_NAMES)("sends exactly one repo and the %s role's permissions", async (role) => {
		await client.mintInstallationToken(INSTALLATION_ID, REPO_ID, role);
		expect(github.requests).toHaveLength(1);
		expect(github.requests[0]?.body).toEqual({
			repository_ids: [REPO_ID],
			permissions: ROLES[role],
		});
	});

	it("never asks for workflows on read or contributor", async () => {
		for (const role of ["read", "contributor"] as const) {
			await client.mintInstallationToken(INSTALLATION_ID, REPO_ID, role);
		}
		await client.mintInstallationToken(INSTALLATION_ID, REPO_ID, "maintainer");
		const bodies = github.requests.map((r) => r.body as { permissions: Permissions });
		expect(bodies[0]?.permissions).not.toHaveProperty("workflows");
		expect(bodies[1]?.permissions).not.toHaveProperty("workflows");
		expect(bodies[1]?.permissions).toMatchObject({ contents: "write", pull_requests: "write" });
		expect(bodies[2]?.permissions.workflows).toBe("write");
	});

	it("posts to the installation's access_tokens endpoint with GitHub's headers", async () => {
		await client.mintInstallationToken(INSTALLATION_ID, REPO_ID, "contributor");
		const req = github.requests[0];
		expect(req?.method).toBe("POST");
		expect(req?.url.href).toBe(
			`https://api.github.com/app/installations/${INSTALLATION_ID}/access_tokens`,
		);
		expect(req?.headers.get("accept")).toBe("application/vnd.github+json");
		expect(req?.headers.get("x-github-api-version")).toBe(GITHUB_API_VERSION);
		expect(req?.headers.get("user-agent")).toBe(USER_AGENT);
		expect(req?.headers.get("content-type")).toBe("application/json");
	});

	it("authenticates with an App JWT signed by the App key", async () => {
		await client.mintInstallationToken(INSTALLATION_ID, REPO_ID, "read");
		const auth = github.requests[0]?.headers.get("authorization") ?? "";
		expect(auth).toMatch(/^Bearer /);
		const jwt = auth.slice("Bearer ".length);
		expect(await verifyJwt(jwt, keys.publicKey)).toBe(true);
		const nowS = NOW_MS / 1000;
		expect(decodeJwt(jwt).claims).toEqual({ iat: nowS - 60, exp: nowS + 540, iss: CLIENT_ID });
	});

	it("uses a custom API URL, as GitHub Enterprise Server needs", async () => {
		const ghes = new GitHubClient({
			app: { clientId: CLIENT_ID, key: appKey },
			fetch: github.fetch,
			apiUrl: "https://ghe.example.com/api/v3/",
			now: () => NOW_MS,
		});
		await ghes.mintInstallationToken(INSTALLATION_ID, REPO_ID, "read");
		expect(github.requests[0]?.url.href).toBe(
			`https://ghe.example.com/api/v3/app/installations/${INSTALLATION_ID}/access_tokens`,
		);
	});

	it("refuses bad ids and roles before calling GitHub", async () => {
		const bad: [number, number, string][] = [
			[0, REPO_ID, "read"],
			[-1, REPO_ID, "read"],
			[1.5, REPO_ID, "read"],
			[Number.NaN, REPO_ID, "read"],
			[2 ** 53, REPO_ID, "read"],
			[INSTALLATION_ID, 0, "read"],
			[INSTALLATION_ID, Number.POSITIVE_INFINITY, "read"],
			[INSTALLATION_ID, REPO_ID, "admin"],
			[INSTALLATION_ID, REPO_ID, ""],
		];
		for (const [installationId, repoId, role] of bad) {
			await expect(
				client.mintInstallationToken(installationId, repoId, role as "read"),
			).rejects.toThrow(TypeError);
		}
		expect(github.requests).toHaveLength(0);
	});
});

describe("mintInstallationToken: the minted token", () => {
	it("returns the token, its expiry, permissions and repo", async () => {
		const minted = await client.mintInstallationToken(INSTALLATION_ID, REPO_ID, "contributor");
		expect(minted.token).toMatch(/^ghs_fake/);
		expect(minted.expiresAt).toBe("2026-11-28T13:00:00Z");
		expect(minted.permissions).toEqual(ROLES.contributor);
		expect(minted.repositoryId).toBe(REPO_ID);
	});

	it("accepts a token with fewer permissions than asked for", async () => {
		github.respondWith(() =>
			json(201, {
				token: "ghs_narrow",
				expires_at: "2026-11-28T13:00:00Z",
				permissions: { metadata: "read", contents: "read" },
				repository_selection: "selected",
				repositories: [{ id: REPO_ID }],
			}),
		);
		const minted = await client.mintInstallationToken(INSTALLATION_ID, REPO_ID, "contributor");
		expect(minted.permissions).toEqual({ metadata: "read", contents: "read" });
	});

	const goodBody = {
		token: "ghs_SHOULD_NOT_LEAK_0123456789",
		expires_at: "2026-11-28T13:00:00Z",
		permissions: ROLES.contributor,
		repository_selection: "selected",
		repositories: [{ id: REPO_ID }],
	};

	it.each([
		["for every repo", "contributor", { repository_selection: "all" }],
		[
			"for an extra repo",
			"contributor",
			{ repositories: [{ id: REPO_ID }, { id: OTHER_REPO_ID }] },
		],
		["for a different repo", "contributor", { repositories: [{ id: OTHER_REPO_ID }] }],
		["for no repo", "contributor", { repositories: [] }],
		[
			"with workflows",
			"contributor",
			{ permissions: { ...ROLES.contributor, workflows: "write" } },
		],
		["with a higher level", "read", { permissions: { ...ROLES.read, contents: "write" } }],
		[
			"with an unknown permission",
			"read",
			{ permissions: { ...ROLES.read, administration: "read" } },
		],
	] as const)("refuses a token GitHub scoped wider than asked: %s", async (_name, role, patch) => {
		github.respondWith(() => json(201, { ...goodBody, ...patch }));
		const err = await mintError(client.mintInstallationToken(INSTALLATION_ID, REPO_ID, role));
		expect(err).toBeInstanceOf(GitHubScopeError);
		expect(err.kind).toBe("scope_mismatch");
		expect(err.message).not.toContain(goodBody.token);
		expect(JSON.stringify(err)).not.toContain(goodBody.token);
	});

	it.each([
		["isn't JSON", () => new Response("<html>oops</html>", { status: 201 })],
		["is an array", () => json(201, [])],
		["has no token", () => json(201, { ...goodBody, token: "" })],
		["has a bad expiry", () => json(201, { ...goodBody, expires_at: "soon" })],
		["has no permissions", () => json(201, { ...goodBody, permissions: null })],
		["has non-string permissions", () => json(201, { ...goodBody, permissions: { contents: 1 } })],
		["has no repository_selection", () => json(201, { ...goodBody, repository_selection: 1 })],
		["has no repositories", () => json(201, { ...goodBody, repositories: undefined })],
		["has a repo without an id", () => json(201, { ...goodBody, repositories: [{}] })],
	])("refuses a 201 response that %s", async (_name, respond) => {
		github.respondWith(respond);
		const err = await mintError(client.mintInstallationToken(INSTALLATION_ID, REPO_ID, "read"));
		expect(err).toBeInstanceOf(GitHubApiError);
		expect(err.kind).toBe("api");
		expect(err.status).toBe(201);
		expect(err.message).not.toContain(goodBody.token);
	});
});

describe("mintInstallationToken: GitHub errors", () => {
	it("maps 401 to GitHubAuthError when the App key is wrong", async () => {
		const other = await generateTestKeyPair();
		const wrongKey = makeClient(github, { key: await importAppKey(other.pkcs8Pem) });
		const err = await mintError(wrongKey.mintInstallationToken(INSTALLATION_ID, REPO_ID, "read"));
		expect(err).toBeInstanceOf(GitHubAuthError);
		expect(err.kind).toBe("unauthorized");
		expect(err.status).toBe(401);
		expect(err.githubMessage).toBe("A JSON web token could not be decoded");
		expect(err.requestId).toBe("FAKE:REQ:1");
	});

	it("maps 401 to GitHubAuthError when the client ID is wrong", async () => {
		const wrongId = makeClient(github, { clientId: "Iv23liSOMEONEELSE" });
		const err = await mintError(wrongId.mintInstallationToken(INSTALLATION_ID, REPO_ID, "read"));
		expect(err).toBeInstanceOf(GitHubAuthError);
	});

	it("maps 404 to GitHubNotFoundError for an unknown installation", async () => {
		const err = await mintError(client.mintInstallationToken(424242, REPO_ID, "read"));
		expect(err).toBeInstanceOf(GitHubNotFoundError);
		expect(err.kind).toBe("not_found");
		expect(err.status).toBe(404);
		expect(err.message).toContain("installation 424242");
	});

	it("maps 422 to GitHubValidationError for a repo outside the installation", async () => {
		const err = await mintError(client.mintInstallationToken(INSTALLATION_ID, 1000, "read"));
		expect(err).toBeInstanceOf(GitHubValidationError);
		expect(err.kind).toBe("unprocessable");
		expect(err.status).toBe(422);
		expect(err.githubMessage).toContain("not accessible");
	});

	it("maps 422 to GitHubValidationError when the installation lacks the role's permissions", async () => {
		github = makeFake(ROLES.contributor);
		client = makeClient(github);
		await expect(
			client.mintInstallationToken(INSTALLATION_ID, REPO_ID, "contributor"),
		).resolves.toBeDefined();
		const err = await mintError(
			client.mintInstallationToken(INSTALLATION_ID, REPO_ID, "maintainer"),
		);
		expect(err).toBeInstanceOf(GitHubValidationError);
		expect(err.githubMessage).toBe(
			"The permissions requested are not granted to this installation.",
		);
	});

	it.each([403, 409, 429, 500, 502, 503])("maps %i to GitHubApiError", async (status) => {
		github.respondWith(() => json(status, { message: `status ${status}` }));
		const err = await mintError(client.mintInstallationToken(INSTALLATION_ID, REPO_ID, "read"));
		expect(err).toBeInstanceOf(GitHubApiError);
		expect(err.kind).toBe("api");
		expect(err.status).toBe(status);
		expect(err.githubMessage).toBe(`status ${status}`);
	});

	it("treats a 200 as an error, since a mint answers 201", async () => {
		github.respondWith(() => json(200, { message: "unexpected" }));
		const err = await mintError(client.mintInstallationToken(INSTALLATION_ID, REPO_ID, "read"));
		expect(err).toBeInstanceOf(GitHubApiError);
		expect(err.status).toBe(200);
	});

	it("doesn't follow redirects", async () => {
		github.respondWith(
			() => new Response(null, { status: 307, headers: { location: "https://evil.test/" } }),
		);
		const err = await mintError(client.mintInstallationToken(INSTALLATION_ID, REPO_ID, "read"));
		expect(err).toBeInstanceOf(GitHubApiError);
		expect(err.status).toBe(307);
		expect(github.requests).toHaveLength(1);
	});

	it("handles error bodies that aren't JSON and trims long messages", async () => {
		github.respondWith(() => new Response("<html>bad gateway</html>", { status: 502 }));
		let err = await mintError(client.mintInstallationToken(INSTALLATION_ID, REPO_ID, "read"));
		expect(err.githubMessage).toBeUndefined();
		expect(err.message).toContain("(502)");

		github.respondWith(() => json(422, { message: `x${"y".repeat(500)}\n\nz` }));
		err = await mintError(client.mintInstallationToken(INSTALLATION_ID, REPO_ID, "read"));
		expect(err.githubMessage?.length).toBe(200);
		expect(err.githubMessage).not.toContain("\n");
	});

	it("wraps network failures in GitHubApiError with no status", async () => {
		const offline = new GitHubClient({
			app: { clientId: CLIENT_ID, key: appKey },
			fetch: async () => {
				throw new TypeError("network down");
			},
			now: () => NOW_MS,
		});
		const err = await mintError(offline.mintInstallationToken(INSTALLATION_ID, REPO_ID, "read"));
		expect(err).toBeInstanceOf(GitHubApiError);
		expect(err.status).toBeNull();
		expect((err.cause as Error).message).toBe("network down");
	});

	it("never puts the App JWT in an error", async () => {
		const err = await mintError(client.mintInstallationToken(424242, REPO_ID, "read"));
		const jwt = github.requests[0]?.headers.get("authorization")?.slice("Bearer ".length) ?? "";
		expect(jwt.length).toBeGreaterThan(100);
		const signature = jwt.split(".")[2] ?? "";
		expect(err.message).not.toContain(signature);
		expect(JSON.stringify(err)).not.toContain(signature);
	});
});
