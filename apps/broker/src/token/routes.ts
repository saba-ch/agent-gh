import {
	isSessionToken,
	type TokenError,
	type TokenErrorCode,
	type TokenResponse,
} from "@agent-gh/shared";
import type { Context } from "hono";
import type { AppEnv } from "../app.ts";
import { appClientFromEnv, type BrokerDeps, clockFrom } from "../config.ts";
import { GitHubError } from "../github/errors.ts";
import { BUILT_IN_POLICY } from "../policy.ts";
import { limiterFor, RATE_LIMITS } from "../rate-limit.ts";
import {
	auditSession,
	findSessionByToken,
	installState,
	revokeSession,
	type SessionRow,
} from "../sessions.ts";

/**
 * POST /token and DELETE /session: what an agent does with the session
 * token it got from a device login.
 *
 * POST /token rechecks everything on every call before minting, in this
 * order, and mints nothing when a check fails:
 *   1. the bearer token is a session the broker knows;
 *   2. the session is under its rate limit (30 calls per 60 s);
 *   3. the session is not revoked and not expired;
 *   4. the installation is active and still has the repo;
 *   5. the policy still allows the role on the repo.
 * Then it mints a 1-hour token for exactly that repo and role and writes a
 * `token.minted` audit row before handing the token out. The GitHub token is
 * never stored or logged.
 *
 * Every refusal for a known session writes a `token.denied` row, except a
 * 429, so a client stuck at its limit can't fill the audit log. Unknown
 * tokens write nothing: they name no session to log against.
 */

const NO_STORE = { "Cache-Control": "no-store", Pragma: "no-cache" } as const;

function fail(
	c: Context<AppEnv>,
	status: 400 | 401 | 403 | 429 | 502,
	error: TokenErrorCode,
	description: string,
	headers: Record<string, string> = {},
) {
	const body: TokenError = { error, error_description: description };
	if (status === 401) {
		// RFC 6750 section 3. The description stays in the JSON body: header
		// values must be plain ASCII.
		headers["WWW-Authenticate"] = 'Bearer realm="agent-gh", error="invalid_token"';
	}
	return c.json(body, status, { ...NO_STORE, ...headers });
}

/** The session token from `Authorization: Bearer agh_…`, or null. */
function bearerToken(c: Context<AppEnv>): string | null {
	const auth = c.req.header("authorization");
	if (!auth) return null;
	const match = /^Bearer +(\S+) *$/i.exec(auth);
	const token = match?.[1];
	return token && isSessionToken(token) ? token : null;
}

const UNKNOWN_TOKEN = "Send a session token from agent-gh login as `Authorization: Bearer agh_…`.";

async function sessionFrom(c: Context<AppEnv>): Promise<SessionRow | null> {
	const token = bearerToken(c);
	return token ? findSessionByToken(c.env.DB, token) : null;
}

