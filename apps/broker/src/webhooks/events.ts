import {
	type AccountType,
	type InstallationInfo,
	type RepoInfo,
	removeAllRepos,
	removeRepos,
	revokeSessions,
	setInstallationStatus,
	upsertInstallation,
	upsertRepos,
} from "../registry.ts";

/**
 * Turns a verified GitHub webhook into registry writes.
 *
 * Handled (action names from GitHub's webhook docs, to be checked against real
 * deliveries in milestone 7):
 *
 * | event                     | action                   | effect                                   |
 * | ------------------------- | ------------------------ | ---------------------------------------- |
 * | installation              | created                  | store installation and its repos         |
 * | installation              | new_permissions_accepted | refresh the installation                 |
 * | installation              | unsuspend                | mark active (revoked sessions stay so)   |
 * | installation              | suspend                  | mark suspended, revoke its sessions      |
 * | installation              | deleted                  | mark deleted, drop repos, revoke sessions |
 * | installation_repositories | added                    | store the repos                          |
 * | installation_repositories | removed                  | drop the repos, revoke their sessions    |
 *
 * Every other event or action is ignored.
 */

export type WebhookPlan =
	| { kind: "ignore"; reason: string }
	| { kind: "invalid"; problem: string }
	| { kind: "apply"; event: string; action: string; statements: D1PreparedStatement[] };

export interface WebhookContext {
	db: D1Database;
	deliveryId: string;
	/** Unix seconds. */
	now: number;
}

export function planWebhook(event: string, payload: unknown, ctx: WebhookContext): WebhookPlan {
	if (event !== "installation" && event !== "installation_repositories") {
		return { kind: "ignore", reason: `event ${event} is not handled` };
	}
	if (!isObject(payload)) return { kind: "invalid", problem: "payload is not an object" };
	const action = payload.action;
	if (typeof action !== "string") return { kind: "invalid", problem: "payload has no action" };

	const handler = event === "installation" ? INSTALLATION[action] : REPOSITORIES[action];
	if (!handler) return { kind: "ignore", reason: `${event}.${action} is not handled` };

	const installation = parseInstallation(payload.installation);
	if (typeof installation === "string") return { kind: "invalid", problem: installation };
	if (installation === null) {
		return { kind: "ignore", reason: "installation is not on a user or organization account" };
	}

	const statements = handler(payload, installation, ctx);
	if (typeof statements === "string") return { kind: "invalid", problem: statements };
	return { kind: "apply", event, action, statements };
}

type Handler = (
	payload: Record<string, unknown>,
	installation: InstallationInfo,
	ctx: WebhookContext,
) => D1PreparedStatement[] | string;

const INSTALLATION: Record<string, Handler> = {
	created(payload, inst, ctx) {
		const repos = parseRepos(payload.repositories ?? [], "repositories");
		if (typeof repos === "string") return repos;
		return [
			upsertInstallation(ctx.db, inst, ctx.now),
			...upsertRepos(ctx.db, inst.id, repos, ctx.now),
			installationAudit(ctx, "installation.created", inst, payload),
		];
	},
	new_permissions_accepted(payload, inst, ctx) {
		return [
			upsertInstallation(ctx.db, inst, ctx.now),
			installationAudit(ctx, "installation.new_permissions_accepted", inst, payload),
		];
	},
	unsuspend(payload, inst, ctx) {
		return [
			upsertInstallation(ctx.db, inst, ctx.now),
			setInstallationStatus(ctx.db, inst.id, "active", ctx.now),
			installationAudit(ctx, "installation.unsuspend", inst, payload),
		];
	},
	suspend(payload, inst, ctx) {
		return [
			upsertInstallation(ctx.db, inst, ctx.now),
			setInstallationStatus(ctx.db, inst.id, "suspended", ctx.now),
			installationAudit(ctx, "installation.suspend", inst, payload),
			...revokeSessions(ctx.db, { installationId: inst.id }, "installation_suspended", ctx.now),
		];
	},
	deleted(payload, inst, ctx) {
		return [
			upsertInstallation(ctx.db, inst, ctx.now),
			setInstallationStatus(ctx.db, inst.id, "deleted", ctx.now),
			removeAllRepos(ctx.db, inst.id),
			installationAudit(ctx, "installation.deleted", inst, payload),
			...revokeSessions(ctx.db, { installationId: inst.id }, "installation_deleted", ctx.now),
		];
	},
};

