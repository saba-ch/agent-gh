import { constantTimeEqual, randomBase64Url, sha256Base64Url, sha256Hex } from "../crypto.ts";

/**
 * The approver's browser session on the approval page, kept in D1.
 *
 * The cookie holds 32 random bytes; D1 holds only their SHA-256. A session is
 * created when the approver leaves for GitHub (to hold the OAuth state and
 * PKCE verifier) and replaced by a new one, with a new id and CSRF token,
 * once they come back signed in. It lives 15 minutes and is never extended.
 */

/** Cookie name; Hono adds the __Host- prefix, which pins it to this host, path / and HTTPS. */
export const WEB_SESSION_COOKIE = "agh_web";
export const WEB_SESSION_TTL_S = 15 * 60;

export interface WebSession {
	idHash: string;
	csrfToken: string;
	oauthState: string | null;
	oauthVerifier: string | null;
	pendingUserCode: string | null;
	githubLogin: string | null;
	githubUserId: number | null;
	expiresAt: number;
}

interface RawWebSession {
	id_hash: string;
	csrf_token: string;
	oauth_state: string | null;
	oauth_verifier: string | null;
	pending_user_code: string | null;
	github_login: string | null;
	github_user_id: number | null;
	expires_at: number;
}

const COOKIE_VALUE = /^[A-Za-z0-9_-]{43}$/;

export interface StartedSignIn {
	cookieValue: string;
	state: string;
	codeChallenge: string;
}

/** Starts a sign-in: a new session holding the OAuth state and PKCE verifier. */
export async function startSignIn(
	db: D1Database,
	pendingUserCode: string | null,
	now: number,
): Promise<StartedSignIn> {
	const cookieValue = randomBase64Url(32);
	const state = randomBase64Url(32);
	const verifier = randomBase64Url(32);
	await db
		.prepare(
			`INSERT INTO web_sessions (id_hash, csrf_token, oauth_state, oauth_verifier,
			   pending_user_code, created_at, expires_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		)
		.bind(
			await sha256Hex(cookieValue),
			randomBase64Url(32),
			state,
			verifier,
			pendingUserCode,
			now,
			now + WEB_SESSION_TTL_S,
		)
		.run();
	return { cookieValue, state, codeChallenge: await sha256Base64Url(verifier) };
}

/** The live session for a cookie value, or null. */
export async function loadWebSession(
	db: D1Database,
	cookieValue: string | undefined,
	now: number,
): Promise<WebSession | null> {
	if (!cookieValue || !COOKIE_VALUE.test(cookieValue)) return null;
	const row = await db
		.prepare("SELECT * FROM web_sessions WHERE id_hash = ? AND expires_at > ?")
		.bind(await sha256Hex(cookieValue), now)
		.first<RawWebSession>();
	if (!row) return null;
	return {
		idHash: row.id_hash,
		csrfToken: row.csrf_token,
		oauthState: row.oauth_state,
		oauthVerifier: row.oauth_verifier,
		pendingUserCode: row.pending_user_code,
		githubLogin: row.github_login,
		githubUserId: row.github_user_id,
		expiresAt: row.expires_at,
	};
}

/** True when the callback's state is the one this session sent to GitHub. */
export function stateMatches(session: WebSession, state: string | undefined): boolean {
	return !!session.oauthState && !!state && constantTimeEqual(session.oauthState, state);
}

/**
 * Finishes a sign-in: deletes the signed-out session (so its state and
 * verifier can't be used twice) and creates a signed-in one with a new id and
 * CSRF token. Returns null when the old session was already used.
 */
export async function completeSignIn(
	db: D1Database,
	session: WebSession,
	user: { id: number; login: string },
	now: number,
): Promise<{ cookieValue: string } | null> {
	const cookieValue = randomBase64Url(32);
	const [deleted] = await db.batch([
		db
			.prepare("DELETE FROM web_sessions WHERE id_hash = ? AND oauth_state IS NOT NULL")
			.bind(session.idHash),
		db
			.prepare(
				`INSERT INTO web_sessions (id_hash, csrf_token, github_login, github_user_id,
				   pending_user_code, created_at, expires_at)
				 SELECT ?, ?, ?, ?, ?, ?, ? WHERE changes() > 0`,
			)
			.bind(
				await sha256Hex(cookieValue),
				randomBase64Url(32),
				user.login,
				user.id,
				session.pendingUserCode,
				now,
				now + WEB_SESSION_TTL_S,
			),
	]);
	if ((deleted?.meta.changes ?? 0) === 0) return null;
	return { cookieValue };
}

/** True when the form's CSRF token is this session's. */
export function csrfMatches(session: WebSession, token: unknown): boolean {
	return (
		typeof token === "string" && token.length > 0 && constantTimeEqual(session.csrfToken, token)
	);
}

/** Ends a session (sign out). */
export async function endWebSession(db: D1Database, session: WebSession): Promise<void> {
	await db.prepare("DELETE FROM web_sessions WHERE id_hash = ?").bind(session.idHash).run();
}
