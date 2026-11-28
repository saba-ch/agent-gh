import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import {
	findRepo,
	type InstallationInfo,
	removeAllRepos,
	removeRepos,
	revokeSessions,
	setInstallationStatus,
	upsertInstallation,
	upsertRepos,
} from "../src/registry.ts";
import { allRows, insertSession, resetDb, sessionState } from "./db.ts";

const NOW = 1_800_000_000;
const db = env.DB;

const ACME: InstallationInfo = {
	id: 1,
	accountLogin: "acme",
	accountType: "Organization",
	initialStatus: "active",
};

function run(statements: D1PreparedStatement | D1PreparedStatement[]) {
	return db.batch(Array.isArray(statements) ? statements : [statements]);
}

async function installation(id: number) {
	return db
		.prepare(
			"SELECT account_login, account_type, status, updated_at FROM installations WHERE id = ?",
		)
		.bind(id)
		.first();
}

function repos() {
	return allRows<{ repo_id: number; installation_id: number; full_name: string }>(
		"SELECT repo_id, installation_id, full_name FROM repos ORDER BY repo_id",
	);
}

beforeEach(resetDb);

describe("upsertInstallation", () => {
	it("stores a new installation with its initial status", async () => {
		await run(upsertInstallation(db, { ...ACME, initialStatus: "suspended" }, NOW));
		expect(await installation(1)).toEqual({
			account_login: "acme",
			account_type: "Organization",
			status: "suspended",
			updated_at: NOW,
		});
	});

	it("refreshes the account of a known installation and keeps its status", async () => {
		await run(upsertInstallation(db, ACME, NOW));
		await run(setInstallationStatus(db, 1, "suspended", NOW));
		await run(upsertInstallation(db, { ...ACME, accountLogin: "acme-renamed" }, NOW + 5));
		expect(await installation(1)).toEqual({
			account_login: "acme-renamed",
			account_type: "Organization",
			status: "suspended",
			updated_at: NOW + 5,
		});
	});
});

describe("setInstallationStatus", () => {
	it("moves between active and suspended", async () => {
		await run(upsertInstallation(db, ACME, NOW));
		await run(setInstallationStatus(db, 1, "suspended", NOW + 1));
		expect(await installation(1)).toMatchObject({ status: "suspended" });
		await run(setInstallationStatus(db, 1, "active", NOW + 2));
		expect(await installation(1)).toMatchObject({ status: "active", updated_at: NOW + 2 });
	});

	it("never revives a deleted installation", async () => {
		await run(upsertInstallation(db, ACME, NOW));
		await run(setInstallationStatus(db, 1, "deleted", NOW + 1));
		await run(setInstallationStatus(db, 1, "active", NOW + 2));
		await run(setInstallationStatus(db, 1, "suspended", NOW + 3));
		expect(await installation(1)).toMatchObject({ status: "deleted", updated_at: NOW + 1 });
	});
});

describe("upsertRepos", () => {
	beforeEach(async () => {
		await run([
			upsertInstallation(db, ACME, NOW),
			upsertInstallation(db, { ...ACME, id: 2, accountLogin: "globex" }, NOW),
		]);
	});

	it("adds repos to the installation", async () => {
		await run(
			upsertRepos(
				db,
				1,
				[
					{ id: 10, fullName: "acme/docs" },
					{ id: 11, fullName: "acme/api" },
				],
				NOW,
			),
		);
		expect(await repos()).toEqual([
			{ repo_id: 10, installation_id: 1, full_name: "acme/docs" },
			{ repo_id: 11, installation_id: 1, full_name: "acme/api" },
		]);
	});

	it("is idempotent", async () => {
		const stmts = upsertRepos(db, 1, [{ id: 10, fullName: "acme/docs" }], NOW);
		await run(stmts);
		await run(upsertRepos(db, 1, [{ id: 10, fullName: "acme/docs" }], NOW));
		expect(await repos()).toHaveLength(1);
	});

	it("takes the new name of a renamed repo", async () => {
		await run(upsertRepos(db, 1, [{ id: 10, fullName: "acme/docs" }], NOW));
		await run(upsertRepos(db, 1, [{ id: 10, fullName: "acme/handbook" }], NOW));
		expect(await repos()).toEqual([
			{ repo_id: 10, installation_id: 1, full_name: "acme/handbook" },
		]);
	});

	it("moves a repo to the installation that now has it", async () => {
		await run(upsertRepos(db, 1, [{ id: 10, fullName: "acme/docs" }], NOW));
		await run(upsertRepos(db, 2, [{ id: 10, fullName: "globex/docs" }], NOW));
		expect(await repos()).toEqual([{ repo_id: 10, installation_id: 2, full_name: "globex/docs" }]);
	});

	it("drops a stale row that holds the same name for another repo id", async () => {
		await run(upsertRepos(db, 1, [{ id: 10, fullName: "acme/docs" }], NOW));
		await run(upsertRepos(db, 1, [{ id: 20, fullName: "ACME/Docs" }], NOW));
		expect(await repos()).toEqual([{ repo_id: 20, installation_id: 1, full_name: "ACME/Docs" }]);
	});

	it("stores hundreds of repos with two statements", async () => {
		const many = Array.from({ length: 500 }, (_, i) => ({ id: 1000 + i, fullName: `acme/r${i}` }));
		const stmts = upsertRepos(db, 1, many, NOW);
		expect(stmts).toHaveLength(2);
		await run(stmts);
		expect(await repos()).toHaveLength(500);
	});

	it("adds nothing to a deleted installation", async () => {
		await run(setInstallationStatus(db, 1, "deleted", NOW));
		await run(upsertRepos(db, 1, [{ id: 10, fullName: "acme/docs" }], NOW));
		expect(await repos()).toEqual([]);
	});

	it("adds nothing to an unknown installation", async () => {
		await run(upsertRepos(db, 3, [{ id: 10, fullName: "acme/docs" }], NOW));
		expect(await repos()).toEqual([]);
	});
});

