import { describe, expect, it } from "vitest";
import { isRoleName, ROLE_NAMES } from "../src/index.ts";

describe("roles", () => {
	it("lists the three roles in order of power", () => {
		expect(ROLE_NAMES).toEqual(["read", "contributor", "maintainer"]);
	});

	it("accepts only known role names", () => {
		for (const role of ROLE_NAMES) expect(isRoleName(role)).toBe(true);
		for (const bad of ["admin", "READ", "", null, undefined, 1]) {
			expect(isRoleName(bad)).toBe(false);
		}
	});
});
