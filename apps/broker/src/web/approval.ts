import { normalizeUserCode } from "@agent-gh/shared";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { AppEnv } from "../app.ts";
import { appClientFromEnv, type BrokerDeps, clockFrom, oauthFromEnv } from "../config.ts";
import {
	auditForbiddenApproval,
	decideDeviceCode,
	findPendingByUserCode,
	isStillInstalled,
} from "../device/store.ts";
import type { RepoPermission } from "../github/client.ts";
import { GitHubError } from "../github/errors.ts";
import { GitHubOAuthError } from "../github/oauth.ts";
import { APPROVER_PERMISSION, mayApprove } from "../policy.ts";
import { limiterFor, RATE_LIMITS } from "../rate-limit.ts";
import { enterCodePage, messagePage, reviewPage, signInPage } from "./pages.ts";
import {
	completeSignIn,
	csrfMatches,
	loadWebSession,
	startSignIn,
	stateMatches,
	WEB_SESSION_COOKIE,
	WEB_SESSION_TTL_S,
} from "./session.ts";

/**
 * The approval page, where a human approves or denies a device login.
 *
 *   GET  /device            sign-in button, or the code form once signed in
 *   GET  /device/login      starts the GitHub sign-in
 *   GET  /device/callback   GitHub sends the approver back here
 *   POST /device            review a code, then approve or deny it
 *
 * Every POST needs the signed-in session's cookie and its CSRF token, and
 * an Origin header, when the browser sends one, of this broker. Each POST
 * counts against the approver's code entry limit (10 per 60 s). The
 * approver's repo permission is read from GitHub when the code is reviewed
 * and again when it is approved or denied, and the App must still have the
 * repo.
 */

const NO_NEW_CODE =
	"No pending login matches that code. It may have expired (codes last 10 minutes) or already been used. Ask your agent to start a new login.";

/** Headers on every approval page response. */
const pageHeaders: MiddlewareHandler<AppEnv> = async (c, next) => {
	await next();
	c.header("Cache-Control", "no-store");
	c.header(
		"Content-Security-Policy",
		"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
	);
	c.header("X-Frame-Options", "DENY");
	c.header("Referrer-Policy", "no-referrer");
	c.header("X-Content-Type-Options", "nosniff");
};

function setSessionCookie(c: Context<AppEnv>, value: string) {
	setCookie(c, WEB_SESSION_COOKIE, value, {
		prefix: "host",
		httpOnly: true,
		secure: true,
		sameSite: "Lax",
		path: "/",
		maxAge: WEB_SESSION_TTL_S,
	});
}

function readSessionCookie(c: Context<AppEnv>): string | undefined {
	return getCookie(c, WEB_SESSION_COOKIE, "host");
}

function origin(c: Context<AppEnv>): string {
	return new URL(c.req.url).origin;
}

