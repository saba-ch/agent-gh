import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { upsertInstallation } from "../src/registry.ts";
import { applyDelivery } from "../src/webhooks/route.ts";
import { signWebhookBody } from "../src/webhooks/signature.ts";
import { allRows, insertSession, resetDb, sessionState } from "./db.ts";
import { installationEvent, installationRepositoriesEvent, repo } from "./fixtures/webhooks.ts";

const SECRET = env.GH_WEBHOOK_SECRET;
let deliveries = 0;

interface Delivery {
	event: string;
	payload: unknown;
	deliveryId?: string;
	/** Override the signature header; null leaves it out. */
	signature?: string | null;
	rawBody?: string;
}

async function deliver(d: Delivery): Promise<Response> {
	const body = d.rawBody ?? JSON.stringify(d.payload);
	const headers: Record<string, string> = {
		"content-type": "application/json",
		"x-github-event": d.event,
		"x-github-delivery":
			d.deliveryId ?? `72d3162e-cc78-11e3-81ab-${String(++deliveries).padStart(12, "0")}`,
		"x-github-hook-id": "292430182",
		"x-github-hook-installation-target-type": "integration",
		"user-agent": "GitHub-Hookshot/044aadd",
	};
	const signature = d.signature === undefined ? await signWebhookBody(SECRET, body) : d.signature;
	if (signature !== null) headers["x-hub-signature-256"] = signature;
	return exports.default.fetch("http://broker.test/webhooks/github", {
		method: "POST",
		headers,
		body,
	});
}

const NOW_S = () => Math.floor(Date.now() / 1000);

function installations() {
	return allRows<{ id: number; account_login: string; account_type: string; status: string }>(
		"SELECT id, account_login, account_type, status FROM installations ORDER BY id",
	);
}

function repos() {
	return allRows<{ repo_id: number; installation_id: number; full_name: string }>(
		"SELECT repo_id, installation_id, full_name FROM repos ORDER BY repo_id",
	);
}

function auditEvents() {
	return allRows<{ event: string; repo: string | null; actor: string; session_id: string | null }>(
		"SELECT event, repo, actor, session_id FROM audit ORDER BY id",
	);
}

async function liveSession(id: string, installationId: number, repoId: number) {
	const now = NOW_S();
	await insertSession({ id, installationId, repoId, createdAt: now - 60, expiresAt: now + 3600 });
}

async function install(id = 1, repoList = [repo(10, "acme/docs"), repo(11, "acme/api")]) {
	const res = await deliver({
		event: "installation",
		payload: installationEvent("created", id, repoList),
	});
	expect(res.status).toBe(200);
}

beforeEach(resetDb);

describe("POST /webhooks/github: signature", () => {
	const payload = installationEvent("created", 1, [repo(10, "acme/docs")]);

	it("accepts a delivery signed with the webhook secret", async () => {
		const res = await deliver({ event: "installation", payload });
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ ok: true, duplicate: false });
	});

	it.each([
		["missing", null],
		["signed with another secret", "other"],
		["malformed", "sha256=nothex"],
	])("answers 401 and writes nothing when the signature is %s", async (_label, kind) => {
		const signature =
			kind === null
				? null
				: kind === "other"
					? await signWebhookBody("not-the-secret", JSON.stringify(payload))
					: kind;
		const res = await deliver({ event: "installation", payload, signature });
		expect(res.status).toBe(401);
		expect(await res.json()).toEqual({ error: "bad_signature" });
		expect(await installations()).toEqual([]);
		expect(await allRows("SELECT * FROM webhook_deliveries")).toEqual([]);
	});

	it("answers 401 when the body was changed after signing", async () => {
		const signed = JSON.stringify(payload);
		const tampered = signed.replace('"acme/docs"', '"acme/secrets"');
		const res = await deliver({
			event: "installation",
			payload,
			rawBody: tampered,
			signature: await signWebhookBody(SECRET, signed),
		});
		expect(res.status).toBe(401);
		expect(await repos()).toEqual([]);
	});

	it("checks the signature before anything else, even for unknown events", async () => {
		const res = await deliver({ event: "ping", payload: { zen: "hi" }, signature: null });
		expect(res.status).toBe(401);
	});

	it("refuses every delivery when the broker has no webhook secret", async () => {
		const app = createApp();
		const body = JSON.stringify(payload);
		const res = await app.request(
			"/webhooks/github",
			{
				method: "POST",
				headers: {
					"x-github-event": "installation",
					"x-github-delivery": "abc",
					"x-hub-signature-256": await signWebhookBody("anything", body),
				},
				body,
			},
			{ DB: env.DB, GH_WEBHOOK_SECRET: "" } as Env,
		);
		expect(res.status).toBe(500);
		expect(await res.json()).toEqual({ error: "webhook_secret_missing" });
		expect(await installations()).toEqual([]);
	});
});

