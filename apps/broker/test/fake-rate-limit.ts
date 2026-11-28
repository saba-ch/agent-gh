import type { LimitName, LimitSpec, RateLimiter } from "../src/rate-limit.ts";
import { RATE_LIMITS } from "../src/rate-limit.ts";

/**
 * A fixed-window rate limiter on a fake clock, standing in for a Workers
 * Rate Limiting binding in tests. Like the binding, a call is allowed while
 * the key's count in the current window is under the limit.
 */
export class FakeRateLimiter implements RateLimiter {
	readonly calls: string[] = [];
	readonly #counts = new Map<string, { window: number; count: number }>();

	constructor(
		readonly spec: Pick<LimitSpec, "limit" | "period">,
		readonly nowMs: () => number,
	) {}

	async limit(key: string): Promise<boolean> {
		this.calls.push(key);
		const window = Math.floor(this.nowMs() / 1000 / this.spec.period);
		const entry = this.#counts.get(key);
		if (!entry || entry.window !== window) {
			this.#counts.set(key, { window, count: 1 });
			return true;
		}
		entry.count += 1;
		return entry.count <= this.spec.limit;
	}
}

/** One fake per limit, with the production limits. */
export function fakeRateLimits(nowMs: () => number): Record<LimitName, FakeRateLimiter> {
	return {
		token: new FakeRateLimiter(RATE_LIMITS.token, nowMs),
		deviceCode: new FakeRateLimiter(RATE_LIMITS.deviceCode, nowMs),
		codeEntry: new FakeRateLimiter(RATE_LIMITS.codeEntry, nowMs),
	};
}
