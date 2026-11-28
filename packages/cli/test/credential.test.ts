import { describe, expect, it } from "vitest";
import { formatCredential, parseCredential, repoFromCredential } from "../src/credential.ts";

describe("git credential protocol", () => {
	it("parses key=value lines up to the blank line", () => {
		const text =
			"protocol=https\nhost=github.com\npath=acme/docs.git\nwwwauth[]=Basic x\ncapability[]=authtype\n\nusername=ignored\n";
		expect(parseCredential(text)).toEqual({
			protocol: "https",
			host: "github.com",
			path: "acme/docs.git",
		});
	});

	it("keeps the first of a repeated key and values with = in them", () => {
		expect(parseCredential("host=a\nhost=b\npassword=x=y\n")).toEqual({
			host: "a",
			password: "x=y",
		});
	});

	it("prints fields and refuses anything that would break the protocol", () => {
		expect(
			formatCredential({ username: "x-access-token", password: "ghs_1", password_expiry_utc: "1" }),
		).toBe("username=x-access-token\npassword=ghs_1\npassword_expiry_utc=1\n");
		expect(() => formatCredential({ password: "a\nhost=evil" })).toThrow();
		expect(() => formatCredential({ "pass\nword": "a" })).toThrow();
		expect(() => formatCredential({ password: "a\0b" })).toThrow();
	});

	it("serves only https to github.com with a repo path", () => {
		const base = { protocol: "https", host: "github.com" };
		expect(repoFromCredential({ ...base, path: "acme/docs.git" })).toBe("acme/docs");
		expect(repoFromCredential({ ...base, path: "acme/docs" })).toBe("acme/docs");
		expect(repoFromCredential({ ...base, path: "acme/docs.git/info/lfs" })).toBe("acme/docs");
		expect(repoFromCredential({ ...base, host: "GitHub.com", path: "acme/docs" })).toBe(
			"acme/docs",
		);
		expect(repoFromCredential(base)).toBe(null);
		expect(repoFromCredential({ ...base, path: "acme" })).toBe(null);
		expect(repoFromCredential({ ...base, protocol: "http", path: "acme/docs" })).toBe(null);
		expect(repoFromCredential({ ...base, host: "github.com:8443", path: "acme/docs" })).toBe(null);
		expect(repoFromCredential({ ...base, host: "gitlab.com", path: "acme/docs" })).toBe(null);
		expect(repoFromCredential({ ...base, path: "-x/docs" })).toBe(null);
	});
});
