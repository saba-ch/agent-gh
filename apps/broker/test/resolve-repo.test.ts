import { env } from "cloudflare:workers";
import { ROLES } from "@agent-gh/shared";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { importAppKey } from "../src/github/app-key.ts";
import { GitHubClient, isRepoFullName } from "../src/github/client.ts";
import { GitHubError } from "../src/github/errors.ts";
import { setInstallationStatus, upsertInstallation, upsertRepos } from "../src/registry.ts";
import { resolveRepo } from "../src/resolve-repo.ts";
import { allRows, resetDb } from "./db.ts";
import { FakeGitHub, type FakeInstallation, json } from "./fake-github.ts";
import { generateTestKeyPair, type TestKeyPair } from "./keys.ts";

const CLIENT_ID = "Iv23liTESTCLIENT01";
const NOW_MS = Date.UTC(2026, 10, 28, 12, 0, 0);
const NOW = NOW_MS / 1000;
const db = env.DB;

let keys: TestKeyPair;
let appKey: CryptoKey;

beforeAll(async () => {
	keys = await generateTestKeyPair();
	appKey = await importAppKey(keys.pkcs1Pem);
});

const ACME: FakeInstallation = {
	id: 1,
	permissions: ROLES.maintainer,
	account: { login: "acme", type: "Organization" },
	repos: [
		{ id: 10, fullName: "acme/docs" },
		{ id: 11, fullName: "acme/api" },
	],
};

function setup(installations: FakeInstallation[] = [ACME]) {
	const github = new FakeGitHub({
		clientId: CLIENT_ID,
		publicKey: keys.publicKey,
		now: () => NOW_MS,
		installations,
	});
	const client = new GitHubClient({
		app: { clientId: CLIENT_ID, key: appKey },
		fetch: github.fetch,
		now: () => NOW_MS,
	});
	return { github, client };
}

const calls = (github: FakeGitHub) => github.requests.map((r) => `${r.method} ${r.url.pathname}`);

beforeEach(resetDb);

describe("isRepoFullName", () => {
	it.each(["acme/docs", "Acme-Inc/my.repo_1", "a/b", "octocat/.github"])("accepts %s", (name) => {
		expect(isRepoFullName(name)).toBe(true);
	});

	it.each([
		"acme",
		"acme/",
		"/docs",
		"acme/docs/extra",
		"acme/..",
		"acme/.",
		"-acme/docs",
		"acme/do cs",
		"acme/docs?x=1",
		"acme%2Fdocs/x",
		`acme/${"x".repeat(101)}`,
		`${"a".repeat(40)}/docs`,
	])("rejects %s", (name) => {
		expect(isRepoFullName(name)).toBe(false);
	});
});

describe("GitHubClient.getRepoInstallation", () => {
	it("asks GitHub as the App and returns the installation", async () => {
		const { github, client } = setup();
		expect(await client.getRepoInstallation("acme/docs")).toEqual({
			id: 1,
			accountLogin: "acme",
			accountType: "Organization",
			suspended: false,
		});
		expect(calls(github)).toEqual(["GET /repos/acme/docs/installation"]);
		const req = github.requests[0];
		expect(req?.headers.get("authorization")).toMatch(/^Bearer ey/);
		expect(req?.headers.get("content-type")).toBeNull();
		expect(req?.body).toBeUndefined();
	});

	it("maps a repo without the App to GitHubNotFoundError", async () => {
		const { client } = setup();
		const err = await client.getRepoInstallation("acme/nope").catch((e: unknown) => e);
		expect(err).toBeInstanceOf(GitHubError);
		expect((err as GitHubError).kind).toBe("not_found");
	});

	it("refuses a name that isn't owner/name before calling GitHub", async () => {
		const { github, client } = setup();
		await expect(client.getRepoInstallation("acme/../../app")).rejects.toThrow(TypeError);
		expect(github.requests).toEqual([]);
	});
});