describe("POST /webhooks/github: headers and body", () => {
	it("answers 400 without a delivery id", async () => {
		const res = await deliver({
			event: "installation",
			payload: installationEvent("created", 1),
			deliveryId: "",
		});
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: "bad_delivery_header" });
	});

	it("answers 400 for a signed body that isn't JSON", async () => {
		const res = await deliver({ event: "installation", payload: null, rawBody: "not json" });
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: "bad_json" });
	});

	it("answers 400 and writes nothing for a handled event with a malformed payload", async () => {
		const payload = installationEvent("created", 1, [
			{ ...repo(10, "acme/docs"), id: "10" },
		] as never);
		const res = await deliver({ event: "installation", payload });
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ error: "bad_payload" });
		expect(await installations()).toEqual([]);
		expect(await allRows("SELECT * FROM webhook_deliveries")).toEqual([]);
	});

	it.each([
		["a repo name with a path in it", "acme/docs/../../x"],
		["a dot-dot repo name", "acme/.."],
		["no owner", "/docs"],
	])("rejects %s", async (_label, fullName) => {
		const payload = installationEvent("created", 1, [repo(10, fullName)]);
		const res = await deliver({ event: "installation", payload });
		expect(res.status).toBe(400);
		expect(await repos()).toEqual([]);
	});
});

describe("POST /webhooks/github: ignored deliveries", () => {
	it.each([
		["ping", { zen: "Keep it logically awesome.", hook_id: 1 }],
		["push", { ref: "refs/heads/main" }],
		["installation_target", { action: "renamed", installation: { id: 1 } }],
		["installation", { action: "some_new_action", installation: { id: 1 } }],
		["installation_repositories", { action: "renamed", installation: { id: 1 } }],
	])("answers 204 for %s and leaves no trace", async (event, payload) => {
		const res = await deliver({ event, payload });
		expect(res.status).toBe(204);
		expect(await res.text()).toBe("");
		expect(await allRows("SELECT * FROM webhook_deliveries")).toEqual([]);
		expect(await installations()).toEqual([]);
	});

	it("ignores an installation on an enterprise account", async () => {
		const payload = installationEvent("created", 1, [], { type: "Enterprise", login: "acme-ent" });
		expect((await deliver({ event: "installation", payload })).status).toBe(204);
		expect(await installations()).toEqual([]);
	});
});

