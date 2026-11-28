import type {
	DeviceCodeResponse,
	DeviceTokenError,
	DeviceTokenResponse,
	RoleName,
	TokenError,
	TokenResponse,
} from "@agent-gh/shared";
import { DEVICE_CODE_GRANT_TYPE, isRoleName, isSessionToken } from "./constants.ts";
import type { Context } from "./context.ts";
import { CliError, LoginAgainError, printable, TryLaterError } from "./errors.ts";
import { VERSION } from "./version.ts";

/** The broker's HTTP API, as the CLI uses it. */

const TIMEOUT_MS = 30_000;
/** Longest Retry-After the CLI waits out on its own before giving up. */
const MAX_RETRY_AFTER_S = 60;

async function call(ctx: Context, url: string, init: RequestInit): Promise<Response> {
	try {
		return await ctx.fetch(url, {
			...init,
			redirect: "error",
			signal: AbortSignal.timeout(TIMEOUT_MS),
			headers: {
				"user-agent": `agent-gh/${VERSION}`,
				accept: "application/json",
				...(init.headers as Record<string, string> | undefined),
			},
		});
	} catch (err) {
		const reason =
			err instanceof Error
				? err.cause instanceof Error
					? err.cause.message
					: err.message
				: String(err);
		throw new TryLaterError(`Can't reach ${new URL(url).origin}: ${printable(reason, 200)}`);
	}
}

