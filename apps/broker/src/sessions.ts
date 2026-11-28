import type { RoleName } from "@agent-gh/shared";
import { sha256Hex } from "./crypto.ts";

/**
 * Broker sessions as POST /token and DELETE /session use them: found by the
 * SHA-256 of the bearer token, checked live against the installation
 * registry on every call, revoked on logout.
 */

export interface SessionRow {
	id: string;
	installationId: number;
	repoId: number;
	repoFullName: string;
	role: RoleName;
	approverLogin: string;
	machine: string | null;
	createdAt: number;
	expiresAt: number;
	revokedAt: number | null;
	revokeReason: string | null;
}

interface RawSession {
	id: string;
	installation_id: number;
	repo_id: number;
	repo_full_name: string;
	role: RoleName;
	approver_login: string;
	machine: string | null;
	created_at: number;
	expires_at: number;
	revoked_at: number | null;
	revoke_reason: string | null;
}

/** The session a bearer token belongs to, whatever its state, or null. */
export async function findSessionByToken(
	db: D1Database,
	token: string,
): Promise<SessionRow | null> {
	const r = await db
		.prepare(
			`SELECT id, installation_id, repo_id, repo_full_name, role, approver_login, machine,
			        created_at, expires_at, revoked_at, revoke_reason
			 FROM sessions WHERE token_hash = ?`,
		)
		.bind(await sha256Hex(token))
		.first<RawSession>();
	if (!r) return null;
	return {
		id: r.id,
		installationId: r.installation_id,
		repoId: r.repo_id,
		repoFullName: r.repo_full_name,
		role: r.role,
		approverLogin: r.approver_login,
		machine: r.machine,
		createdAt: r.created_at,
		expiresAt: r.expires_at,
		revokedAt: r.revoked_at,
		revokeReason: r.revoke_reason,
	};
}

/** Where the session's repo stands in the registry right now. */
export type InstallState =
	| { kind: "active" }
	| { kind: "suspended" }
	/** The installation is deleted or unknown, or no longer has the repo. */
	| { kind: "gone"; reason: "installation_deleted" | "repo_removed" };

export async function installState(db: D1Database, session: SessionRow): Promise<InstallState> {
	const row = await db
		.prepare(
			`SELECT
			   (SELECT status FROM installations WHERE id = ?1) AS status,
			   EXISTS (SELECT 1 FROM repos WHERE repo_id = ?2 AND installation_id = ?1) AS has_repo`,
		)
		.bind(session.installationId, session.repoId)
		.first<{ status: string | null; has_repo: number }>();
	if (!row?.status || row.status === "deleted") {
		return { kind: "gone", reason: "installation_deleted" };
	}
	if (row.status === "suspended") return { kind: "suspended" };
	if (row.status !== "active" || !row.has_repo) return { kind: "gone", reason: "repo_removed" };
	return { kind: "active" };
}

export type SessionRevokeReason = "logout" | "installation_deleted" | "repo_removed";

/**
 * Revokes a live session and writes its `session.revoked` audit row, in one
 * transaction. A session already revoked or expired is left alone and no
 * row is written. Returns true when this call revoked it.
 */
export async function revokeSession(
	db: D1Database,
	session: SessionRow,
	reason: SessionRevokeReason,
	actor: string,
	now: number,
): Promise<boolean> {
	const live = "id = ?1 AND revoked_at IS NULL AND expires_at > ?2";
	const [, update] = await db.batch([
		db
			.prepare(
				`INSERT INTO audit (ts, event, session_id, repo, role, actor, detail)
				 SELECT ?2, 'session.revoked', id, repo_full_name, role, ?4, json_object('reason', ?3)
				 FROM sessions WHERE ${live}`,
			)
			.bind(session.id, now, reason, actor),
		db
			.prepare(`UPDATE sessions SET revoked_at = ?2, revoke_reason = ?3 WHERE ${live}`)
			.bind(session.id, now, reason),
	]);
	return (update?.meta.changes ?? 0) > 0;
}

/** Appends an audit row about a session (token.minted, token.denied, …). */
export async function auditSession(
	db: D1Database,
	event: string,
	session: SessionRow,
	actor: string,
	detail: Record<string, unknown>,
	now: number,
): Promise<void> {
	await db
		.prepare(
			`INSERT INTO audit (ts, event, session_id, repo, role, actor, detail)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		)
		.bind(now, event, session.id, session.repoFullName, session.role, actor, JSON.stringify(detail))
		.run();
}