describe("GitHubClient.lookupInstalledRepo", () => {
	it("mints a metadata-only token for the one repo by name, then revokes it", async () => {
		const { github, client } = setup();
		expect(await client.lookupInstalledRepo(1, "acme/API")).toEqual({
			id: 11,
			fullName: "acme/api",
		});
		expect(calls(github)).toEqual([
			"POST /app/installations/1/access_tokens",
			"DELETE /installation/token",
		]);
		expect(github.requests[0]?.body).toEqual({
			repositories: ["API"],
			permissions: { metadata: "read" },
		});
		// The revoke used the lookup token, and no minted token is left alive.
		expect(github.requests[1]?.headers.get("authorization")).toMatch(/^Bearer ghs_fake/);
		expect(github.liveTokens.size).toBe(0);
	});

	it("maps a repo outside the installation to GitHubValidationError and mints nothing", async () => {
		const { github, client } = setup();
		const err = await client.lookupInstalledRepo(1, "acme/secrets").catch((e: unknown) => e);
		expect((err as GitHubError).kind).toBe("unprocessable");
		expect(github.liveTokens.size).toBe(0);
	});

	it("revokes the token even when GitHub's answer is refused", async () => {
		const { github, client } = setup();
		github.respondWith((req) => {
			if (req.method === "DELETE") {
				github.liveTokens.delete("ghs_wide");
				return new Response(null, { status: 204 });
			}
			github.liveTokens.add("ghs_wide");
			return json(201, {
				token: "ghs_wide",
				expires_at: "2026-11-28T13:00:00Z",
				permissions: { metadata: "read", contents: "write" },
				repository_selection: "selected",
				repositories: [{ id: 10, full_name: "acme/docs" }],
			});
		});
		const err = await client.lookupInstalledRepo(1, "acme/docs").catch((e: unknown) => e);
		expect((err as GitHubError).kind).toBe("scope_mismatch");
		expect(calls(github).at(-1)).toBe("DELETE /installation/token");
		expect(github.liveTokens.size).toBe(0);
	});

	it("refuses a token that covers another repo than the one named", async () => {
		const { client, github } = setup();
		github.respondWith((req) =>
			req.method === "DELETE"
				? new Response(null, { status: 204 })
				: json(201, {
						token: "ghs_other",
						expires_at: "2026-11-28T13:00:00Z",
						permissions: { metadata: "read" },
						repository_selection: "selected",
						repositories: [{ id: 99, full_name: "acme/secrets" }],
					}),
		);
		const err = await client.lookupInstalledRepo(1, "acme/docs").catch((e: unknown) => e);
		expect(err).toBeInstanceOf(GitHubError);
		expect((err as Error).message).not.toContain("ghs_other");
	});

	it("still returns the repo when the revoke fails", async () => {
		const { github } = setup();
		const real = github.fetch;
		const flaky: typeof fetch = async (input, init) => {
			if (new Request(input, init).method === "DELETE") throw new Error("network down");
			return real(input, init);
		};
		const c = new GitHubClient({
			app: { clientId: CLIENT_ID, key: appKey },
			fetch: flaky,
			now: () => NOW_MS,
		});
		expect(await c.lookupInstalledRepo(1, "acme/docs")).toEqual({ id: 10, fullName: "acme/docs" });
	});
});