describe("POST /webhooks/github: dedupe by X-GitHub-Delivery", () => {
	it("applies a replayed delivery once", async () => {
		const payload = installationEvent("created", 1, [repo(10, "acme/docs")]);
		const first = await deliver({ event: "installation", payload, deliveryId: "d-1" });
		expect(await first.json()).toMatchObject({ duplicate: false });

		const replay = await deliver({ event: "installation", payload, deliveryId: "d-1" });
		expect(replay.status).toBe(200);
		expect(await replay.json()).toEqual({ ok: true, delivery_id: "d-1", duplicate: true });

		expect(await allRows("SELECT delivery_id, event, action FROM webhook_deliveries")).toEqual([
			{ delivery_id: "d-1", event: "installation", action: "created" },
		]);
		expect(await auditEvents()).toHaveLength(1);
	});

	it("writes nothing for a reused delivery id, even with a different payload", async () => {
		await deliver({
			event: "installation",
			payload: installationEvent("created", 1, [repo(10, "acme/docs")]),
			deliveryId: "d-1",
		});
		await deliver({
			event: "installation_repositories",
			payload: installationRepositoriesEvent("added", 1, [repo(12, "acme/secrets")]),
			deliveryId: "d-1",
		});
		expect((await repos()).map((r) => r.repo_id)).toEqual([10]);
	});

	it("writes nothing when a racing copy recorded the delivery after the check", async () => {
		const now = NOW_S();
		await env.DB.prepare(
			"INSERT INTO webhook_deliveries (delivery_id, event, action, received_at) VALUES ('d-3', 'installation', 'created', ?)",
		)
			.bind(now)
			.run();
		// A D1 whose duplicate check runs before the racing copy commits: the
		// SELECT finds nothing, so only the batch's own insert can catch it.
		const racing = new Proxy(env.DB, {
			get(target, prop) {
				if (prop === "prepare") {
					return (sql: string) =>
						sql.startsWith("SELECT 1 FROM webhook_deliveries")
							? { bind: () => ({ first: async () => null }) }
							: target.prepare(sql);
				}
				const value = Reflect.get(target, prop, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		}) as D1Database;

		const applied = await applyDelivery(
			racing,
			{ deliveryId: "d-3", event: "installation", action: "created", now },
			[
				upsertInstallation(
					env.DB,
					{ id: 1, accountLogin: "acme", accountType: "Organization", initialStatus: "active" },
					now,
				),
			],
		);
		expect(applied).toBe(false);
		expect(await installations()).toEqual([]);
		expect(await allRows("SELECT delivery_id FROM webhook_deliveries")).toEqual([
			{ delivery_id: "d-3" },
		]);
	});

	it("records nothing when one of the writes fails", async () => {
		const now = NOW_S();
		await expect(
			applyDelivery(env.DB, { deliveryId: "d-4", event: "installation", action: "created", now }, [
				upsertInstallation(
					env.DB,
					{ id: 1, accountLogin: "acme", accountType: "Organization", initialStatus: "active" },
					now,
				),
				env.DB.prepare("INSERT INTO installations (id) VALUES (2)"),
			]),
		).rejects.toThrow();
		expect(await installations()).toEqual([]);
		// Not marked as seen, so GitHub's redelivery can still apply it.
		expect(await allRows("SELECT delivery_id FROM webhook_deliveries")).toEqual([]);
	});
});

describe("installation events", () => {
	it("created stores the installation and its repos", async () => {
		await install(1, [repo(10, "acme/docs"), repo(11, "acme/api")]);
		expect(await installations()).toEqual([
			{ id: 1, account_login: "acme", account_type: "Organization", status: "active" },
		]);
		expect(await repos()).toEqual([
			{ repo_id: 10, installation_id: 1, full_name: "acme/docs" },
			{ repo_id: 11, installation_id: 1, full_name: "acme/api" },
		]);
		expect(await auditEvents()).toEqual([
			{ event: "installation.created", repo: null, actor: "octocat", session_id: null },
		]);
	});

	it("created for an already suspended installation stores it as suspended", async () => {
		const payload = installationEvent("created", 1, [], { suspended: true });
		await deliver({ event: "installation", payload });
		expect(await installations()).toMatchObject([{ status: "suspended" }]);
	});

	it("created on a user account stores the account type", async () => {
		const payload = installationEvent("created", 2, [repo(20, "octocat/dotfiles")], {
			login: "octocat",
			type: "User",
		});
		await deliver({ event: "installation", payload });
		expect(await installations()).toEqual([
			{ id: 2, account_login: "octocat", account_type: "User", status: "active" },
		]);
	});

	it("deleted marks it deleted, drops its repos and revokes its sessions", async () => {
		await install(1);
		await install(2, [repo(20, "globex/site")]);
		await liveSession("s-docs", 1, 10);
		await liveSession("s-api", 1, 11);
		await liveSession("s-globex", 2, 20);

		const res = await deliver({ event: "installation", payload: installationEvent("deleted", 1) });
		expect(res.status).toBe(200);

		expect((await installations()).map((i) => [i.id, i.status])).toEqual([
			[1, "deleted"],
			[2, "active"],
		]);
		expect((await repos()).map((r) => r.repo_id)).toEqual([20]);
		expect(await sessionState("s-docs")).toMatchObject({ revoke_reason: "installation_deleted" });
		expect(await sessionState("s-api")).toMatchObject({ revoke_reason: "installation_deleted" });
		expect(await sessionState("s-globex")).toEqual({ revoked_at: null, revoke_reason: null });
		expect((await auditEvents()).filter((a) => a.event === "session.revoked")).toHaveLength(2);
	});

	it("deleted for an installation never seen before is recorded as deleted", async () => {
		await deliver({ event: "installation", payload: installationEvent("deleted", 7) });
		expect(await installations()).toMatchObject([{ id: 7, status: "deleted" }]);
	});

	it("a late created after deleted doesn't bring the installation or its repos back", async () => {
		await install(1);
		await deliver({ event: "installation", payload: installationEvent("deleted", 1) });
		await install(1, [repo(10, "acme/docs")]);
		await deliver({
			event: "installation_repositories",
			payload: installationRepositoriesEvent("added", 1, [repo(12, "acme/web")]),
		});
		await deliver({ event: "installation", payload: installationEvent("unsuspend", 1) });
		expect(await installations()).toMatchObject([{ id: 1, status: "deleted" }]);
		expect(await repos()).toEqual([]);
	});

	it("suspend marks it suspended and revokes its sessions; unsuspend doesn't restore them", async () => {
		await install(1);
		await liveSession("s-docs", 1, 10);

		await deliver({
			event: "installation",
			payload: installationEvent("suspend", 1, [], { suspended: true }),
		});
		expect(await installations()).toMatchObject([{ status: "suspended" }]);
		expect(await sessionState("s-docs")).toMatchObject({ revoke_reason: "installation_suspended" });
		expect((await repos()).map((r) => r.repo_id)).toEqual([10, 11]);

		await deliver({ event: "installation", payload: installationEvent("unsuspend", 1) });
		expect(await installations()).toMatchObject([{ status: "active" }]);
		expect(await sessionState("s-docs")).toMatchObject({ revoke_reason: "installation_suspended" });
	});

	it("new_permissions_accepted refreshes the account and keeps the status", async () => {
		await install(1);
		await deliver({ event: "installation", payload: installationEvent("suspend", 1) });
		await deliver({
			event: "installation",
			payload: installationEvent("new_permissions_accepted", 1, [], { login: "acme-inc" }),
		});
		expect(await installations()).toMatchObject([
			{ account_login: "acme-inc", status: "suspended" },
		]);
	});
});

describe("installation_repositories events", () => {
	it("added stores the new repos", async () => {
		await install(1, [repo(10, "acme/docs")]);
		await deliver({
			event: "installation_repositories",
			payload: installationRepositoriesEvent("added", 1, [repo(12, "acme/web")]),
		});
		expect((await repos()).map((r) => r.full_name)).toEqual(["acme/docs", "acme/web"]);
		expect((await auditEvents()).at(-1)).toEqual({
			event: "repo.added",
			repo: "acme/web",
			actor: "octocat",
			session_id: null,
		});
	});

	it("added for an installation the registry missed stores both", async () => {
		await deliver({
			event: "installation_repositories",
			payload: installationRepositoriesEvent("added", 5, [repo(50, "acme/docs")]),
		});
		expect(await installations()).toMatchObject([{ id: 5, status: "active" }]);
		expect(await repos()).toEqual([{ repo_id: 50, installation_id: 5, full_name: "acme/docs" }]);
	});

	it("added to a suspended installation keeps it suspended", async () => {
		await install(1, [repo(10, "acme/docs")]);
		await deliver({ event: "installation", payload: installationEvent("suspend", 1) });
		await deliver({
			event: "installation_repositories",
			payload: installationRepositoriesEvent("added", 1, [repo(12, "acme/web")]),
		});
		expect(await installations()).toMatchObject([{ status: "suspended" }]);
	});

	it("removed drops the repo and revokes only the sessions on it", async () => {
		await install(1, [repo(10, "acme/docs"), repo(11, "acme/api")]);
		await liveSession("s-docs", 1, 10);
		await liveSession("s-api", 1, 11);

		const res = await deliver({
			event: "installation_repositories",
			payload: installationRepositoriesEvent("removed", 1, [repo(10, "acme/docs")]),
		});
		expect(res.status).toBe(200);

		expect((await repos()).map((r) => r.repo_id)).toEqual([11]);
		expect(await sessionState("s-docs")).toMatchObject({
			revoked_at: expect.any(Number),
			revoke_reason: "repo_removed",
		});
		expect(await sessionState("s-api")).toEqual({ revoked_at: null, revoke_reason: null });
		expect(await installations()).toMatchObject([{ status: "active" }]);
		const audit = await auditEvents();
		expect(audit).toContainEqual({
			event: "repo.removed",
			repo: "acme/docs",
			actor: "octocat",
			session_id: null,
		});
		expect(audit).toContainEqual({
			event: "session.revoked",
			repo: "acme/docs",
			actor: "github",
			session_id: "s-docs",
		});
	});
});
