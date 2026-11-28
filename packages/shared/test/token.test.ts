import { describe, expect, it } from "vitest";
import { isSessionToken, SESSION_TOKEN_PREFIX } from "../src/index.ts";

describe("isSessionToken", () => {
	const good = `${SESSION_TOKEN_PREFIX}${"A".repeat(43)}`;

	it("takes agh_ and 43 base64url characters", () => {
		expect(isSessionToken(good)).toBe(true);
		expect(isSessionToken(`agh_${"a1_-".repeat(10)}xyz`)).toBe(true);
	});

	it("refuses anything else", () => {
		for (const bad of [
			"",
			"agh_",
			good.slice(0, -1),
			`${good}A`,
			`ghs_${"A".repeat(43)}`,
			`AGH_${"A".repeat(43)}`,
			`agh_${"A".repeat(42)}=`,
			`agh_${"A".repeat(42)}/`,
			` ${good}`,
			`${good}\n`,
		]) {
			expect(isSessionToken(bad), JSON.stringify(bad)).toBe(false);
		}
	});
});
