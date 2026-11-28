import { describe, expect, it } from "vitest";
import {
	constantTimeEqual,
	randomBase64Url,
	randomHex,
	randomIndex,
	sha256Base64Url,
	sha256Hex,
} from "../src/crypto.ts";

describe("crypto helpers", () => {
	it("makes random base64url strings of the right size", () => {
		const a = randomBase64Url(32);
		expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(randomBase64Url(32)).not.toBe(a);
	});

	it("makes random hex strings of the right size", () => {
		expect(randomHex(16)).toMatch(/^[0-9a-f]{32}$/);
	});

	it("hashes with SHA-256", async () => {
		// Known answers for "abc" (FIPS 180-2) and the RFC 7636 PKCE example.
		expect(await sha256Hex("abc")).toBe(
			"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
		);
		expect(await sha256Base64Url("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
			"E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
		);
	});

	it("compares strings", () => {
		expect(constantTimeEqual("same", "same")).toBe(true);
		expect(constantTimeEqual("same", "sama")).toBe(false);
		expect(constantTimeEqual("same", "same!")).toBe(false);
		expect(constantTimeEqual("", "")).toBe(true);
	});

	it("draws indexes evenly enough and within range", () => {
		const counts = new Array(20).fill(0);
		for (let i = 0; i < 20_000; i++) counts[randomIndex(20)] += 1;
		for (const count of counts) {
			// Each bucket expects 1000; this bound fails about once in 10^9 runs.
			expect(count).toBeGreaterThan(800);
			expect(count).toBeLessThan(1200);
		}
		expect(() => randomIndex(0)).toThrow(RangeError);
		expect(() => randomIndex(257)).toThrow(RangeError);
	});
});
