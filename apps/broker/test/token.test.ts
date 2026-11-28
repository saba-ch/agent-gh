import { env } from "cloudflare:workers";
import { ROLES, type RoleName } from "@agent-gh/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { SESSION_TTL_S } from "../src/device/store.ts";
import {
	removeAllRepos,
	removeRepos,
	revokeSessions,
	setInstallationStatus,
} from "../src/registry.ts";
import { signWebhookBody } from "../src/webhooks/signature.ts";
import { allRows, resetDb, TABLES } from "./db.ts";
import { json } from "./fake-github.ts";
import { installationRepositoriesEvent, repo } from "./fixtures/webhooks.ts";
import {
	ACME,
	type Harness,
	jsonPost,
	loginSession,
	makeHarness,
	mintToken,
	register,
} from "./harness.ts";

let h: Harness;

beforeEach(async () => {
	await resetDb();
	h = await makeHarness();
	await register(ACME, h.nowS());
});

const mintCalls = () =>
	h.github.requests.filter(
		(r) => r.method === "POST" && /\/app\/installations\/\d+\/access_tokens$/.test(r.url.pathname),
	);

/** Forgets the GitHub calls made during login, so a test sees only its own. */
function clearRequests() {
	h.github.requests.length = 0;
}

function audit() {
	return allRows<{ event: string; session_id: string | null }>(
		"SELECT event, session_id FROM audit ORDER BY id",
	);
}

function sessionAudit(sessionId: string) {
	return allRows<{ event: string; actor: string; detail: string | null }>(
		"SELECT event, actor, detail FROM audit WHERE session_id = ? ORDER BY id",
		sessionId,
	);
}

async function tokenEvents(sessionId: string) {
	return (await sessionAudit(sessionId))
		.filter((r) => r.event.startsWith("token.") || r.event === "session.revoked")
		.map((r) => ({ event: r.event, ...(r.detail ? JSON.parse(r.detail) : {}) }));
}

async function session(id: string) {
	return env.DB.prepare("SELECT revoked_at, revoke_reason FROM sessions WHERE id = ?")
		.bind(id)
		.first<{ revoked_at: number | null; revoke_reason: string | null }>();
}

