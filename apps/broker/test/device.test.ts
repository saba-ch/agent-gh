import { env } from "cloudflare:workers";
import { DEVICE_CODE_GRANT_TYPE } from "@agent-gh/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { sha256Hex } from "../src/crypto.ts";
import { decideDeviceCode, findPendingByUserCode, SESSION_TTL_S } from "../src/device/store.ts";
import { removeRepos, setInstallationStatus } from "../src/registry.ts";
import { allRows, resetDb } from "./db.ts";
import {
	ACME,
	formPost,
	type Harness,
	jsonPost,
	makeHarness,
	poll,
	register,
	startLogin,
} from "./harness.ts";

let h: Harness;

beforeEach(async () => {
	await resetDb();
	h = await makeHarness();
	await register(ACME, h.nowS());
});

const calls = () => h.github.requests.map((r) => `${r.method} ${r.url.pathname}`);

async function approve(userCode: string, login = "octocat") {
	const code = await findPendingByUserCode(env.DB, userCode, h.nowS());
	if (!code) throw new Error(`no pending code ${userCode}`);
	return decideDeviceCode(env.DB, code, "approved", login, h.nowS());
}

async function deny(userCode: string, login = "octocat") {
	const code = await findPendingByUserCode(env.DB, userCode, h.nowS());
	if (!code) throw new Error(`no pending code ${userCode}`);
	return decideDeviceCode(env.DB, code, "denied", login, h.nowS());
}

function deviceRows() {
	return allRows<Record<string, unknown>>("SELECT * FROM device_codes");
}

describe("POST /device/code", () => {
	it("issues a device code for an installed repo", async () => {
		const res = await h.request(
			"/device/code",
			jsonPost(
				{ repo: "acme/docs", role: "contributor", machine: "Saba's laptop" },
				{ "cf-connecting-ip": "203.0.113.7" },
			),
		);
		expect(res.status).toBe(200);
		expect(res.headers.get("cache-control")).toBe("no-store");
		const body = (await res.json()) as Record<string, unknown>;
		expect(body).toEqual({
			device_code: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
			user_code: expect.stringMatching(/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/),
			verification_uri: "https://broker.test/device",
			verification_uri_complete: `https://broker.test/device?user_code=${body.user_code}`,
			expires_in: 600,
			interval: 5,
		});

		// The registry answered; GitHub wasn't asked.
		expect(calls()).toEqual([]);

		const [row] = await deviceRows();
		expect(row).toMatchObject({
			device_code_hash: await sha256Hex(body.device_code as string),
			user_code: body.user_code,
			installation_id: 1,
			repo_id: 10,
			repo_full_name: "acme/docs",
			role: "contributor",
			machine: "Saba's laptop",
			ip: "203.0.113.7",
			status: "pending",
			interval_s: 5,
			last_polled_at: null,
			created_at: h.nowS(),
			expires_at: h.nowS() + 600,
		});
		// The plain device code is stored nowhere.
		expect(JSON.stringify(await deviceRows())).not.toContain(body.device_code as string);
	});

	it("takes a form body, and no machine", async () => {
		const res = await h.request("/device/code", formPost({ repo: "acme/api", role: "read" }));
		expect(res.status).toBe(200);
		const [row] = await deviceRows();
		expect(row).toMatchObject({ repo_id: 11, role: "read", machine: null });
	});

	it("gives every code a different user code and device code", async () => {
		const seen = new Set<string>();
		for (let i = 0; i < 20; i++) {
			// From 20 addresses, to stay under the per-IP limit on new logins.
			const code = await startLogin(h, undefined, { "cf-connecting-ip": `203.0.113.${i}` });
			seen.add(code.user_code);
			seen.add(code.device_code);
		}
		expect(seen.size).toBe(40);
	});

	it("looks a repo up on GitHub when the registry doesn't have it", async () => {
		await resetDb();
		const code = await startLogin(h, { repo: "ACME/Docs", role: "maintainer" });
		expect(code.user_code).toBeTruthy();
		expect(calls()).toEqual([
			"GET /repos/ACME/Docs/installation",
			"POST /app/installations/1/access_tokens",
			"DELETE /installation/token",
		]);
		const [row] = await deviceRows();
		// The name as GitHub has it, not as typed.
		expect(row).toMatchObject({ repo_full_name: "acme/docs", repo_id: 10, installation_id: 1 });
	});

	it("refuses a repo the App isn't installed on", async () => {
		const res = await h.request("/device/code", jsonPost({ repo: "acme/secrets", role: "read" }));
		expect(res.status).toBe(404);
		expect(await res.json()).toMatchObject({ error: "repo_not_installed" });
		expect(await deviceRows()).toEqual([]);
	});

	it("refuses a repo on a suspended installation", async () => {
		await env.DB.batch([setInstallationStatus(env.DB, 1, "suspended", h.nowS())]);
		const res = await h.request("/device/code", jsonPost({ repo: "acme/docs", role: "read" }));
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({ error: "installation_suspended" });
		expect(await deviceRows()).toEqual([]);
	});

	it.each([
		["no body", { method: "POST" }],
		[
			"text body",
			{ method: "POST", headers: { "content-type": "text/plain" }, body: "repo=acme/docs" },
		],
		["JSON array", jsonPost([{ repo: "acme/docs", role: "read" }])],
		["broken JSON", { method: "POST", headers: { "content-type": "application/json" }, body: "{" }],
		["no repo", jsonPost({ role: "read" })],
		["repo not owner/name", jsonPost({ repo: "acme", role: "read" })],
		["repo path trick", jsonPost({ repo: "acme/..", role: "read" })],
		["no role", jsonPost({ repo: "acme/docs" })],
		["unknown role", jsonPost({ repo: "acme/docs", role: "admin" })],
		["machine not a string", jsonPost({ repo: "acme/docs", role: "read", machine: 7 })],
		["machine with a newline", jsonPost({ repo: "acme/docs", role: "read", machine: "a\nb" })],
		["machine too long", jsonPost({ repo: "acme/docs", role: "read", machine: "x".repeat(101) })],
		["repeated form field", formPost({ repo: "acme/docs", role: "read" }).body],
		["oversized body", jsonPost({ repo: "acme/docs", role: "read", pad: "x".repeat(9000) })],
	])("refuses a bad request: %s", async (_name, init) => {
		const req =
			typeof init === "string"
				? {
						method: "POST",
						headers: { "content-type": "application/x-www-form-urlencoded" },
						body: `${init}&role=maintainer`,
					}
				: (init as RequestInit);
		const res = await h.request("/device/code", req);
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ error: "invalid_request" });
		expect(await deviceRows()).toEqual([]);
	});

	it("answers 500 without an App key, and issues nothing", async () => {
		await resetDb();
		const broken = await makeHarness([ACME], { GH_APP_KEY: "" });
		const res = await broken.request("/device/code", jsonPost({ repo: "acme/docs", role: "read" }));
		expect(res.status).toBe(500);
		expect(await res.json()).toEqual({ error: "server_misconfigured" });
	});
});

