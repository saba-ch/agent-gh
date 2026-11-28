import { describe, expect, it } from "vitest";
import {
	DEVICE_CODE_GRANT_TYPE,
	DEVICE_CODE_LIFETIME_S,
	DEVICE_POLL_INTERVAL_S,
	formatUserCode,
	isMachineName,
	normalizeUserCode,
	SESSION_TOKEN_PREFIX,
	USER_CODE_ALPHABET,
	USER_CODE_LENGTH,
} from "../src/index.ts";

describe("device login constants", () => {
	it("match RFC 8628 and the spec", () => {
		expect(DEVICE_CODE_GRANT_TYPE).toBe("urn:ietf:params:oauth:grant-type:device_code");
		expect(USER_CODE_ALPHABET).toBe("BCDFGHJKLMNPQRSTVWXZ");
		expect(new Set(USER_CODE_ALPHABET).size).toBe(20);
		expect(USER_CODE_LENGTH).toBe(8);
		expect(DEVICE_CODE_LIFETIME_S).toBe(600);
		expect(DEVICE_POLL_INTERVAL_S).toBe(5);
		expect(SESSION_TOKEN_PREFIX).toBe("agh_");
	});
});

describe("user codes", () => {
	it("formats 8 letters as XXXX-XXXX", () => {
		expect(formatUserCode("WDJBMJHT")).toBe("WDJB-MJHT");
	});

	it.each([
		["WDJB-MJHT", "WDJB-MJHT"],
		["wdjb-mjht", "WDJB-MJHT"],
		["WDJBMJHT", "WDJB-MJHT"],
		[" wdjb mjht ", "WDJB-MJHT"],
		["WD-JB-MJ-HT", "WDJB-MJHT"],
		// A no-break space, as copying from some pages gives.
		["WDJB\u00a0MJHT", "WDJB-MJHT"],
	])("reads %j as %s", (input, code) => {
		expect(normalizeUserCode(input)).toBe(code);
	});

	it.each([
		"",
		"WDJB-MJH",
		"WDJB-MJHTX",
		// Vowels and look-alike letters are not in the alphabet.
		"WDJB-MJHA",
		"WDJB-MJH1",
		"WDJB-MJHY",
		"WDJB_MJHT",
		`${"-".repeat(40)}WDJBMJHT`,
	])("refuses %j", (input) => {
		expect(normalizeUserCode(input)).toBeNull();
	});
});

describe("machine names", () => {
	it.each(["laptop", "ci-runner-7", "Saba's MacBook Pro", "ünïcode box", "x".repeat(100)])(
		"accepts %j",
		(name) => {
			expect(isMachineName(name)).toBe(true);
		},
	);

	it.each([
		"",
		" laptop",
		"laptop ",
		"two\nlines",
		"tab\there",
		"bell\u0007",
		"rtl‮override",
		"x".repeat(101),
	])("refuses %j", (name) => {
		expect(isMachineName(name)).toBe(false);
	});
});