describe("POST /token", () => {
	it("mints a 1-hour token for the session's repo and role", async () => {
		const { token, sessionId } = await loginSession(h);
		clearRequests();

		const { res, status, body } = await mintToken(h, token);
		expect(status).toBe(200);
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(body).toEqual({
			token: expect.stringMatching(/^ghs_fake/),
			expires_at: new Date(h.nowMs() + 3600_000).toISOString().replace(/\.\d{3}Z$/, "Z"),
			repo: "acme/docs",
			role: "contributor",
			permissions: ROLES.contributor,
			session_id: sessionId,
			session_expires_at: new Date((h.nowS() + SESSION_TTL_S) * 1000)
				.toISOString()
				.replace(/\.\d{3}Z$/, "Z"),
		});
		expect(h.github.liveTokens.has(body.token as string)).toBe(true);

		// Exactly one mint, for one repo id with exactly the role's permissions.
		const [mint, ...more] = mintCalls();
		expect(more).toEqual([]);
		expect(mint?.url.pathname).toBe("/app/installations/1/access_tokens");
		expect(mint?.body).toEqual({ repository_ids: [10], permissions: ROLES.contributor });

		expect(await tokenEvents(sessionId)).toEqual([
			{
				event: "token.minted",
				expires_at: body.expires_at,
				permissions: ROLES.contributor,
			},
		]);
		const [row] = await allRows<{ actor: string; repo: string; role: string }>(
			"SELECT actor, repo, role FROM audit WHERE event = 'token.minted'",
		);
		expect(row).toEqual({ actor: "agent", repo: "acme/docs", role: "contributor" });
	});

	it("keeps neither the GitHub token nor the session token anywhere in D1", async () => {
		const { token } = await loginSession(h);
		const { body } = await mintToken(h, token);
		for (const table of TABLES) {
			const dump = JSON.stringify(await allRows(`SELECT * FROM ${table}`));
			expect(dump, table).not.toContain(body.token as string);
			expect(dump, table).not.toContain(token);
		}
	});

	for (const role of ["read", "contributor", "maintainer"] as RoleName[]) {
		it(`mints with exactly the ${role} permissions`, async () => {
			const { token } = await loginSession(h, { repo: "acme/docs", role });
			clearRequests();
			const { status, body } = await mintToken(h, token);
			expect(status).toBe(200);
			expect(body.permissions).toEqual(ROLES[role]);
			expect(mintCalls()[0]?.body).toEqual({ repository_ids: [10], permissions: ROLES[role] });
		});
	}

	it("mints a new token on every call", async () => {
		const { token, sessionId } = await loginSession(h);
		const first = await mintToken(h, token);
		const second = await mintToken(h, token);
		expect(first.body.token).not.toBe(second.body.token);
		expect((await tokenEvents(sessionId)).map((e) => e.event)).toEqual([
			"token.minted",
			"token.minted",
		]);
	});

	it("takes the auth scheme in any case", async () => {
		const { token } = await loginSession(h);
		const res = await h.request("/token", {
			method: "POST",
			headers: { authorization: `bearer ${token}` },
		});
		expect(res.status).toBe(200);
	});

	describe("refuses a missing or unknown session token", () => {
		const cases: [string, Record<string, string>][] = [
			["no Authorization header", {}],
			["an empty bearer", { authorization: "Bearer " }],
			["Basic auth", { authorization: `Basic ${btoa("x:agh_y")}` }],
			["a GitHub token", { authorization: `Bearer ghs_${"a".repeat(36)}` }],
			["a well-formed unknown token", { authorization: `Bearer agh_${"A".repeat(43)}` }],
			["two tokens", { authorization: `Bearer agh_${"A".repeat(43)} agh_${"B".repeat(43)}` }],
		];
		for (const [name, headers] of cases) {
			it(name, async () => {
				await loginSession(h);
				clearRequests();
				const before = (await audit()).length;
				const res = await h.request("/token", { method: "POST", headers });
				expect(res.status).toBe(401);
				expect(res.headers.get("www-authenticate")).toMatch(
					/^Bearer realm="agent-gh", error="invalid_token"/,
				);
				expect(await res.json()).toMatchObject({ error: "invalid_token" });
				expect(h.github.requests).toEqual([]);
				expect((await audit()).length).toBe(before);
			});
		}
	});

	it("refuses a session after logout, without calling GitHub", async () => {
		const { token, sessionId } = await loginSession(h);
		const out = await h.request("/session", {
			method: "DELETE",
			headers: { authorization: `Bearer ${token}` },
		});
		expect(out.status).toBe(204);
		clearRequests();

		const { status, body, res } = await mintToken(h, token);
		expect(status).toBe(401);
		expect(body).toMatchObject({ error: "session_revoked" });
		expect(body.error_description).toContain("logout");
		expect(res.headers.get("www-authenticate")).toContain('error="invalid_token"');
		expect(h.github.requests).toEqual([]);
		expect(await tokenEvents(sessionId)).toEqual([
			{ event: "session.revoked", reason: "logout" },
			{ event: "token.denied", reason: "session_revoked", revoke_reason: "logout" },
		]);
	});

	it("refuses an expired session, without calling GitHub", async () => {
		const { token, sessionId } = await loginSession(h);
		clearRequests();
		h.advance(SESSION_TTL_S - 1);
		expect((await mintToken(h, token)).status).toBe(200);
		h.advance(1);
		clearRequests();

		const { status, body } = await mintToken(h, token);
		expect(status).toBe(401);
		expect(body).toMatchObject({ error: "session_expired" });
		expect(mintCalls()).toEqual([]);
		expect((await tokenEvents(sessionId)).at(-1)).toEqual({
			event: "token.denied",
			reason: "session_expired",
		});
	});

	it("refuses while the installation is suspended, and mints again once it isn't", async () => {
		const { token, sessionId } = await loginSession(h);
		// Suspension without the webhook's revoke, to test the live check.
		await setInstallationStatus(env.DB, 1, "suspended", h.nowS()).run();
		clearRequests();

		const { status, body } = await mintToken(h, token);
		expect(status).toBe(403);
		expect(body).toMatchObject({ error: "installation_suspended" });
		expect(mintCalls()).toEqual([]);
		expect(await session(sessionId)).toEqual({ revoked_at: null, revoke_reason: null });
		expect((await tokenEvents(sessionId)).at(-1)).toEqual({
			event: "token.denied",
			reason: "installation_suspended",
		});

		await setInstallationStatus(env.DB, 1, "active", h.nowS()).run();
		expect((await mintToken(h, token)).status).toBe(200);
	});

	it("refuses and revokes when the repo was removed from the installation", async () => {
		const { token, sessionId } = await loginSession(h);
		// The repo goes without the webhook's revoke, as if it was missed.
		await removeRepos(env.DB, 1, [10]).run();
		clearRequests();

		const { status, body } = await mintToken(h, token);
		expect(status).toBe(403);
		expect(body).toMatchObject({ error: "repo_not_installed" });
		expect(mintCalls()).toEqual([]);
		expect(await session(sessionId)).toEqual({
			revoked_at: h.nowS(),
			revoke_reason: "repo_removed",
		});
		expect(await tokenEvents(sessionId)).toEqual([
			{ event: "session.revoked", reason: "repo_removed" },
			{ event: "token.denied", reason: "repo_not_installed", registry: "repo_removed" },
		]);
		const [revoked] = await allRows<{ actor: string }>(
			"SELECT actor FROM audit WHERE event = 'session.revoked'",
		);
		expect(revoked?.actor).toBe("broker");

		// Coming back doesn't revive the session.
		await register(ACME, h.nowS());
		const again = await mintToken(h, token);
		expect(again.status).toBe(401);
		expect(again.body).toMatchObject({ error: "session_revoked" });
		expect(mintCalls()).toEqual([]);
	});

	it("refuses and revokes when the installation was deleted", async () => {
		const { token, sessionId } = await loginSession(h);
		await env.DB.batch([
			setInstallationStatus(env.DB, 1, "deleted", h.nowS()),
			removeAllRepos(env.DB, 1),
		]);
		clearRequests();

		const { status, body } = await mintToken(h, token);
		expect(status).toBe(403);
		expect(body).toMatchObject({ error: "repo_not_installed" });
		expect(mintCalls()).toEqual([]);
		expect((await session(sessionId))?.revoke_reason).toBe("installation_deleted");
	});

	it("refuses and revokes when the installation row is gone", async () => {
		const { token, sessionId } = await loginSession(h);
		await env.DB.prepare("DELETE FROM installations WHERE id = 1").run();
		clearRequests();
		const { status } = await mintToken(h, token);
		expect(status).toBe(403);
		expect(mintCalls()).toEqual([]);
		expect((await session(sessionId))?.revoke_reason).toBe("installation_deleted");
	});

	it("refuses a session the repo-removed webhook revoked", async () => {
		const { token } = await loginSession(h);
		const payload = JSON.stringify(
			installationRepositoriesEvent("removed", 1, [repo(10, "acme/docs")]),
		);
		const hook = await h.request("/webhooks/github", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-github-event": "installation_repositories",
				"x-github-delivery": "72d3162e-cc78-11e3-81ab-000000005001",
				"x-hub-signature-256": await signWebhookBody(env.GH_WEBHOOK_SECRET, payload),
			},
			body: payload,
		});
		expect(hook.status).toBeLessThan(300);
		clearRequests();

		const { status, body } = await mintToken(h, token);
		expect(status).toBe(401);
		expect(body).toMatchObject({ error: "session_revoked" });
		expect(body.error_description).toContain("repo_removed");
		expect(mintCalls()).toEqual([]);
	});

	it("only touches the sessions of the repo that went", async () => {
		const docs = await loginSession(h);
		const api = await loginSession(h, { repo: "acme/api", role: "read" });
		await env.DB.batch([
			removeRepos(env.DB, 1, [10]),
			...revokeSessions(env.DB, { installationId: 1, repoIds: [10] }, "repo_removed", h.nowS()),
		]);
		expect((await mintToken(h, docs.token)).status).toBe(401);
		const ok = await mintToken(h, api.token);
		expect(ok.status).toBe(200);
		expect(ok.body.repo).toBe("acme/api");
	});

	it("refuses a role the policy no longer allows, without calling GitHub", async () => {
		let allowMaintainer = true;
		h = await makeHarness(undefined, undefined, {
			policy: { allowsRole: (_repo, role) => role !== "maintainer" || allowMaintainer },
		});
		const { token, sessionId } = await loginSession(h, { repo: "acme/docs", role: "maintainer" });
		expect((await mintToken(h, token)).status).toBe(200);

		allowMaintainer = false;
		clearRequests();
		const { status, body } = await mintToken(h, token);
		expect(status).toBe(403);
		expect(body).toMatchObject({ error: "role_not_allowed" });
		expect(mintCalls()).toEqual([]);
		expect((await tokenEvents(sessionId)).at(-1)).toEqual({
			event: "token.denied",
			reason: "role_not_allowed",
		});

		// New logins for the role are refused up front too.
		const res = await h.request(
			"/device/code",
			jsonPost({ repo: "acme/docs", role: "maintainer" }),
		);
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({ error: "role_not_allowed" });
	});

	describe("when GitHub refuses the mint", () => {
		const cases: [string, number, unknown, number, string][] = [
			["404: installation gone", 404, { message: "Not Found" }, 403, "repo_not_installed"],
			["422: repo not accessible", 422, { message: "not accessible" }, 403, "repo_not_installed"],
			["403: suspended", 403, { message: "suspended" }, 403, "installation_suspended"],
			["500", 500, { message: "boom" }, 502, "github_error"],
			["401: bad App JWT", 401, { message: "Bad credentials" }, 502, "github_error"],
		];
		for (const [name, ghStatus, ghBody, status, error] of cases) {
			it(`${name} -> ${status} ${error}, session kept`, async () => {
				const { token, sessionId } = await loginSession(h);
				h.github.respondWith(() => json(ghStatus, ghBody));
				const res = await mintToken(h, token);
				expect(res.status).toBe(status);
				expect(res.body).toMatchObject({ error });
				expect(res.body).not.toHaveProperty("token");
				expect(await session(sessionId)).toEqual({ revoked_at: null, revoke_reason: null });
				const last = (await tokenEvents(sessionId)).at(-1);
				expect(last).toMatchObject({ event: "token.denied", reason: error, status: ghStatus });
			});
		}

		it("a token wider than asked for is not handed out", async () => {
			const { token } = await loginSession(h);
			h.github.respondWith(() =>
				json(201, {
					token: "ghs_wider_than_asked",
					expires_at: "2026-11-28T13:00:00Z",
					permissions: ROLES.contributor,
					repository_selection: "all",
					repositories: [{ id: 10 }, { id: 11 }],
				}),
			);
			const res = await mintToken(h, token);
			expect(res.status).toBe(502);
			expect(JSON.stringify(res.body)).not.toContain("ghs_wider_than_asked");
		});

		it("GitHub unreachable -> 502", async () => {
			const { token } = await loginSession(h);
			h.github.respondWith(() => {
				throw new TypeError("network down");
			});
			const res = await mintToken(h, token);
			expect(res.status).toBe(502);
			expect(res.body).toMatchObject({ error: "github_error" });
		});
	});

	it("hands out no token when its audit row can't be written, and revokes it", async () => {
		const { token } = await loginSession(h);
		await env.DB.prepare(
			`CREATE TRIGGER no_mint_audit BEFORE INSERT ON audit
			 WHEN NEW.event = 'token.minted' BEGIN SELECT RAISE(ABORT, 'audit down'); END`,
		).run();
		try {
			clearRequests();
			const res = await h.request("/token", {
				method: "POST",
				headers: { authorization: `Bearer ${token}` },
			});
			expect(res.status).toBe(500);
			expect(await res.text()).not.toContain("ghs_");
			expect(h.github.requests.map((r) => `${r.method} ${r.url.pathname}`)).toEqual([
				"POST /app/installations/1/access_tokens",
				"DELETE /installation/token",
			]);
			expect(h.github.liveTokens.size).toBe(0);
		} finally {
			await env.DB.prepare("DROP TRIGGER no_mint_audit").run();
		}
	});

	describe("rate limit: 30 calls per 60 s per session", () => {
		it("answers the 31st call with 429 and makes no mint for it", async () => {
			const { token, sessionId } = await loginSession(h);
			clearRequests();
			for (let i = 0; i < 30; i++) expect((await mintToken(h, token)).status).toBe(200);

			const { status, body, res } = await mintToken(h, token);
			expect(status).toBe(429);
			expect(body).toMatchObject({ error: "rate_limited" });
			expect(res.headers.get("retry-after")).toBe("60");
			expect(mintCalls()).toHaveLength(30);
			// 429s aren't audited, so a stuck client can't flood the log.
			expect((await tokenEvents(sessionId)).length).toBe(30);
			expect(h.limits.token.calls.every((k) => k === sessionId)).toBe(true);

			h.advance(60);
			expect((await mintToken(h, token)).status).toBe(200);
		});

		it("keys on the session id and nothing else", async () => {
			const { token, sessionId } = await loginSession(h);
			await mintToken(h, token);
			expect(h.limits.token.calls).toEqual([sessionId]);
		});

		it("counts each session on its own", async () => {
			const a = await loginSession(h);
			const b = await loginSession(h);
			for (let i = 0; i < 30; i++) await mintToken(h, a.token);
			expect((await mintToken(h, a.token)).status).toBe(429);
			expect((await mintToken(h, b.token)).status).toBe(200);
		});

		it("also holds back a revoked session, so its denials can't flood the log", async () => {
			const { token, sessionId } = await loginSession(h);
			await h.request("/session", {
				method: "DELETE",
				headers: { authorization: `Bearer ${token}` },
			});
			for (let i = 0; i < 40; i++) await mintToken(h, token);
			const denied = (await tokenEvents(sessionId)).filter((e) => e.event === "token.denied");
			expect(denied).toHaveLength(30);
		});
	});
});