export function registerApprovalRoutes(app: Hono<AppEnv>, deps: BrokerDeps) {
	const clock = clockFrom(deps);
	app.use("/device", pageHeaders);
	app.use("/device/login", pageHeaders);
	app.use("/device/callback", pageHeaders);

	app.get("/device", async (c) => {
		const typed = c.req.query("user_code");
		const userCode = typed === undefined ? null : normalizeUserCode(typed);
		const session = await loadWebSession(c.env.DB, readSessionCookie(c), clock.s());
		if (!session?.githubLogin) return c.html(signInPage(userCode));
		return c.html(
			enterCodePage({
				login: session.githubLogin,
				csrf: session.csrfToken,
				userCode: userCode ?? session.pendingUserCode,
			}),
		);
	});

	app.get("/device/login", async (c) => {
		const typed = c.req.query("user_code");
		const userCode = typed === undefined ? null : normalizeUserCode(typed);
		const oauth = oauthFromEnv(c.env, deps);
		const started = await startSignIn(c.env.DB, userCode, clock.s());
		setSessionCookie(c, started.cookieValue);
		return c.redirect(
			oauth.authorizeUrl({
				state: started.state,
				redirectUri: `${origin(c)}/device/callback`,
				codeChallenge: started.codeChallenge,
			}),
			302,
		);
	});

	app.get("/device/callback", async (c) => {
		const now = clock.s();
		const session = await loadWebSession(c.env.DB, readSessionCookie(c), now);
		if (!session?.oauthState || !session.oauthVerifier) {
			return c.html(
				messagePage({
					title: "Sign-in expired",
					message:
						"This sign-in isn't valid any more. Open the link your agent printed and sign in again.",
					kind: "err",
				}),
				400,
			);
		}
		if (!stateMatches(session, c.req.query("state"))) {
			return c.html(
				messagePage({
					title: "Sign-in didn't match",
					message:
						"GitHub sent back a sign-in this page didn't start. Open the link your agent printed and sign in again.",
					kind: "err",
				}),
				400,
			);
		}
		if (c.req.query("error") !== undefined) {
			return c.html(
				messagePage({
					title: "Sign-in cancelled",
					message: "GitHub sign-in was cancelled, so nothing was approved.",
					kind: "warn",
				}),
				400,
			);
		}
		const code = c.req.query("code");
		if (!code || code.length > 100) {
			return c.html(
				messagePage({
					title: "Sign-in failed",
					message: "GitHub sent no sign-in code.",
					kind: "err",
				}),
				400,
			);
		}

		let user: { id: number; login: string };
		try {
			user = await oauthFromEnv(c.env, deps).identify({
				code,
				redirectUri: `${origin(c)}/device/callback`,
				codeVerifier: session.oauthVerifier,
			});
		} catch (err) {
			if (!(err instanceof GitHubOAuthError)) throw err;
			console.warn(`approval sign-in failed: ${err.code}`);
			return c.html(
				messagePage({
					title: "Sign-in failed",
					message:
						"GitHub didn't accept the sign-in. Open the link your agent printed and try again.",
					kind: "err",
				}),
				400,
			);
		}

		const signedIn = await completeSignIn(c.env.DB, session, user, now);
		if (!signedIn) {
			return c.html(
				messagePage({
					title: "Sign-in expired",
					message: "This sign-in was already used.",
					kind: "err",
				}),
				400,
			);
		}
		setSessionCookie(c, signedIn.cookieValue);
		const back = session.pendingUserCode
			? `/device?user_code=${encodeURIComponent(session.pendingUserCode)}`
			: "/device";
		return c.redirect(back, 303);
	});

	app.post("/device", async (c) => {
		const now = clock.s();
		const sentOrigin = c.req.header("origin");
		if (sentOrigin !== undefined && sentOrigin !== origin(c)) {
			return c.html(
				messagePage({
					title: "Not allowed",
					message: "This form came from another site.",
					kind: "err",
				}),
				403,
			);
		}
		const session = await loadWebSession(c.env.DB, readSessionCookie(c), now);
		if (!session?.githubLogin) {
			deleteCookie(c, WEB_SESSION_COOKIE, { prefix: "host", path: "/", secure: true });
			return c.html(
				messagePage({
					title: "Signed out",
					message:
						"Your sign-in expired (it lasts 15 minutes). Open the link your agent printed and sign in again.",
					kind: "err",
				}),
				401,
			);
		}
		const login = session.githubLogin;

		const type = (c.req.header("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
		const declared = Number(c.req.header("content-length") ?? "0");
		if (type !== "application/x-www-form-urlencoded" || declared > 4096) {
			return c.html(
				messagePage({ title: "Bad request", message: "Send the page's form.", kind: "err", login }),
				400,
			);
		}
		const form = new URLSearchParams(await c.req.text());
		if (!csrfMatches(session, form.get("csrf"))) {
			return c.html(
				messagePage({
					title: "Not allowed",
					message: "This form is out of date. Go back, reload the page and try again.",
					kind: "err",
					login,
				}),
				403,
			);
		}

		const decision = form.get("decision");
		if (decision !== "review" && decision !== "approve" && decision !== "deny") {
			return c.html(
				messagePage({ title: "Bad request", message: "Unknown action.", kind: "err", login }),
				400,
			);
		}
		// Each code entry counts against the approver (RFC 8628 section 5.1),
		// so a signed-in account can't walk the user code space.
		const approverKey =
			session.githubUserId !== null ? `id:${session.githubUserId}` : `login:${login.toLowerCase()}`;
		if (!(await limiterFor(c.env, deps, "codeEntry").limit(approverKey))) {
			const { limit, period } = RATE_LIMITS.codeEntry;
			c.header("Retry-After", String(period));
			return c.html(
				messagePage({
					title: "Slow down",
					message: `Too many codes entered: ${limit} per ${period / 60} minute. Wait a minute and try again.`,
					kind: "warn",
					login,
					again: true,
				}),
				429,
			);
		}

		const userCode = normalizeUserCode(form.get("user_code") ?? "");
		const code = userCode ? await findPendingByUserCode(c.env.DB, userCode, now) : null;
		if (!code) {
			return c.html(
				enterCodePage({ login, csrf: session.csrfToken, userCode: null, error: NO_NEW_CODE }),
				404,
			);
		}

		if (!(await isStillInstalled(c.env.DB, code))) {
			return c.html(
				messagePage({
					title: "Can't approve",
					message: `The agent-gh GitHub App no longer has access to ${code.repoFullName}, so this login can't be approved.`,
					kind: "err",
					login,
					again: true,
				}),
				409,
			);
		}

		const github = await appClientFromEnv(c.env, deps);
		let permission: RepoPermission;
		try {
			permission = await github.getCollaboratorPermission(
				code.installationId,
				code.repoId,
				code.repoFullName,
				login,
			);
		} catch (err) {
			if (!(err instanceof GitHubError)) throw err;
			console.error(`approval: permission check failed (${err.kind}): ${err.message}`);
			return c.html(
				messagePage({
					title: "Couldn't check your access",
					message: `GitHub didn't answer whether ${login} may approve logins on ${code.repoFullName}. Nothing was approved; try again in a minute.`,
					kind: "err",
					login,
					again: true,
				}),
				502,
			);
		}
		if (!mayApprove(permission, code.role)) {
			await auditForbiddenApproval(c.env.DB, code, login, permission, now);
			return c.html(
				messagePage({
					title: "You can't approve this",
					message: `A ${code.role} login on ${code.repoFullName} needs ${APPROVER_PERMISSION[code.role]} access on GitHub, and ${login} has ${permission}. Ask someone with ${APPROVER_PERMISSION[code.role]} access to approve it.`,
					kind: "err",
					login,
					again: true,
				}),
				403,
			);
		}

		if (decision === "review") {
			return c.html(reviewPage({ login, csrf: session.csrfToken, code, permission, now }));
		}

		const decided = await decideDeviceCode(
			c.env.DB,
			code,
			decision === "approve" ? "approved" : "denied",
			login,
			now,
		);
		if (!decided) {
			return c.html(
				enterCodePage({ login, csrf: session.csrfToken, userCode: null, error: NO_NEW_CODE }),
				409,
			);
		}
		return c.html(
			decision === "approve"
				? messagePage({
						title: "Approved",
						message: `The agent now has ${code.role} access to ${code.repoFullName}. You can close this page and go back to your agent.`,
						kind: "ok",
						login,
					})
				: messagePage({
						title: "Denied",
						message: `The login for ${code.repoFullName} was denied. The agent gets no access.`,
						kind: "ok",
						login,
						again: true,
					}),
		);
	});
}
