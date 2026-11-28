import * as shared from "@agent-gh/shared";
import { describe, expect, it } from "vitest";
import * as local from "../src/constants.ts";

// The CLI copies these so its build needs nothing from shared at run time.
describe("constants copied from @agent-gh/shared", () => {
	it("match shared", () => {
		expect(local.ROLE_NAMES).toEqual(shared.ROLE_NAMES);
		expect(local.DEVICE_CODE_GRANT_TYPE).toBe(shared.DEVICE_CODE_GRANT_TYPE);
		expect(local.MACHINE_NAME_MAX_LENGTH).toBe(shared.MACHINE_NAME_MAX_LENGTH);
	});

	it("validate the same way as shared", () => {
		const names = [
			"laptop",
			" laptop",
			"a\nb",
			"x".repeat(100),
			"x".repeat(101),
			"",
			"naïve box",
			"a​b",
		];
		for (const n of names) expect(local.isMachineName(n), n).toBe(shared.isMachineName(n));
		const tokens = [
			`agh_${"a".repeat(43)}`,
			`agh_${"a".repeat(42)}`,
			`ghs_${"a".repeat(43)}`,
			`agh_${"-_".repeat(21)}A`,
		];
		for (const t of tokens) expect(local.isSessionToken(t), t).toBe(shared.isSessionToken(t));
		for (const r of ["read", "contributor", "maintainer", "admin", "", 3]) {
			expect(local.isRoleName(r)).toBe(shared.isRoleName(r));
		}
	});
});
