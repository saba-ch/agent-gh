import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { bindingLimiter, RATE_LIMITS } from "../src/rate-limit.ts";
import wranglerConfig from "../wrangler.jsonc?raw";
import { allRows, resetDb } from "./db.ts";
import { ACME, type Harness, jsonPost, makeHarness, register } from "./harness.ts";
import { testEnv } from "./test-env.ts";

let h: Harness;

beforeEach(async () => {
	await resetDb();
	h = await makeHarness();
	await register(ACME, h.nowS());
});

/** wrangler.jsonc as JSON: whole-line comments and trailing commas dropped. */
function readWranglerConfig(): {
	ratelimits: { name: string; namespace_id: string; simple: { limit: number; period: number } }[];
} {
	const json = wranglerConfig
		.split("\n")
		.filter((line) => !/^\s*\/\//.test(line))
		.join("\n")
		.replace(/,(\s*[}\]])/g, "$1");
	return JSON.parse(json);
}

describe("rate limit config", () => {
	it("wrangler.jsonc declares each limit as RATE_LIMITS has it", () => {
		const declared = readWranglerConfig().ratelimits;
		expect(
			declared
				.map((r) => ({ binding: r.name, ...r.simple }))
				.sort((a, b) => a.binding.localeCompare(b.binding)),
		).toEqual(
			Object.values(RATE_LIMITS)
				.map(({ binding, limit, period }) => ({ binding, limit, period }))
				.sort((a, b) => a.binding.localeCompare(b.binding)),
		);
		expect(new Set(declared.map((r) => r.namespace_id)).size).toBe(declared.length);
	});

	it("the Worker has every binding, and it counts", async () => {
		for (const name of ["token", "deviceCode", "codeEntry"] as const) {
			const limiter = bindingLimiter(env, name);
			expect(await limiter.limit(`probe-${name}-${crypto.randomUUID()}`)).toBe(true);
		}
		const limiter = bindingLimiter(env, "deviceCode");
		const key = `probe-${crypto.randomUUID()}`;
		const results: boolean[] = [];
		for (let i = 0; i < RATE_LIMITS.deviceCode.limit + 1; i++)
			results.push(await limiter.limit(key));
		expect(results.at(-1)).toBe(false);
	});

	it("a missing binding is a misconfigured broker", async () => {
		const app = createApp();
		const res = await app.request(
			"https://broker.test/device/code",
			jsonPost({ repo: "acme/docs", role: "read" }),
			testEnv({ DEVICE_CODE_RATE_LIMITER: undefined }),
		);
		expect(res.status).toBe(500);
		expect(await res.json()).toEqual({ error: "server_misconfigured" });
	});

	it("a binding that fails lets the call through", async () => {
		const limiter = bindingLimiter(
			testEnv({
				TOKEN_RATE_LIMITER: {
					limit: async () => {
						throw new Error("rate limiter down");
					},
				},
			}),
			"token",
		);
		expect(await limiter.limit("s1")).toBe(true);
	});

	it("passes the binding's verdict through", async () => {
		let allow = false;
		const seen: unknown[] = [];
		const limiter = bindingLimiter(
			testEnv({
				TOKEN_RATE_LIMITER: {
					limit: async (opts: unknown) => {
						seen.push(opts);
						return { success: allow };
					},
				},
			}),
			"token",
		);
		expect(await limiter.limit("s1")).toBe(false);
		allow = true;
		expect(await limiter.limit("s2")).toBe(true);
		expect(seen).toEqual([{ key: "s1" }, { key: "s2" }]);
	});
});

describe("POST /device/code: 10 new logins per 60 s per IP", () => {
	const from = (ip: string) =>
		h.request(
			"/device/code",
			jsonPost({ repo: "acme/docs", role: "read" }, { "cf-connecting-ip": ip }),
		);

	it("answers the 11th with 429, before looking at the request", async () => {
		for (let i = 0; i < 10; i++) expect((await from("203.0.113.9")).status).toBe(200);
		h.github.requests.length = 0;

		const res = await from("203.0.113.9");
		expect(res.status).toBe(429);
		expect(res.headers.get("retry-after")).toBe("60");
		expect(await res.json()).toMatchObject({ error: "rate_limited" });
		expect(h.github.requests).toEqual([]);
		expect(await allRows("SELECT 1 FROM device_codes")).toHaveLength(10);

		// Bad requests count too, so probing can't dodge the limit.
		const bad = await h.request(
			"/device/code",
			jsonPost({ repo: "not a repo" }, { "cf-connecting-ip": "203.0.113.9" }),
		);
		expect(bad.status).toBe(429);

		// Another address is counted on its own, and the window moves on.
		expect((await from("203.0.113.10")).status).toBe(200);
		h.advance(60);
		expect((await from("203.0.113.9")).status).toBe(200);
	});

	it("probes for repos count against the limit", async () => {
		for (let i = 0; i < 10; i++) {
			const res = await h.request(
				"/device/code",
				jsonPost({ repo: `acme/guess-${i}`, role: "read" }, { "cf-connecting-ip": "203.0.113.20" }),
			);
			expect(res.status).toBe(404);
		}
		const res = await h.request(
			"/device/code",
			jsonPost({ repo: "acme/guess-10", role: "read" }, { "cf-connecting-ip": "203.0.113.20" }),
		);
		expect(res.status).toBe(429);
	});

	it("keys on cf-connecting-ip, and on one shared key when it is missing", async () => {
		await from("198.51.100.4");
		await h.request("/device/code", jsonPost({ repo: "acme/docs", role: "read" }));
		expect(h.limits.deviceCode.calls).toEqual(["198.51.100.4", "unknown"]);
	});
});
