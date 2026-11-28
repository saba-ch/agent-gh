import type { Permissions, RoleName } from "./roles.ts";

/**
 * The token exchange API shared by the broker and the CLI.
 *
 * - POST /token with `Authorization: Bearer agh_…` (the session token from
 *   POST /device/token) mints a fresh 1-hour GitHub installation token for
 *   the session's one repo and role. No body.
 * - DELETE /session with the same header ends the session (logout).
 */

/** 200 reply to POST /token. */
export interface TokenResponse {
	/** The GitHub installation token. The broker doesn't keep it. */
	token: string;
	/** ISO 8601 time GitHub expires the token (1 hour after minting). */
	expires_at: string;
	/** owner/name. */
	repo: string;
	role: RoleName;
	/** The permissions GitHub says the token has. */
	permissions: Permissions;
	session_id: string;
	/** ISO 8601 time the broker session ends; no token is minted after it. */
	session_expires_at: string;
}

/** Errors POST /token and DELETE /session answer with. */
export type TokenErrorCode =
	/** 400: the request is malformed. */
	| "invalid_request"
	/** 401: no session token, or one the broker doesn't know. */
	| "invalid_token"
	/** 401: the session ran past its lifetime; log in again. */
	| "session_expired"
	/** 401: the session was revoked (logout, uninstall, repo removed); log in again. */
	| "session_revoked"
	/** 403: the App is suspended on the repo's account; may come back. */
	| "installation_suspended"
	/** 403: the App no longer has the repo; the session is revoked. */
	| "repo_not_installed"
	/** 403: the broker's policy no longer allows this role on the repo. */
	| "role_not_allowed"
	/** 429: too many calls; see Retry-After. */
	| "rate_limited"
	/** 502: GitHub failed or answered something unexpected. Retry later. */
	| "github_error";

/** Body of every non-2xx reply from POST /token and DELETE /session. */
export interface TokenError {
	error: TokenErrorCode;
	error_description?: string;
}

/** True for something shaped like a session token: agh_ then 43 base64url characters. */
export function isSessionToken(value: string): boolean {
	return /^agh_[A-Za-z0-9_-]{43}$/.test(value);
}
