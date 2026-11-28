import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";

describe("GET /healthz", () => {
	it("answers ok when D1 responds", async () => {
		const res = await exports.default.fetch("http://broker.test/healthz");
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("application/json");
		expect(await res.json()).toEqual({ ok: true, db: true });
	});

	it("answers 503 when D1 fails", async () => {
		const brokenDb = {
			prepare() {
				throw new Error("D1 unavailable");
			},
		} as unknown as D1Database;
		const res = await createApp().request("/healthz", {}, { DB: brokenDb } as Env);
		expect(res.status).toBe(503);
		expect(await res.json()).toEqual({ ok: false, db: false });
	});
});

describe("unknown routes", () => {
	it("answer a JSON 404", async () => {
		const res = await exports.default.fetch("http://broker.test/nope");
		expect(res.status).toBe(404);
		expect(await res.json()).toEqual({ error: "not_found" });
	});
});