function iso(seconds: number): string {
	return new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function tokenHandler(deps: BrokerDeps) {
	const clock = clockFrom(deps);
	const policy = deps.policy ?? BUILT_IN_POLICY;
	return async (c: Context<AppEnv>) => {
		const session = await sessionFrom(c);
		if (!session) return fail(c, 401, "invalid_token", UNKNOWN_TOKEN);

		const limiter = limiterFor(c.env, deps, "token");
		if (!(await limiter.limit(session.id))) {
			const { limit, period } = RATE_LIMITS.token;
			return fail(
				c,
				429,
				"rate_limited",
				`Too many token requests: ${limit} per ${period} s per session. Cache tokens until shortly before they expire.`,
				{ "Retry-After": String(period) },
			);
		}

		const now = clock.s();
		const deny = (reason: string, extra: Record<string, unknown> = {}) =>
			auditSession(c.env.DB, "token.denied", session, "agent", { reason, ...extra }, now);

		if (session.revokedAt !== null) {
			await deny("session_revoked", { revoke_reason: session.revokeReason });
			return fail(
				c,
				401,
				"session_revoked",
				`This session was revoked (${session.revokeReason ?? "revoked"}). Run agent-gh login again.`,
			);
		}
		if (now >= session.expiresAt) {
			await deny("session_expired");
			return fail(c, 401, "session_expired", "This session expired. Run agent-gh login again.");
		}

		const state = await installState(c.env.DB, session);
		if (state.kind === "suspended") {
			await deny("installation_suspended");
			return fail(
				c,
				403,
				"installation_suspended",
				`The agent-gh GitHub App is suspended on ${session.repoFullName.split("/")[0]}.`,
			);
		}
		if (state.kind === "gone") {
			// Final: GitHub gives a reinstall a new installation id, and a repo
			// that comes back is a new grant that needs a new login.
			await revokeSession(c.env.DB, session, state.reason, "broker", now);
			await deny("repo_not_installed", { registry: state.reason });
			return fail(
				c,
				403,
				"repo_not_installed",
				`The agent-gh GitHub App no longer has access to ${session.repoFullName}; this session is revoked.`,
			);
		}

		if (!policy.allowsRole(session.repoFullName, session.role)) {
			await deny("role_not_allowed");
			return fail(
				c,
				403,
				"role_not_allowed",
				`The ${session.role} role is no longer allowed on ${session.repoFullName}.`,
			);
		}

		const github = await appClientFromEnv(c.env, deps);
		let minted: Awaited<ReturnType<typeof github.mintInstallationToken>>;
		try {
			minted = await github.mintInstallationToken(
				session.installationId,
				session.repoId,
				session.role,
			);
		} catch (err) {
			if (!(err instanceof GitHubError)) throw err;
			console.error(`token: mint failed (${err.kind}, ${err.status}): ${err.message}`);
			const detail = { github: err.kind, status: err.status, request_id: err.requestId ?? null };
			// GitHub says the installation or the repo is gone, but no webhook
			// has said so yet. Refuse without revoking: the registry is updated
			// only from webhooks, and a 404 can be passing.
			if (err.kind === "not_found" || err.kind === "unprocessable") {
				await deny("repo_not_installed", detail);
				return fail(
					c,
					403,
					"repo_not_installed",
					`GitHub says the agent-gh GitHub App can't reach ${session.repoFullName}.`,
				);
			}
			if (err.status === 403) {
				await deny("installation_suspended", detail);
				return fail(
					c,
					403,
					"installation_suspended",
					`GitHub refused to mint a token for ${session.repoFullName}; the App may be suspended there.`,
				);
			}
			await deny("github_error", detail);
			return fail(
				c,
				502,
				"github_error",
				"GitHub didn't mint a token. Nothing was handed out; try again shortly.",
			);
		}

		try {
			await auditSession(
				c.env.DB,
				"token.minted",
				session,
				"agent",
				{ expires_at: minted.expiresAt, permissions: minted.permissions },
				now,
			);
		} catch (err) {
			// No audit row, no token: take it back before failing.
			await github.revokeInstallationToken(minted.token);
			throw err;
		}

		const reply: TokenResponse = {
			token: minted.token,
			expires_at: minted.expiresAt,
			repo: session.repoFullName,
			role: session.role,
			permissions: minted.permissions,
			session_id: session.id,
			session_expires_at: iso(session.expiresAt),
		};
		return c.json(reply, 200, NO_STORE);
	};
}

export function logoutHandler(deps: BrokerDeps) {
	const clock = clockFrom(deps);
	return async (c: Context<AppEnv>) => {
		const session = await sessionFrom(c);
		if (!session) return fail(c, 401, "invalid_token", UNKNOWN_TOKEN);
		// Idempotent: a session already revoked or expired is already logged out.
		await revokeSession(c.env.DB, session, "logout", "agent", clock.s());
		return c.body(null, 204, NO_STORE);
	};
}
