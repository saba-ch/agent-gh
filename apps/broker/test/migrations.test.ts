import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { ROLE_NAMES } from "@agent-gh/shared";
import { beforeEach, describe, expect, it } from "vitest";

const NOW = 1_800_000_000;

const TABLES = [
	"audit",
	"device_codes",
	"installations",
	"repos",
	"sessions",
	"web_sessions",
	"webhook_deliveries",
];

async function insertInstallation(id: number) {
	await env.DB.prepare(
		`INSERT INTO installations (id, account_login, account_type, created_at, updated_at)
		 VALUES (?, 'acme', 'Organization', ?, ?)`,
	)
		.bind(id, NOW, NOW)
		.run();
}

function insertSession(id: string, role: string, tokenHash = `hash-${id}`) {
	return env.DB.prepare(
		`INSERT INTO sessions (id, token_hash, installation_id, repo_id, repo_full_name, role,
		   approver_login, created_at, expires_at)
		 VALUES (?, ?, 1, 10, 'acme/docs', ?, 'octocat', ?, ?)`,
	)
		.bind(id, tokenHash, role, NOW, NOW + 3600)
		.run();
}

function insertDeviceCode(hash: string, role: string, sessionId: string | null = null) {
	return env.DB.prepare(
		`INSERT INTO device_codes (device_code_hash, user_code, installation_id, repo_id,
		   repo_full_name, role, session_id, created_at, expires_at)
		 VALUES (?, ?, 1, 10, 'acme/docs', ?, ?, ?, ?)`,
	)
		.bind(hash, `CODE-${hash}`, role, sessionId, NOW, NOW + 600)
		.run();
}

// Storage is shared by the tests in a file, so start each test from empty tables.
beforeEach(async () => {
	await env.DB.batch(TABLES.map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
});

describe("0001_init migration", () => {
	it("creates every table", async () => {
		const { results } = await env.DB.prepare(
			"SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
		).all<{ name: string }>();
		const names = results.map((r) => r.name);
		for (const table of TABLES) expect(names).toContain(table);
		expect(names).toContain("d1_migrations");
	});

	it("is recorded once and re-applying is a no-op", async () => {
		await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
		const { results } = await env.DB.prepare("SELECT name FROM d1_migrations").all<{
			name: string;
		}>();
		expect(results.map((r) => r.name)).toEqual(["0001_init.sql", "0002_web_session_sign_in.sql"]);
	});

	it("accepts exactly the shared role names", async () => {
		for (const role of ROLE_NAMES) {
			await insertSession(`s-${role}`, role);
			await insertDeviceCode(`d-${role}`, role);
		}
		await expect(insertSession("s-admin", "admin")).rejects.toThrow(/CHECK constraint/);
		await expect(insertDeviceCode("d-admin", "admin")).rejects.toThrow(/CHECK constraint/);
	});

	it("keeps session token hashes unique", async () => {
		await insertSession("s-1", "read", "same-hash");
		await expect(insertSession("s-2", "read", "same-hash")).rejects.toThrow(/UNIQUE/);
	});

	it("rejects a session that expires before it starts", async () => {
		await expect(
			env.DB.prepare(
				`INSERT INTO sessions (id, token_hash, installation_id, repo_id, repo_full_name, role,
				   approver_login, created_at, expires_at)
				 VALUES ('s-bad', 'h-bad', 1, 10, 'acme/docs', 'read', 'octocat', ?, ?)`,
			)
				.bind(NOW, NOW)
				.run(),
		).rejects.toThrow(/CHECK constraint/);
	});

	it("deletes an installation's repos with it", async () => {
		await insertInstallation(1);
		await env.DB.prepare(
			"INSERT INTO repos (repo_id, installation_id, full_name, created_at) VALUES (10, 1, 'acme/docs', ?)",
		)
			.bind(NOW)
			.run();
		await env.DB.prepare("DELETE FROM installations WHERE id = 1").run();
		const row = await env.DB.prepare("SELECT count(*) AS n FROM repos").first<{ n: number }>();
		expect(row?.n).toBe(0);
	});

	it("rejects a repo for an unknown installation", async () => {
		await expect(
			env.DB.prepare(
				"INSERT INTO repos (repo_id, installation_id, full_name, created_at) VALUES (11, 999, 'acme/x', ?)",
			)
				.bind(NOW)
				.run(),
		).rejects.toThrow(/FOREIGN KEY/);
	});

	it("treats repo names as case-insensitive and unique", async () => {
		await insertInstallation(2);
		const insert = env.DB.prepare(
			"INSERT INTO repos (repo_id, installation_id, full_name, created_at) VALUES (?, 2, ?, ?)",
		);
		await insert.bind(20, "Acme/Docs", NOW).run();
		await expect(insert.bind(21, "acme/docs", NOW).run()).rejects.toThrow(/UNIQUE/);
	});

	it("links a device code only to an existing session", async () => {
		await expect(insertDeviceCode("d-orphan", "read", "no-such-session")).rejects.toThrow(
			/FOREIGN KEY/,
		);
	});

	it("only stores JSON in audit.detail", async () => {
		const insert = env.DB.prepare("INSERT INTO audit (ts, event, detail) VALUES (?, 'test', ?)");
		await insert.bind(NOW, JSON.stringify({ ok: true })).run();
		await insert.bind(NOW, null).run();
		await expect(insert.bind(NOW, "not json").run()).rejects.toThrow(/CHECK constraint/);
	});
});