describe("removeRepos and removeAllRepos", () => {
	beforeEach(async () => {
		await run([
			upsertInstallation(db, ACME, NOW),
			upsertInstallation(db, { ...ACME, id: 2, accountLogin: "globex" }, NOW),
			...upsertRepos(
				db,
				1,
				[
					{ id: 10, fullName: "acme/docs" },
					{ id: 11, fullName: "acme/api" },
					{ id: 12, fullName: "acme/web" },
				],
				NOW,
			),
			...upsertRepos(db, 2, [{ id: 20, fullName: "globex/docs" }], NOW),
		]);
	});

	it("removes only the listed repos of that installation", async () => {
		await run(removeRepos(db, 1, [10, 12, 20]));
		expect((await repos()).map((r) => r.repo_id)).toEqual([11, 20]);
	});

	it("removes every repo of one installation", async () => {
		await run(removeAllRepos(db, 1));
		expect((await repos()).map((r) => r.repo_id)).toEqual([20]);
	});
});

describe("revokeSessions", () => {
	beforeEach(async () => {
		const live = { createdAt: NOW - 100, expiresAt: NOW + 3600 };
		await insertSession({ id: "s-docs", installationId: 1, repoId: 10, ...live });
		await insertSession({
			id: "s-api",
			installationId: 1,
			repoId: 11,
			repoFullName: "acme/api",
			role: "maintainer",
			...live,
		});
		await insertSession({ id: "s-other", installationId: 2, repoId: 20, ...live });
		await insertSession({
			id: "s-expired",
			installationId: 1,
			repoId: 10,
			createdAt: NOW - 7200,
			expiresAt: NOW - 1,
		});
		await insertSession({
			id: "s-logged-out",
			installationId: 1,
			repoId: 10,
			...live,
			revokedAt: 5,
		});
	});

	it("revokes every live session of the installation and audits each", async () => {
		await run(revokeSessions(db, { installationId: 1 }, "installation_deleted", NOW));

		expect(await sessionState("s-docs")).toEqual({
			revoked_at: NOW,
			revoke_reason: "installation_deleted",
		});
		expect(await sessionState("s-api")).toEqual({
			revoked_at: NOW,
			revoke_reason: "installation_deleted",
		});
		expect(await sessionState("s-other")).toEqual({ revoked_at: null, revoke_reason: null });
		expect(await sessionState("s-expired")).toEqual({ revoked_at: null, revoke_reason: null });
		expect(await sessionState("s-logged-out")).toEqual({ revoked_at: 5, revoke_reason: "logout" });

		expect(
			await allRows(
				"SELECT ts, event, session_id, repo, role, actor, detail FROM audit ORDER BY session_id",
			),
		).toEqual([
			{
				ts: NOW,
				event: "session.revoked",
				session_id: "s-api",
				repo: "acme/api",
				role: "maintainer",
				actor: "github",
				detail: '{"reason":"installation_deleted"}',
			},
			{
				ts: NOW,
				event: "session.revoked",
				session_id: "s-docs",
				repo: "acme/docs",
				role: "contributor",
				actor: "github",
				detail: '{"reason":"installation_deleted"}',
			},
		]);
	});

	it("revokes only sessions on the listed repos", async () => {
		await run(revokeSessions(db, { installationId: 1, repoIds: [10] }, "repo_removed", NOW));
		expect(await sessionState("s-docs")).toEqual({
			revoked_at: NOW,
			revoke_reason: "repo_removed",
		});
		expect(await sessionState("s-api")).toEqual({ revoked_at: null, revoke_reason: null });
		expect(await allRows("SELECT session_id FROM audit")).toEqual([{ session_id: "s-docs" }]);
	});

	it("leaves another installation's session on the same repo id alone", async () => {
		await run(revokeSessions(db, { installationId: 2, repoIds: [10] }, "repo_removed", NOW));
		expect(await sessionState("s-docs")).toEqual({ revoked_at: null, revoke_reason: null });
	});

	it("does nothing a second time", async () => {
		await run(revokeSessions(db, { installationId: 1 }, "installation_suspended", NOW));
		await run(revokeSessions(db, { installationId: 1 }, "installation_deleted", NOW + 10));
		expect(await sessionState("s-docs")).toEqual({
			revoked_at: NOW,
			revoke_reason: "installation_suspended",
		});
		expect(await allRows("SELECT id FROM audit")).toHaveLength(2);
	});
});

describe("findRepo", () => {
	it("finds a repo by name in any case, with its installation's status", async () => {
		await run([
			upsertInstallation(db, ACME, NOW),
			...upsertRepos(db, 1, [{ id: 10, fullName: "Acme/Docs" }], NOW),
			setInstallationStatus(db, 1, "suspended", NOW),
		]);
		expect(await findRepo(db, "acme/docs")).toEqual({
			repoId: 10,
			fullName: "Acme/Docs",
			installationId: 1,
			installationStatus: "suspended",
		});
	});

	it("returns null for an unknown repo", async () => {
		expect(await findRepo(db, "acme/nope")).toBeNull();
	});
});
