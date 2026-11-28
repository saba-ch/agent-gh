import { spawnSync } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	credentialUrls,
	gitConfigured,
	helperValue,
	mergeGitRecords,
	removeGitConfig,
	shellQuote,
	writeGitConfig,
} from "../src/git-config.ts";
import { realGit, tempHome } from "./helpers.ts";

let cleanup: () => void = () => {};
afterEach(() => cleanup());

function setup() {
	const t = tempHome();
	cleanup = t.cleanup;
	const git = realGit(t.env, t.home);
	const list = () => git(["config", "--global", "--list"]).stdout;
	// A stand-in for `agent-gh git-credential`: answers with a fixed password.
	const stub = join(t.home, "stub helper.sh");
	writeFileSync(
		stub,
		"#!/bin/sh\ncat >/dev/null\necho username=x-access-token\necho password=from-agent-gh\n",
	);
	chmodSync(stub, 0o755);
	const fill = (path: string) =>
		spawnSync("git", ["credential", "fill"], {
			input: `protocol=https\nhost=github.com\npath=${path}\n\n`,
			encoding: "utf8",
			env: t.env,
			cwd: t.home,
		});
	return { ...t, git, list, helper: helperValue([stub]), fill };
}

describe("git config", () => {
	it("quotes words for the shell", () => {
		expect(shellQuote("/usr/bin/node")).toBe("/usr/bin/node");
		expect(shellQuote("/a b/it's")).toBe(`'/a b/it'\\''s'`);
		expect(helperValue(["/n", "/x y/bin.js"])).toBe("!/n '/x y/bin.js' git-credential");
	});

	it("sends both spellings of the repo URL to agent-gh, and only that repo", () => {
		const s = setup();
		// The user's own helper for everything else.
		s.git([
			"config",
			"--global",
			"credential.helper",
			"!f() { cat >/dev/null; echo username=u; echo password=users-own; }; f",
		]);
		writeGitConfig(s.git, "acme/docs", s.helper);
		for (const path of ["acme/docs.git", "acme/docs", "acme/docs.git/info/lfs"]) {
			expect(s.fill(path).stdout, path).toContain("password=from-agent-gh");
		}
		for (const path of ["acme/other.git", "acme/docs2.git"]) {
			expect(s.fill(path).stdout, path).toContain("password=users-own");
		}
		expect(gitConfigured(s.git, "acme/docs", s.helper)).toBe(true);
		expect(gitConfigured(s.git, "acme/other", s.helper)).toBe(false);
	});

	it("resets inherited helpers, so a user's credential store never sees the token", () => {
		const s = setup();
		s.git([
			"config",
			"--global",
			"credential.https://github.com.helper",
			"!f() { cat >/dev/null; echo username=u; echo password=users-github; }; f",
		]);
		writeGitConfig(s.git, "acme/docs", s.helper);
		const values = s.git([
			"config",
			"--global",
			"--get-urlmatch",
			"credential.helper",
			"https://github.com/acme/docs.git",
		]);
		expect(values.stdout.trim()).toBe(s.helper);
	});

	it("is idempotent", () => {
		const s = setup();
		const first = writeGitConfig(s.git, "acme/docs", s.helper);
		const after = s.list();
		const second = writeGitConfig(s.git, "acme/docs", s.helper);
		expect(s.list()).toBe(after);
		expect(second.every((r) => !r.useHttpPath && r.helpers.length === 0)).toBe(true);
		expect(first.every((r) => r.useHttpPath && r.helpers.length === 1)).toBe(true);
		expect(mergeGitRecords(first, second)).toEqual(first);
	});

	it("removes exactly what it wrote, leaving --list as before", () => {
		const s = setup();
		s.git(["config", "--global", "user.name", "Someone"]);
		s.git(["config", "--global", "credential.helper", "store"]);
		const before = s.list();
		const records = writeGitConfig(s.git, "acme/docs", s.helper);
		expect(s.list()).not.toBe(before);
		removeGitConfig(s.git, records);
		expect(s.list()).toBe(before);
		expect(
			s.git(["config", "--global", "--get-regexp", "^credential\\.https://github\\.com/acme"])
				.stdout,
		).toBe("");
	});

	it("keeps the user's own settings on the same URLs", () => {
		const s = setup();
		const [url] = credentialUrls("acme/docs");
		s.git(["config", "--global", `credential.${url}.useHttpPath`, "true"]);
		s.git(["config", "--global", `credential.${url}.helper`, "users-helper"]);
		s.git(["config", "--global", `credential.${url}.username`, "me"]);
		const before = s.list();
		const records = writeGitConfig(s.git, "acme/docs", s.helper);
		expect(records[0]).toEqual({ url, useHttpPath: false, helpers: [s.helper] });
		removeGitConfig(s.git, records);
		expect(s.list()).toBe(before);
	});

	it("keeps the user's own helper reset on the same URL, in order", () => {
		const s = setup();
		const [url] = credentialUrls("acme/docs");
		const key = `credential.${url}.helper`;
		s.git(["config", "--global", key, ""]);
		s.git(["config", "--global", "--add", key, "users-helper"]);
		const records = writeGitConfig(s.git, "acme/docs", s.helper);
		removeGitConfig(s.git, records);
		// Two empty values can't be told apart, so the key is rewritten; its
		// values keep their order.
		expect(s.git(["config", "--global", "--get-all", key]).stdout).toBe("\nusers-helper\n");
	});

	it("refuses to override a useHttpPath the user set to false", () => {
		const s = setup();
		const [url] = credentialUrls("acme/docs");
		s.git(["config", "--global", `credential.${url}.useHttpPath`, "false"]);
		expect(() => writeGitConfig(s.git, "acme/docs", s.helper)).toThrow(/needs it true/);
	});

	it("removes every helper a record names, as written by two logins", () => {
		const s = setup();
		const before = s.list();
		const a = writeGitConfig(s.git, "acme/docs", helperValue(["/old/node", "/x.js"]));
		const b = writeGitConfig(s.git, "acme/docs", helperValue(["/new/node", "/x.js"]));
		removeGitConfig(s.git, mergeGitRecords(a, b));
		expect(s.list()).toBe(before);
	});
});
