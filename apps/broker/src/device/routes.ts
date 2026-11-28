import {
	DEVICE_CODE_GRANT_TYPE,
	type DeviceCodeResponse,
	type DeviceTokenError,
	type DeviceTokenErrorCode,
	type DeviceTokenResponse,
	isMachineName,
	isRoleName,
	MACHINE_NAME_MAX_LENGTH,
} from "@agent-gh/shared";
import type { Context } from "hono";
import type { AppEnv } from "../app.ts";
import { appClientFromEnv, type BrokerDeps, clockFrom } from "../config.ts";
import { isRepoFullName } from "../github/client.ts";
import { BUILT_IN_POLICY } from "../policy.ts";
import { limiterFor, RATE_LIMITS } from "../rate-limit.ts";
import { resolveRepo } from "../resolve-repo.ts";
import { createDeviceCode, pollDeviceCode } from "./store.ts";

/**
 * POST /device/code and POST /device/token: the agent's side of an RFC 8628
 * device login. Both take a form body (as RFC 8628 has it) or JSON.
 */

const MAX_BODY_BYTES = 8 * 1024;

type Fields = Record<string, unknown>;

/** Reads a small form or JSON body, or null when it isn't one. */
async function readBody(c: Context<AppEnv>): Promise<Fields | null> {
	const declared = Number(c.req.header("content-length") ?? "0");
	if (declared > MAX_BODY_BYTES) return null;
	const text = await c.req.text();
	if (text.length > MAX_BODY_BYTES) return null;
	const type = (c.req.header("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
	if (type === "application/json") {
		try {
			const parsed: unknown = JSON.parse(text);
			return parsed && typeof parsed === "object" && !Array.isArray(parsed)
				? (parsed as Fields)
				: null;
		} catch {
			return null;
		}
	}
	if (type === "application/x-www-form-urlencoded") {
		const params = new URLSearchParams(text);
		const fields: Fields = {};
		for (const [key, value] of params) {
			// A repeated parameter is a malformed request (RFC 6749 section 3.1).
			if (key in fields) return null;
			fields[key] = value;
		}
		return fields;
	}
	return null;
}

function requestError(
	c: Context<AppEnv>,
	error: string,
	description: string,
	status: 400 | 403 | 404 | 429 = 400,
	headers: Record<string, string> = {},
) {
	return c.json({ error, error_description: description }, status, {
		"Cache-Control": "no-store",
		...headers,
	});
}

export function deviceCodeHandler(deps: BrokerDeps) {
	const clock = clockFrom(deps);
	const policy = deps.policy ?? BUILT_IN_POLICY;
	return async (c: Context<AppEnv>) => {
		// Every new login is counted against the caller's IP, before any
		// GitHub call, so the endpoint can't be used to mint codes in bulk or
		// to probe many repos quickly.
		const ip = c.req.header("cf-connecting-ip") ?? null;
		if (!(await limiterFor(c.env, deps, "deviceCode").limit(ip ?? "unknown"))) {
			const { limit, period } = RATE_LIMITS.deviceCode;
			return requestError(
				c,
				"rate_limited",
				`Too many new logins from this address: ${limit} per ${period} s.`,
				429,
				{ "Retry-After": String(period) },
			);
		}

		const body = await readBody(c);
		if (!body) {
			return requestError(c, "invalid_request", "Send a JSON or form body with repo and role.");
		}
		const { repo, role, machine } = body;
		if (typeof repo !== "string" || !isRepoFullName(repo)) {
			return requestError(c, "invalid_request", "repo must be owner/name.");
		}
		if (!isRoleName(role)) {
			return requestError(c, "invalid_request", "role must be read, contributor or maintainer.");
		}
		if (machine !== undefined && (typeof machine !== "string" || !isMachineName(machine))) {
			return requestError(
				c,
				"invalid_request",
				`machine must be one line of up to ${MACHINE_NAME_MAX_LENGTH} printable characters.`,
			);
		}

		if (!policy.allowsRole(repo, role)) {
			return requestError(c, "role_not_allowed", `The ${role} role isn't allowed on ${repo}.`, 403);
		}

		const now = clock.s();
		const github = await appClientFromEnv(c.env, deps);
		const resolved = await resolveRepo(c.env.DB, github, repo, now);
		if (resolved.kind === "not_installed") {
			return requestError(
				c,
				"repo_not_installed",
				`The agent-gh GitHub App isn't installed on ${repo}, or wasn't given access to it.`,
				404,
			);
		}
		if (resolved.kind === "suspended") {
			return requestError(
				c,
				"installation_suspended",
				`The agent-gh GitHub App is suspended on ${repo.split("/")[0]}.`,
				403,
			);
		}

		const issued = await createDeviceCode(
			c.env.DB,
			{
				installationId: resolved.installationId,
				repoId: resolved.repoId,
				repoFullName: resolved.fullName,
				role,
				machine: machine ?? null,
				ip,
				country: countryOf(c.req.raw),
			},
			now,
		);
		const verification = `${new URL(c.req.url).origin}/device`;
		const reply: DeviceCodeResponse = {
			device_code: issued.deviceCode,
			user_code: issued.userCode,
			verification_uri: verification,
			verification_uri_complete: `${verification}?user_code=${issued.userCode}`,
			expires_in: issued.expiresAt - now,
			interval: issued.interval,
		};
		return c.json(reply, 200, { "Cache-Control": "no-store" });
	};
}

function tokenError(
	c: Context<AppEnv>,
	error: DeviceTokenErrorCode,
	description: string,
	interval?: number,
) {
	const body: DeviceTokenError = { error, error_description: description };
	if (interval !== undefined) body.interval = interval;
	return c.json(body, 400, { "Cache-Control": "no-store" });
}

export function deviceTokenHandler(deps: BrokerDeps) {
	const clock = clockFrom(deps);
	return async (c: Context<AppEnv>) => {
		const body = await readBody(c);
		if (!body) return tokenError(c, "invalid_request", "Send a form or JSON body.");
		if (body.grant_type !== DEVICE_CODE_GRANT_TYPE) {
			return tokenError(
				c,
				"unsupported_grant_type",
				`grant_type must be ${DEVICE_CODE_GRANT_TYPE}.`,
			);
		}
		const deviceCode = body.device_code;
		if (typeof deviceCode !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(deviceCode)) {
			return tokenError(c, "invalid_grant", "Unknown device_code.");
		}

		const outcome = await pollDeviceCode(c.env.DB, deviceCode, clock.s());
		switch (outcome.kind) {
			case "pending":
				return tokenError(c, "authorization_pending", "Waiting for a human to approve.");
			case "slow_down":
				return tokenError(
					c,
					"slow_down",
					`Polling too fast; wait ${outcome.interval} s between polls.`,
					outcome.interval,
				);
			case "denied":
				return tokenError(
					c,
					"access_denied",
					outcome.reason === "approver"
						? "The login was denied."
						: "The agent-gh GitHub App lost access to the repo; start a new login.",
				);
			case "expired":
				return tokenError(c, "expired_token", "The code expired; start a new login.");
			case "invalid":
				return tokenError(c, "invalid_grant", "Unknown or already used device_code.");
			case "session": {
				const reply: DeviceTokenResponse = {
					access_token: outcome.token,
					token_type: "Bearer",
					expires_in: outcome.expiresAt - clock.s(),
					session_id: outcome.sessionId,
					repo: outcome.code.repoFullName,
					role: outcome.code.role,
					approver: outcome.code.approverLogin ?? "",
				};
				return c.json(reply, 200, { "Cache-Control": "no-store", Pragma: "no-cache" });
			}
		}
	};
}

/** The two-letter country Cloudflare put on the request, if any. */
function countryOf(req: Request): string | null {
	const cf = (req as { cf?: { country?: unknown } }).cf;
	const country = cf?.country;
	return typeof country === "string" && /^[A-Z0-9]{2}$/.test(country) ? country : null;
}
