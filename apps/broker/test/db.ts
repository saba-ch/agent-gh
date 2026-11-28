import { env } from "cloudflare:workers";

/** Every table in the schema. Storage is shared by the tests in a file. */
export const TABLES = [
	"audit",
	"device_codes",
	"installations",
	"repos",
	"sessions",
	"web_sessions",
	"webhook_deliveries",
] as const;

/** Empties every table, children first. */
export async function resetDb(): Promise<void> {
	await env.DB.batch(TABLES.map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
}

export async function insertSession(s: {
	id: string;
	installationId: number;
	repoId: number;
	repoFullName?: string;
	role?: string;
	createdAt: number;
	expiresAt: number;
	revokedAt?: number;
}): Promise<void> {
	await env.DB.prepare(
		`INSERT INTO sessions (id, token_hash, installation_id, repo_id, repo_full_name, role,
		   approver_login, created_at, expires_at, revoked_at, revoke_reason)
		 VALUES (?, ?, ?, ?, ?, ?, 'octocat', ?, ?, ?, ?)`,
	)
		.bind(
			s.id,
			`hash-${s.id}`,
			s.installationId,
			s.repoId,
			s.repoFullName ?? "acme/docs",
			s.role ?? "contributor",
			s.createdAt,
			s.expiresAt,
			s.revokedAt ?? null,
			s.revokedAt === undefined ? null : "logout",
		)
		.run();
}

export async function sessionState(id: string) {
	return env.DB.prepare("SELECT revoked_at, revoke_reason FROM sessions WHERE id = ?")
		.bind(id)
		.first<{ revoked_at: number | null; revoke_reason: string | null }>();
}

export async function allRows<T>(sql: string, ...params: unknown[]): Promise<T[]> {
	const { results } = await env.DB.prepare(sql)
		.bind(...params)
		.all<T>();
	return results;
}
