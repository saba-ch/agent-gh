import { type BrokerDeps, ConfigError } from "./config.ts";

/**
 * Rate limits, behind a small interface so tests can count with a fake
 * clock. In production each limit is a Workers Rate Limiting binding
 * declared in wrangler.jsonc; its counts are per Cloudflare location and
 * approximate, which is enough to stop a runaway or abusive client.
 *
 * | Limit      | Where                      | Key             | Allowed     |
 * | ---------- | -------------------------- | --------------- | ----------- |
 * | token      | POST /token                | session id      | 30 per 60 s |
 * | deviceCode | POST /device/code          | client IP       | 10 per 60 s |
 * | codeEntry  | POST /device (code entry)  | approver's user | 10 per 60 s |
 */

export interface RateLimiter {
	/** Counts one call for `key`; true while the key is under its limit. */
	limit(key: string): Promise<boolean>;
}

export type LimitName = "token" | "deviceCode" | "codeEntry";

export interface LimitSpec {
	/** Calls allowed per period. */
	limit: number;
	/** Seconds; the Rate Limiting API takes 10 or 60. */
	period: 10 | 60;
	/** The binding in wrangler.jsonc. */
	binding: "TOKEN_RATE_LIMITER" | "DEVICE_CODE_RATE_LIMITER" | "CODE_ENTRY_RATE_LIMITER";
}

/** Must match the `ratelimits` in wrangler.jsonc; a test keeps them in sync. */
export const RATE_LIMITS: Readonly<Record<LimitName, LimitSpec>> = Object.freeze({
	token: { limit: 30, period: 60, binding: "TOKEN_RATE_LIMITER" },
	deviceCode: { limit: 10, period: 60, binding: "DEVICE_CODE_RATE_LIMITER" },
	codeEntry: { limit: 10, period: 60, binding: "CODE_ENTRY_RATE_LIMITER" },
});

/**
 * A RateLimiter over a Workers Rate Limiting binding. A binding missing
 * from the env is a misconfigured broker (ConfigError, so routes answer
 * 500). A binding that fails at call time lets the call through, so a
 * Cloudflare hiccup doesn't lock every agent out; the failure is logged.
 */
export function bindingLimiter(env: Env, name: LimitName): RateLimiter {
	const spec = RATE_LIMITS[name];
	const binding = (env as unknown as Record<string, unknown>)[spec.binding] as
		| RateLimit
		| undefined;
	if (!binding || typeof binding.limit !== "function") {
		throw new ConfigError(`the ${spec.binding} rate limit binding is not set`);
	}
	return {
		async limit(key) {
			try {
				const { success } = await binding.limit({ key });
				return success;
			} catch (err) {
				console.error(
					`rate limit ${spec.binding} failed; letting the call through`,
					err instanceof Error ? err.message : err,
				);
				return true;
			}
		},
	};
}

/** The limiter for `name`: the one in deps (tests), else the Worker's binding. */
export function limiterFor(env: Env, deps: BrokerDeps, name: LimitName): RateLimiter {
	return deps.rateLimits?.[name] ?? bindingLimiter(env, name);
}