describe("resolveRepo", () => {
	it("answers from the registry without calling GitHub", async () => {
		const { github, client } = setup();
		await db.batch([
			upsertInstallation(
				db,
				{ id: 1, accountLogin: "acme", accountType: "Organization", initialStatus: "active" },
				NOW,
			),
			...upsertRepos(db, 1, [{ id: 10, fullName: "acme/docs" }], NOW),
		]);
		expect(await resolveRepo(db, client, "ACME/docs", NOW)).toEqual({
			kind: "found",
			repoId: 10,
			fullName: "acme/docs",
			installationId: 1,
			source: "registry",
		});
		expect(github.requests).toEqual([]);
	});

	it("asks GitHub when the registry has no row, and saves the answer", async () => {
		const { github, client } = setup();
		expect(await resolveRepo(db, client, "acme/api", NOW)).toEqual({
			kind: "found",
			repoId: 11,
			fullName: "acme/api",
			installationId: 1,
			source: "github",
		});
		expect(calls(github)).toEqual([
			"GET /repos/acme/api/installation",
			"POST /app/installations/1/access_tokens",
			"DELETE /installation/token",
		]);
		expect(await allRows("SELECT id, account_login, status FROM installations")).toEqual([
			{ id: 1, account_login: "acme", status: "active" },
		]);
		expect(await allRows("SELECT repo_id, installation_id, full_name FROM repos")).toEqual([
			{ repo_id: 11, installation_id: 1, full_name: "acme/api" },
		]);

		// The next lookup is a registry hit.
		github.requests.length = 0;
		expect(await resolveRepo(db, client, "acme/api", NOW)).toMatchObject({ source: "registry" });
		expect(github.requests).toEqual([]);
	});

	it("says not_installed when GitHub has no installation for the repo", async () => {
		const { client } = setup();
		expect(await resolveRepo(db, client, "globex/site", NOW)).toEqual({ kind: "not_installed" });
		expect(await allRows("SELECT * FROM installations")).toEqual([]);
	});

	it("says not_installed when the account has the App but not this repo", async () => {
		const { client } = setup();
		const lookup = {
			getRepoInstallation: client.getRepoInstallation.bind(client),
			lookupInstalledRepo: client.lookupInstalledRepo.bind(client),
		};
		// GitHub found the account's installation, but the repo isn't selected.
		lookup.getRepoInstallation = async () => ({
			id: 1,
			accountLogin: "acme",
			accountType: "Organization",
			suspended: false,
		});
		expect(await resolveRepo(db, lookup, "acme/secrets", NOW)).toEqual({ kind: "not_installed" });
		expect(await allRows("SELECT * FROM repos")).toEqual([]);
	});

	it("reports a suspended installation from GitHub without minting", async () => {
		const { github, client } = setup([{ ...ACME, suspended: true }]);
		expect(await resolveRepo(db, client, "acme/docs", NOW)).toEqual({
			kind: "suspended",
			installationId: 1,
		});
		expect(calls(github)).toEqual(["GET /repos/acme/docs/installation"]);
	});

	it("keeps a suspended registry row suspended", async () => {
		const { github, client } = setup();
		await db.batch([
			upsertInstallation(
				db,
				{ id: 1, accountLogin: "acme", accountType: "Organization", initialStatus: "active" },
				NOW,
			),
			...upsertRepos(db, 1, [{ id: 10, fullName: "acme/docs" }], NOW),
			setInstallationStatus(db, 1, "suspended", NOW),
		]);
		expect(await resolveRepo(db, client, "acme/docs", NOW)).toEqual({
			kind: "suspended",
			installationId: 1,
		});
		// A repo of the same installation that the registry doesn't list yet.
		expect(await resolveRepo(db, client, "acme/api", NOW)).toEqual({
			kind: "suspended",
			installationId: 1,
		});
		expect(calls(github)).toEqual(["GET /repos/acme/api/installation"]);
	});

	it("never uses an installation id the registry knows was deleted", async () => {
		const { github, client } = setup();
		await db.batch([
			upsertInstallation(
				db,
				{ id: 1, accountLogin: "acme", accountType: "Organization", initialStatus: "active" },
				NOW,
			),
			setInstallationStatus(db, 1, "deleted", NOW),
		]);
		expect(await resolveRepo(db, client, "acme/docs", NOW)).toEqual({ kind: "not_installed" });
		expect(calls(github)).toEqual(["GET /repos/acme/docs/installation"]);
		expect(await allRows("SELECT * FROM repos")).toEqual([]);
	});

	it("passes other GitHub failures through as typed errors", async () => {
		const { github, client } = setup();
		github.respondWith(() => json(500, { message: "Server Error" }));
		const err = await resolveRepo(db, client, "acme/docs", NOW).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(GitHubError);
		expect((err as GitHubError).kind).toBe("api");
	});

	it("refuses a name that isn't owner/name", async () => {
		const { client } = setup();
		await expect(resolveRepo(db, client, "acme", NOW)).rejects.toThrow(TypeError);
	});
});
