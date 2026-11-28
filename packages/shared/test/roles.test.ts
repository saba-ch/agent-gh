import { describe, expect, it } from "vitest";
import {
	isRoleName,
	PERMISSION_NAMES,
	type Permissions,
	permissionsCover,
	permissionsFor,
	ROLE_NAMES,
	ROLES,
} from "../src/index.ts";

describe("roles", () => {
	it("lists the three roles in order of power", () => {
		expect(ROLE_NAMES).toEqual(["read", "contributor", "maintainer"]);
	});

	it("accepts only known role names", () => {
		for (const role of ROLE_NAMES) expect(isRoleName(role)).toBe(true);
		for (const bad of ["admin", "READ", "", null, undefined, 1, "toString", "__proto__"]) {
			expect(isRoleName(bad)).toBe(false);
		}
	});
});

describe("ROLES permission table", () => {
	it("matches the spec's roles table exactly", () => {
		expect(ROLES).toEqual({
			read: {
				metadata: "read",
				contents: "read",
				pull_requests: "read",
				issues: "read",
				actions: "read",
				checks: "read",
			},
			contributor: {
				metadata: "read",
				contents: "write",
				pull_requests: "write",
				issues: "write",
				actions: "read",
				checks: "read",
			},
			maintainer: {
				metadata: "read",
				contents: "write",
				pull_requests: "write",
				issues: "write",
				actions: "write",
				checks: "read",
				workflows: "write",
			},
		});
	});

	it("has an entry for every role and nothing else", () => {
		expect(Object.keys(ROLES).sort()).toEqual([...ROLE_NAMES].sort());
	});

	it("never grants workflows below maintainer", () => {
		expect(ROLES.read).not.toHaveProperty("workflows");
		expect(ROLES.contributor).not.toHaveProperty("workflows");
		expect(ROLES.maintainer.workflows).toBe("write");
	});

	it("uses only known permission names", () => {
		for (const role of ROLE_NAMES) {
			for (const name of Object.keys(ROLES[role])) {
				expect(PERMISSION_NAMES).toContain(name);
			}
		}
	});

	it("grows with each role: every role covers the one below it", () => {
		expect(permissionsCover(ROLES.contributor, ROLES.read)).toBe(true);
		expect(permissionsCover(ROLES.maintainer, ROLES.contributor)).toBe(true);
		expect(permissionsCover(ROLES.read, ROLES.contributor)).toBe(false);
		expect(permissionsCover(ROLES.contributor, ROLES.maintainer)).toBe(false);
	});

	it("is frozen so nothing can widen a role at runtime", () => {
		expect(Object.isFrozen(ROLES)).toBe(true);
		for (const role of ROLE_NAMES) expect(Object.isFrozen(ROLES[role])).toBe(true);
		expect(() => {
			(ROLES.contributor as Record<string, string>).workflows = "write";
		}).toThrow(TypeError);
	});

	it("permissionsFor returns the role's row", () => {
		for (const role of ROLE_NAMES) expect(permissionsFor(role)).toBe(ROLES[role]);
	});
});

describe("permissionsCover", () => {
	const contentsWrite: Permissions = { contents: "write" };

	it("treats write as covering read, not the other way round", () => {
		expect(permissionsCover(contentsWrite, { contents: "read" })).toBe(true);
		expect(permissionsCover({ contents: "read" }, contentsWrite)).toBe(false);
	});

	it("fails when a wanted permission is missing", () => {
		expect(permissionsCover(contentsWrite, { issues: "read" })).toBe(false);
	});

	it("never treats an unknown permission or level as covered", () => {
		expect(permissionsCover(ROLES.maintainer, { administration: "write" })).toBe(false);
		expect(permissionsCover({ contents: "admin" }, contentsWrite)).toBe(false);
		expect(permissionsCover(contentsWrite, { contents: "admin" })).toBe(false);
		expect(permissionsCover({ administration: "write" }, { administration: "write" })).toBe(true);
		expect(permissionsCover({}, { toString: "read" })).toBe(false);
	});

	it("ignores extra granted permissions and covers an empty set", () => {
		expect(permissionsCover({ contents: "write", issues: "write" }, contentsWrite)).toBe(true);
		expect(permissionsCover({}, {})).toBe(true);
	});
});
