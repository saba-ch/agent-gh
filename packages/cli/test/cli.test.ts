import { afterEach, describe, expect, it } from "vitest";
import { run, VERSION } from "../src/cli.ts";
import { tempHome, testContext } from "./helpers.ts";

let cleanup: () => void = () => {};
afterEach(() => cleanup());

async function capture(argv: string[]) {
	const t = tempHome();
	cleanup = t.cleanup;
	const ctx = testContext(t.env);
	const code = await run(argv, ctx);
	return { code, ...ctx.out };
}

describe("agent-gh CLI", () => {
	it("prints its version", async () => {
		expect(await capture(["--version"])).toEqual({ code: 0, stdout: `${VERSION}\n`, stderr: "" });
	});

	it("prints usage with no arguments or --help", async () => {
		for (const argv of [[], ["--help"], ["-h"], ["login", "--help"]]) {
			const out = await capture(argv);
			expect(out.code).toBe(0);
			expect(out.stdout).toContain("Usage:");
		}
	});

	it("rejects unknown commands and flags with exit code 2", async () => {
		const cmd = await capture(["frobnicate"]);
		expect(cmd.code).toBe(2);
		expect(cmd.stderr).toContain('unknown command "frobnicate"');

		const flag = await capture(["--nope"]);
		expect(flag.code).toBe(2);
		expect(flag.stderr).toContain("--nope");

		const sub = await capture(["status", "--nope"]);
		expect(sub.code).toBe(2);
		expect(sub.stderr).toContain("--nope");
	});

	it("checks login arguments before calling anyone", async () => {
		const noRepo = await capture(["login", "--role", "read", "--broker", "https://b.example"]);
		expect(noRepo.code).toBe(2);
		expect(noRepo.stderr).toContain("--repo owner/name is required");

		const badRole = await capture(["login", "--repo", "acme/docs", "--role", "admin"]);
		expect(badRole.code).toBe(2);
		expect(badRole.stderr).toContain("--role must be one of read, contributor, maintainer");

		const noBroker = await capture(["login", "--repo", "acme/docs", "--role", "read"]);
		expect(noBroker.code).toBe(1);
		expect(noBroker.stderr).toContain("No broker set");

		const http = await capture([
			"login",
			"--repo",
			"acme/docs",
			"--role",
			"read",
			"--broker",
			"http://b.example",
		]);
		expect(http.code).toBe(1);
		expect(http.stderr).toContain("must use https");
	});

	it("says when nobody is logged in", async () => {
		const out = await capture(["status"]);
		expect(out).toMatchObject({ code: 1, stdout: "Not logged in.\n" });
		expect((await capture(["logout"])).code).toBe(0);
		const token = await capture(["token", "--repo", "acme/docs"]);
		expect(token.code).toBe(1);
		expect(token.stderr).toContain("No agent-gh session for acme/docs");
	});
});
