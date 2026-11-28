/**
 * The installation registry: which App installations exist, their status,
 * and which repos each one was granted. Webhooks keep it current; login looks
 * repos up in it.
 *
 * Writers here return D1 statements instead of running them, so a webhook can
 * apply all of its writes and its delivery record in one batch, which D1 runs
 * as a single transaction.
 *
 * Rules the statements enforce:
 * - "deleted" is final for an installation id. GitHub gives a reinstall a new
 *   id, so no event, however late or out of order, revives a deleted one or
 *   adds repos to it.
 * - Only installation events change an installation's status. Repo events
 *   refresh the account name and type and leave status alone, so a repo added
 *   to a suspended installation doesn't make it active.
 * - Revoking a session also writes a `session.revoked` audit row for it.
 */

export type InstallationStatus = "active" | "suspended" | "deleted";
export type AccountType = "User" | "Organization";

export interface InstallationInfo {
	id: number;
	accountLogin: string;
	accountType: AccountType;
	/** Status for a row seen for the first time. Existing rows keep theirs. */
	initialStatus: "active" | "suspended";
}

export interface RepoInfo {
	id: number;
	/** owner/name as GitHub reports it. */
	fullName: string;
}

export type RevokeReason = "installation_deleted" | "installation_suspended" | "repo_removed";

/** Inserts the installation, or refreshes its account name and type. Status is untouched. */
export function upsertInstallation(
	db: D1Database,
	installation: InstallationInfo,
	now: number,
): D1PreparedStatement {
	return db
		.prepare(
			`INSERT INTO installations (id, account_login, account_type, status, created_at, updated_at)
			 VALUES (?1, ?2, ?3, ?4, ?5, ?5)
			 ON CONFLICT (id) DO UPDATE SET
			   account_login = excluded.account_login,
			   account_type  = excluded.account_type,
			   updated_at    = excluded.updated_at`,
		)
		.bind(
			installation.id,
			installation.accountLogin,
			installation.accountType,
			installation.initialStatus,
			now,
		);
}

/** Sets an installation's status, unless it is already deleted. */
export function setInstallationStatus(
	db: D1Database,
	installationId: number,
	status: InstallationStatus,
	now: number,
): D1PreparedStatement {
	return db
		.prepare(
			`UPDATE installations SET status = ?1, updated_at = ?2
			 WHERE id = ?3 AND status != 'deleted'`,
		)
		.bind(status, now, installationId);
}

/**
 * Records repos as granted to the installation. A repo already known moves to
 * this installation and takes its current name. A stale row holding the same
 * name for another repo id (a repo deleted and recreated) is dropped first,
 * since names are unique. Nothing is written for a deleted installation.
 *
 * Two statements whatever the number of repos: the list goes in as JSON, so
 * an installation with hundreds of repos stays within D1's query limits.
 */
export function upsertRepos(
	db: D1Database,
	installationId: number,
	repos: readonly RepoInfo[],
	now: number,
): D1PreparedStatement[] {
	const list = JSON.stringify(repos.map((r) => ({ id: r.id, full_name: r.fullName })));
	return [
		db
			.prepare(
				`DELETE FROM repos WHERE EXISTS (
				   SELECT 1 FROM json_each(?1) j
				   WHERE json_extract(j.value, '$.full_name') = repos.full_name COLLATE NOCASE
				     AND json_extract(j.value, '$.id') != repos.repo_id)`,
			)
			.bind(list),
		db
			.prepare(
				`INSERT INTO repos (repo_id, installation_id, full_name, created_at)
				 SELECT json_extract(j.value, '$.id'), ?2, json_extract(j.value, '$.full_name'), ?3
				 FROM json_each(?1) j
				 WHERE EXISTS (SELECT 1 FROM installations WHERE id = ?2 AND status != 'deleted')
				 ON CONFLICT (repo_id) DO UPDATE SET
				   installation_id = excluded.installation_id,
				   full_name       = excluded.full_name`,
			)
			.bind(list, installationId, now),
	];
}

/** Forgets the given repos for this installation. */
export function removeRepos(
	db: D1Database,
	installationId: number,
	repoIds: readonly number[],
): D1PreparedStatement {
	return db
		.prepare(
			`DELETE FROM repos
			 WHERE installation_id = ?1 AND repo_id IN (SELECT value FROM json_each(?2))`,
		)
		.bind(installationId, JSON.stringify(repoIds));
}

/** Forgets every repo of the installation. */
export function removeAllRepos(db: D1Database, installationId: number): D1PreparedStatement {
	return db.prepare("DELETE FROM repos WHERE installation_id = ?1").bind(installationId);
}

/**
 * Revokes the live sessions of an installation, or only those on the given
 * repos, and writes one audit row per revoked session. Sessions already
 * revoked or expired are left as they are.
 */
export function revokeSessions(
	db: D1Database,
	target: { installationId: number; repoIds?: readonly number[] },
	reason: RevokeReason,
	now: number,
): D1PreparedStatement[] {
	const repoFilter = target.repoIds
		? "AND repo_id IN (SELECT value FROM json_each(?4))"
		: "AND ?4 IS NULL";
	const where = `installation_id = ?3 ${repoFilter} AND revoked_at IS NULL AND expires_at > ?1`;
	const repoIds = target.repoIds ? JSON.stringify(target.repoIds) : null;
	return [
		db
			.prepare(
				`INSERT INTO audit (ts, event, session_id, repo, role, actor, detail)
				 SELECT ?1, 'session.revoked', id, repo_full_name, role, 'github',
				        json_object('reason', ?2)
				 FROM sessions WHERE ${where}`,
			)
			.bind(now, reason, target.installationId, repoIds),
		db
			.prepare(`UPDATE sessions SET revoked_at = ?1, revoke_reason = ?2 WHERE ${where}`)
			.bind(now, reason, target.installationId, repoIds),
	];
}

export interface RegistryEntry {
	repoId: number;
	fullName: string;
	installationId: number;
	installationStatus: InstallationStatus;
}

/** Looks a repo up by owner/name, ignoring case as GitHub does. */
export async function findRepo(db: D1Database, fullName: string): Promise<RegistryEntry | null> {
	const row = await db
		.prepare(
			`SELECT r.repo_id, r.full_name, r.installation_id, i.status
			 FROM repos r JOIN installations i ON i.id = r.installation_id
			 WHERE r.full_name = ?1`,
		)
		.bind(fullName)
		.first<{ repo_id: number; full_name: string; installation_id: number; status: string }>();
	if (!row) return null;
	return {
		repoId: row.repo_id,
		fullName: row.full_name,
		installationId: row.installation_id,
		installationStatus: row.status as InstallationStatus,
	};
}