describe("POST /device/token", () => {
	it("says authorization_pending until a human decides", async () => {
		const code = await startLogin(h);
		const first = await poll(h, code.device_code);
		expect(first.status).toBe(400);
		expect(first.body).toMatchObject({ error: "authorization_pending" });
		h.advance(5);
		expect((await poll(h, code.device_code)).body.error).toBe("authorization_pending");
	});

	it("says slow_down to a client polling faster than the interval, and raises it by 5 s", async () => {
		const code = await startLogin(h);
		await poll(h, code.device_code);
		h.advance(4);
		expect((await poll(h, code.device_code)).body).toMatchObject({
			error: "slow_down",
			interval: 10,
		});
		// The new interval holds for later polls too.
		h.advance(9);
		expect((await poll(h, code.device_code)).body).toMatchObject({
			error: "slow_down",
			interval: 15,
		});
		h.advance(15);
		expect((await poll(h, code.device_code)).body.error).toBe("authorization_pending");
		const [row] = await deviceRows();
		expect(row?.interval_s).toBe(15);
	});

	it("caps the interval at 60 s", async () => {
		const code = await startLogin(h);
		for (let i = 0; i < 20; i++) await poll(h, code.device_code);
		const [row] = await deviceRows();
		expect(row?.interval_s).toBe(60);
	});

	it("hands out a session once, after approval", async () => {
		const code = await startLogin(h);
		expect(await approve(code.user_code)).toBe(true);

		const { status, body } = await poll(h, code.device_code);
		expect(status).toBe(200);
		expect(body).toEqual({
			access_token: expect.stringMatching(/^agh_[A-Za-z0-9_-]{43}$/),
			token_type: "Bearer",
			expires_in: SESSION_TTL_S,
			session_id: expect.stringMatching(/^[0-9a-f]{32}$/),
			repo: "acme/docs",
			role: "contributor",
			approver: "octocat",
		});

		const sessions = await allRows<Record<string, unknown>>("SELECT * FROM sessions");
		expect(sessions).toEqual([
			expect.objectContaining({
				id: body.session_id,
				token_hash: await sha256Hex(body.access_token as string),
				installation_id: 1,
				repo_id: 10,
				repo_full_name: "acme/docs",
				role: "contributor",
				approver_login: "octocat",
				machine: "laptop",
				created_at: h.nowS(),
				expires_at: h.nowS() + SESSION_TTL_S,
				revoked_at: null,
			}),
		]);
		expect(JSON.stringify(sessions)).not.toContain(body.access_token as string);
		const [row] = await deviceRows();
		expect(row).toMatchObject({ status: "consumed", session_id: body.session_id });

		// One use: the same device code never gives a second session.
		const again = await poll(h, code.device_code);
		expect(again.body).toMatchObject({ error: "invalid_grant" });
		expect(await allRows("SELECT id FROM sessions")).toHaveLength(1);

		expect(await allRows("SELECT event, session_id, actor, repo FROM audit ORDER BY id")).toEqual([
			{ event: "login.approved", session_id: null, actor: "octocat", repo: "acme/docs" },
			{
				event: "session.created",
				session_id: body.session_id,
				actor: "octocat",
				repo: "acme/docs",
			},
		]);
	});

	it("creates one session when two polls race on an approved code", async () => {
		const code = await startLogin(h);
		await approve(code.user_code);
		const results = await Promise.all([poll(h, code.device_code), poll(h, code.device_code)]);
		expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
		expect(results.find((r) => r.status === 400)?.body.error).toBe("invalid_grant");
		expect(await allRows("SELECT id FROM sessions")).toHaveLength(1);
	});

	it("says access_denied after a denial, and makes no session", async () => {
		const code = await startLogin(h);
		expect(await deny(code.user_code)).toBe(true);
		const { body } = await poll(h, code.device_code);
		expect(body).toMatchObject({ error: "access_denied" });
		expect(await allRows("SELECT id FROM sessions")).toEqual([]);
		expect(await allRows("SELECT event, actor FROM audit")).toEqual([
			{ event: "login.denied", actor: "octocat" },
		]);
	});

	it("says expired_token once the code is 10 minutes old, approved or not", async () => {
		const pending = await startLogin(h);
		const approved = await startLogin(h);
		await approve(approved.user_code);
		h.advance(600);
		expect((await poll(h, pending.device_code)).body.error).toBe("expired_token");
		expect((await poll(h, approved.device_code)).body.error).toBe("expired_token");
		expect(await allRows("SELECT id FROM sessions")).toEqual([]);
	});

	it("can't approve or deny a code that expired or was already decided", async () => {
		const code = await startLogin(h);
		const row = await findPendingByUserCode(env.DB, code.user_code, h.nowS());
		if (!row) throw new Error("no code");
		expect(await decideDeviceCode(env.DB, row, "approved", "octocat", h.nowS())).toBe(true);
		// A second decision, say from another tab, changes nothing.
		expect(await decideDeviceCode(env.DB, row, "denied", "mallory", h.nowS())).toBe(false);
		expect(await decideDeviceCode(env.DB, row, "approved", "octocat", h.nowS())).toBe(false);
		expect(await allRows("SELECT event, actor FROM audit")).toEqual([
			{ event: "login.approved", actor: "octocat" },
		]);

		const late = await startLogin(h);
		const lateRow = await findPendingByUserCode(env.DB, late.user_code, h.nowS());
		if (!lateRow) throw new Error("no code");
		h.advance(600);
		expect(await findPendingByUserCode(env.DB, late.user_code, h.nowS())).toBeNull();
		expect(await decideDeviceCode(env.DB, lateRow, "approved", "octocat", h.nowS())).toBe(false);
	});

	it("can't approve once the repo left the installation", async () => {
		const code = await startLogin(h);
		await env.DB.batch([removeRepos(env.DB, 1, [10])]);
		expect(await approve(code.user_code)).toBe(false);
		// Denying still works.
		expect(await deny(code.user_code)).toBe(true);
	});

	it.each([
		["the repo left the installation", () => env.DB.batch([removeRepos(env.DB, 1, [10])])],
		[
			"the installation was suspended",
			() => env.DB.batch([setInstallationStatus(env.DB, 1, "suspended", h.nowS())]),
		],
		[
			"the App was uninstalled",
			() => env.DB.batch([setInstallationStatus(env.DB, 1, "deleted", h.nowS())]),
		],
	])("makes no session when %s after approval", async (_name, change) => {
		const code = await startLogin(h);
		await approve(code.user_code);
		await change();
		const { body } = await poll(h, code.device_code);
		expect(body).toMatchObject({ error: "access_denied" });
		expect(await allRows("SELECT id FROM sessions")).toEqual([]);
		expect((await deviceRows())[0]?.status).toBe("denied");
		expect((await poll(h, code.device_code)).body.error).toBe("access_denied");
	});

	it.each([
		[
			"wrong grant_type",
			{ grant_type: "authorization_code", device_code: "x".repeat(43) },
			"unsupported_grant_type",
		],
		["no grant_type", { device_code: "x".repeat(43) }, "unsupported_grant_type"],
		["no device_code", { grant_type: DEVICE_CODE_GRANT_TYPE }, "invalid_grant"],
		[
			"unknown device_code",
			{ grant_type: DEVICE_CODE_GRANT_TYPE, device_code: "x".repeat(43) },
			"invalid_grant",
		],
		[
			"malformed device_code",
			{ grant_type: DEVICE_CODE_GRANT_TYPE, device_code: "' OR 1=1 --" },
			"invalid_grant",
		],
	])("refuses %s", async (_name, fields, error) => {
		const res = await h.request("/device/token", formPost(fields as Record<string, string>));
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ error });
	});

	it("doesn't take a user code in place of the device code", async () => {
		const code = await startLogin(h);
		await approve(code.user_code);
		const { body } = await poll(h, code.user_code);
		expect(body.error).toBe("invalid_grant");
	});

	it("clears codes expired over an hour ago when issuing new ones", async () => {
		await startLogin(h);
		h.advance(600 + 3600 + 1);
		await startLogin(h);
		expect(await deviceRows()).toHaveLength(1);
	});
});