async function jsonOf(res: Response): Promise<Record<string, unknown> | null> {
	try {
		const body: unknown = await res.json();
		return body && typeof body === "object" && !Array.isArray(body)
			? (body as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

function describe(body: Record<string, unknown> | null, fallback: string): string {
	const text = body?.error_description ?? body?.message ?? body?.error;
	return typeof text === "string" && text !== "" ? printable(text) : fallback;
}

function retryAfterS(res: Response): number {
	const value = Number(res.headers.get("retry-after"));
	return Number.isFinite(value) && value > 0 ? Math.ceil(value) : MAX_RETRY_AFTER_S;
}

function str(value: unknown): value is string {
	return typeof value === "string" && value !== "";
}

function seconds(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/** POST /device/code: starts a device login. */
export async function requestDeviceCode(
	ctx: Context,
	broker: string,
	request: { repo: string; role: RoleName; machine?: string },
): Promise<DeviceCodeResponse> {
	const res = await call(ctx, `${broker}/device/code`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(request),
	});
	const body = await jsonOf(res);
	if (res.status === 429) {
		throw new TryLaterError(
			`${describe(body, "Too many logins.")} Try again in ${retryAfterS(res)} s.`,
		);
	}
	if (!res.ok) {
		const message = describe(body, `The broker answered ${res.status}.`);
		throw res.status >= 500 ? new TryLaterError(message) : new CliError(message);
	}
	if (
		!body ||
		!str(body.device_code) ||
		!str(body.user_code) ||
		!str(body.verification_uri) ||
		!seconds(body.expires_in) ||
		!seconds(body.interval)
	) {
		throw new TryLaterError("The broker sent a device code reply the CLI doesn't understand.");
	}
	return body as unknown as DeviceCodeResponse;
}

export type DevicePoll =
	| { kind: "approved"; session: DeviceTokenResponse }
	| { kind: "pending" }
	| { kind: "slow_down"; interval?: number }
	| { kind: "denied" }
	| { kind: "expired" };

/** POST /device/token: one poll of a device login. */
export async function pollDeviceToken(
	ctx: Context,
	broker: string,
	deviceCode: string,
): Promise<DevicePoll> {
	const res = await call(ctx, `${broker}/device/token`, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({ grant_type: DEVICE_CODE_GRANT_TYPE, device_code: deviceCode }),
	});
	const body = await jsonOf(res);
	if (res.ok) {
		if (
			!body ||
			!str(body.access_token) ||
			!isSessionToken(body.access_token) ||
			!str(body.session_id) ||
			!str(body.repo) ||
			!isRoleName(body.role) ||
			!seconds(body.expires_in)
		) {
			throw new TryLaterError("The broker sent a session the CLI doesn't understand.");
		}
		return { kind: "approved", session: body as unknown as DeviceTokenResponse };
	}
	if (res.status === 400 && body) {
		const error = body.error as DeviceTokenError["error"] | undefined;
		if (error === "authorization_pending") return { kind: "pending" };
		if (error === "slow_down") {
			return seconds(body.interval)
				? { kind: "slow_down", interval: body.interval }
				: { kind: "slow_down" };
		}
		if (error === "access_denied") return { kind: "denied" };
		if (error === "expired_token") return { kind: "expired" };
		throw new CliError(describe(body, `The login failed (${String(error)}).`));
	}
	if (res.status === 429) return { kind: "slow_down" };
	throw new TryLaterError(describe(body, `The broker answered ${res.status}.`));
}

const LOGIN_AGAIN = new Set<TokenError["error"]>([
	"invalid_token",
	"session_expired",
	"session_revoked",
	"repo_not_installed",
	"role_not_allowed",
]);

/**
 * POST /token: a fresh GitHub token for the session. Waits out one 429 (as
 * long as Retry-After says, up to a minute) and tries once more.
 */
export async function mintToken(
	ctx: Context,
	broker: string,
	sessionToken: string,
): Promise<TokenResponse> {
	for (let attempt = 0; ; attempt++) {
		const res = await call(ctx, `${broker}/token`, {
			method: "POST",
			headers: { authorization: `Bearer ${sessionToken}` },
		});
		const body = await jsonOf(res);
		if (res.ok) {
			if (
				!body ||
				!str(body.token) ||
				!/^[A-Za-z0-9_]+$/.test(body.token) ||
				!str(body.expires_at) ||
				Number.isNaN(Date.parse(body.expires_at)) ||
				!str(body.repo) ||
				!isRoleName(body.role)
			) {
				throw new TryLaterError("The broker sent a token reply the CLI doesn't understand.");
			}
			return body as unknown as TokenResponse;
		}
		if (res.status === 429) {
			const wait = retryAfterS(res);
			if (attempt === 0 && wait <= MAX_RETRY_AFTER_S) {
				await ctx.sleep(wait * 1000);
				continue;
			}
			throw new TryLaterError(
				`${describe(body, "Too many token requests.")} Try again in ${wait} s.`,
			);
		}
		const error = body?.error as TokenError["error"] | undefined;
		const message = describe(body, `The broker answered ${res.status}.`);
		if (error && LOGIN_AGAIN.has(error)) throw new LoginAgainError(message);
		throw new TryLaterError(message);
	}
}

/** DELETE /session: ends the session. Also succeeds when it had already ended. */
export async function endSession(
	ctx: Context,
	broker: string,
	sessionToken: string,
): Promise<void> {
	const res = await call(ctx, `${broker}/session`, {
		method: "DELETE",
		headers: { authorization: `Bearer ${sessionToken}` },
	});
	// 401: the broker doesn't know the session any more, so it is already over.
	if (res.status === 204 || res.ok || res.status === 401) return;
	throw new TryLaterError(describe(await jsonOf(res), `The broker answered ${res.status}.`));
}

/**
 * DELETE /installation/token at GitHub: revokes one installation token. A
 * 401 means it is already expired or revoked.
 */
export async function revokeGitHubToken(
	ctx: Context,
	githubApi: string,
	token: string,
): Promise<void> {
	const res = await call(ctx, `${githubApi}/installation/token`, {
		method: "DELETE",
		headers: {
			authorization: `Bearer ${token}`,
			accept: "application/vnd.github+json",
			"x-github-api-version": "2022-11-28",
		},
	});
	if (res.status === 204 || res.status === 401) return;
	throw new TryLaterError(`GitHub answered ${res.status} when revoking a token.`);
}