describe("DELETE /session", () => {
	const logout = (token: string) =>
		h.request("/session", { method: "DELETE", headers: { authorization: `Bearer ${token}` } });

	it("revokes the session, once", async () => {
		const { token, sessionId } = await loginSession(h);
		const res = await logout(token);
		expect(res.status).toBe(204);
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(await session(sessionId)).toEqual({ revoked_at: h.nowS(), revoke_reason: "logout" });

		// Again: still 204, no second audit row.
		expect((await logout(token)).status).toBe(204);
		const revokes = await allRows<{ actor: string; detail: string }>(
			"SELECT actor, detail FROM audit WHERE event = 'session.revoked' AND session_id = ?",
			sessionId,
		);
		expect(revokes).toEqual([{ actor: "agent", detail: '{"reason":"logout"}' }]);
	});

	it("leaves other sessions alone", async () => {
		const a = await loginSession(h);
		const b = await loginSession(h);
		await logout(a.token);
		expect((await mintToken(h, b.token)).status).toBe(200);
	});

	it("does nothing to an expired session", async () => {
		const { token, sessionId } = await loginSession(h);
		h.advance(SESSION_TTL_S);
		expect((await logout(token)).status).toBe(204);
		expect(await session(sessionId)).toEqual({ revoked_at: null, revoke_reason: null });
		expect((await tokenEvents(sessionId)).length).toBe(0);
	});

	it("refuses an unknown token", async () => {
		const res = await logout(`agh_${"Z".repeat(43)}`);
		expect(res.status).toBe(401);
		expect(await res.json()).toMatchObject({ error: "invalid_token" });
		const none = await h.request("/session", { method: "DELETE" });
		expect(none.status).toBe(401);
	});

	it("needs no GitHub call", async () => {
		const { token } = await loginSession(h);
		clearRequests();
		await logout(token);
		expect(h.github.requests).toEqual([]);
	});
});