const REPOSITORIES: Record<string, Handler> = {
	added(payload, inst, ctx) {
		const repos = parseRepos(payload.repositories_added, "repositories_added");
		if (typeof repos === "string") return repos;
		return [
			upsertInstallation(ctx.db, inst, ctx.now),
			...upsertRepos(ctx.db, inst.id, repos, ctx.now),
			repoAudit(ctx, "repo.added", inst, repos, payload),
		];
	},
	removed(payload, inst, ctx) {
		const repos = parseRepos(payload.repositories_removed, "repositories_removed");
		if (typeof repos === "string") return repos;
		const repoIds = repos.map((r) => r.id);
		return [
			upsertInstallation(ctx.db, inst, ctx.now),
			removeRepos(ctx.db, inst.id, repoIds),
			repoAudit(ctx, "repo.removed", inst, repos, payload),
			...revokeSessions(ctx.db, { installationId: inst.id, repoIds }, "repo_removed", ctx.now),
		];
	},
};

/** One audit row for an installation event. actor is who did it on GitHub. */
function installationAudit(
	ctx: WebhookContext,
	event: string,
	inst: InstallationInfo,
	payload: Record<string, unknown>,
): D1PreparedStatement {
	return ctx.db
		.prepare(
			`INSERT INTO audit (ts, event, actor, detail)
			 VALUES (?1, ?2, ?3, json_object('installation_id', ?4, 'account', ?5, 'delivery_id', ?6))`,
		)
		.bind(ctx.now, event, senderLogin(payload), inst.id, inst.accountLogin, ctx.deliveryId);
}

/** One audit row per repo added to or removed from an installation. */
function repoAudit(
	ctx: WebhookContext,
	event: string,
	inst: InstallationInfo,
	repos: readonly RepoInfo[],
	payload: Record<string, unknown>,
): D1PreparedStatement {
	return ctx.db
		.prepare(
			`INSERT INTO audit (ts, event, repo, actor, detail)
			 SELECT ?1, ?2, j.value, ?3,
			        json_object('installation_id', ?4, 'delivery_id', ?5)
			 FROM json_each(?6) j`,
		)
		.bind(
			ctx.now,
			event,
			senderLogin(payload),
			inst.id,
			ctx.deliveryId,
			JSON.stringify(repos.map((r) => r.fullName)),
		);
}

function senderLogin(payload: Record<string, unknown>): string {
	const sender = payload.sender;
	if (isObject(sender) && typeof sender.login === "string" && LOGIN.test(sender.login)) {
		return sender.login;
	}
	return "github";
}

// GitHub logins and repo names. Bots have a [bot] suffix.
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/;
const FULL_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const MAX_REPOS = 10_000;

/**
 * The installation object, a problem string when it is malformed, or null
 * when it is on an account kind the registry doesn't hold (an enterprise).
 */
function parseInstallation(value: unknown): InstallationInfo | string | null {
	if (!isObject(value)) return "payload has no installation";
	if (!isGitHubId(value.id)) return "installation has no valid id";
	const account = value.account;
	if (!isObject(account)) return "installation has no account";
	if (typeof account.login !== "string" || !LOGIN.test(account.login)) {
		return "installation account has no valid login";
	}
	const type = account.type;
	if (type !== "User" && type !== "Organization") return null;
	return {
		id: value.id,
		accountLogin: account.login,
		accountType: type satisfies AccountType,
		initialStatus: value.suspended_at ? "suspended" : "active",
	};
}

function parseRepos(value: unknown, field: string): RepoInfo[] | string {
	if (!Array.isArray(value)) return `payload has no ${field} list`;
	if (value.length > MAX_REPOS) return `${field} has more than ${MAX_REPOS} repos`;
	const repos: RepoInfo[] = [];
	for (const repo of value) {
		if (!isObject(repo) || !isGitHubId(repo.id)) return `${field} has a repo without a valid id`;
		const fullName = repo.full_name;
		if (typeof fullName !== "string" || !FULL_NAME.test(fullName) || /\/\.\.?$/.test(fullName)) {
			return `${field} has a repo without a valid full_name`;
		}
		repos.push({ id: repo.id, fullName });
	}
	return repos;
}

function isGitHubId(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}
