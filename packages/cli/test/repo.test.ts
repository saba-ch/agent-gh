import { describe, expect, it } from "vitest";
import { ghRepoFlag, isRepoFullName, repoFromGhRepoFlag, repoFromRemoteUrl } from "../src/repo.ts";

describe("repo names", () => {
	it("accepts owner/name as GitHub allows", () => {
		for (const ok of ["acme/docs", "a/b", "my-org/my.repo_1", "A1/x-y"])
			expect(isRepoFullName(ok), ok).toBe(true);
		for (const bad of [
			"acme",
			"acme/docs/x",
			"-acme/docs",
			"ac--me/docs",
			"acme/.",
			"acme/..",
			"acme/do cs",
			"/docs",
			"acme/",
		]) {
			expect(isRepoFullName(bad), bad).toBe(false);
		}
	});

	it("reads github.com remotes and nothing else", () => {
		const cases: Record<string, string | null> = {
			"https://github.com/acme/docs.git": "acme/docs",
			"https://github.com/acme/docs": "acme/docs",
			"https://github.com/acme/docs/": "acme/docs",
			"https://x-access-token@github.com/acme/docs.git": "acme/docs",
			"ssh://git@github.com/acme/docs.git": "acme/docs",
			"ssh://git@github.com:22/acme/docs.git": "acme/docs",
			"git@github.com:acme/docs.git": "acme/docs",
			"github.com:acme/docs": "acme/docs",
			"https://gitlab.com/acme/docs.git": null,
			"git@gitlab.com:acme/docs.git": null,
			"https://github.com.evil.example/acme/docs": null,
			"https://github.com/acme": null,
			"https://github.com/acme/docs/tree/main": null,
			"file:///tmp/repo": null,
			"/tmp/repo": null,
		};
		for (const [url, want] of Object.entries(cases)) expect(repoFromRemoteUrl(url), url).toBe(want);
	});

	it("finds gh's -R flag in every spelling", () => {
		expect(ghRepoFlag(["pr", "list", "-R", "acme/docs"])).toBe("acme/docs");
		expect(ghRepoFlag(["-Racme/docs", "pr", "list"])).toBe("acme/docs");
		expect(ghRepoFlag(["pr", "--repo", "acme/docs"])).toBe("acme/docs");
		expect(ghRepoFlag(["pr", "--repo=acme/docs"])).toBe("acme/docs");
		expect(ghRepoFlag(["pr", "create", "--", "-R", "acme/docs"])).toBe(null);
		expect(ghRepoFlag(["pr", "list"])).toBe(null);
	});

	it("reads -R values: OWNER/REPO, HOST/OWNER/REPO and URLs", () => {
		expect(repoFromGhRepoFlag("acme/docs")).toBe("acme/docs");
		expect(repoFromGhRepoFlag("github.com/acme/docs")).toBe("acme/docs");
		expect(repoFromGhRepoFlag("https://github.com/acme/docs")).toBe("acme/docs");
		expect(() => repoFromGhRepoFlag("ghe.example.com/acme/docs")).toThrow(/only serves github.com/);
		expect(repoFromGhRepoFlag("docs")).toBe(null);
	});
});
