import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../src/cli.ts";
import { FakeBroker } from "./fake-broker.ts";
import { tempHome, testContext } from "./helpers.ts";

/**
 * The plan's acceptance checks, with real processes: git runs the helper,
 * the shim runs the CLI and a stand-in "real gh". The broker is FakeBroker
 * over HTTP; the manual check runs the same steps against wrangler dev.
 */

let t: ReturnType<typeof tempHome>;
let broker: FakeBroker;
beforeEach(async () => {
	t = tempHome();
	broker = new FakeBroker();
	broker.pendingPolls = 0;
	await broker.listen();
	// github_api points at the fake too, so logout's revoke reaches it.
	mkdirSync(join(t.home, ".config", "agent-gh"), { recursive: true });
	writeFileSync(
		join(t.home, ".config", "agent-gh", "config.toml"),
		`broker = "${broker.url}"\ngithub_api = "${broker.url}"\n`,
	);
});
afterEach(async () => {
	await broker.close();
	t.cleanup();
});

/** Runs a command without blocking this process, which serves the fake broker. */
function sh(
	cmd: string[],
	opts: { input?: string; env?: Record<string, string>; cwd?: string } = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(cmd[0] ?? "", cmd.slice(1), {
			env: opts.env ?? t.env,
			cwd: opts.cwd ?? t.home,
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d) => {
			stdout += d;
		});
		child.stderr.on("data", (d) => {
			stderr += d;
		});
		child.on("error", reject);
		child.on("close", (status) => resolve({ status, stdout, stderr }));
		// A child that doesn't read its input (git config --list) can exit
		// before the write lands; that EPIPE says nothing about the test.
		child.stdin.on("error", (err: NodeJS.ErrnoException) => {
			if (err.code !== "EPIPE") reject(err);
		});
		child.stdin.end(opts.input ?? "");
	});
}

const fill = (path: string) =>
	sh(["git", "credential", "fill"], { input: `protocol=https\nhost=github.com\npath=${path}\n\n` });
const globalList = async () => (await sh(["git", "config", "--global", "--list"])).stdout;

describe("end to end", () => {
	it("git and gh get tokens, the cache is reused, and logout undoes it all", async () => {
		// A user config to keep, including a helper of their own.
		await sh(["git", "config", "--global", "user.name", "Someone"]);
		await sh([
			"git",
			"config",
			"--global",
			"credential.helper",
			"!f() { cat >/dev/null; echo username=u; echo password=users-own; }; f",
		]);
		const before = await globalList();

		const ctx = testContext(t.env, {
			fetch: globalThis.fetch,
			sleep: async () => {},
			now: Date.now,
		});
		expect(
			await run(["login", "--repo", "acme/docs", "--role", "contributor"], ctx),
			ctx.out.stderr,
		).toBe(0);

		// git credential fill prints our token, with its expiry.
		const first = await fill("acme/docs.git");
		expect(first.status, first.stderr).toBe(0);
		expect(first.stdout).toContain("username=x-access-token\npassword=ghs_fake1\n");
		expect(first.stdout).toMatch(/password_expiry_utc=\d{10}\n/);
		// A second call within the hour reuses the cached token.
		expect((await fill("acme/docs")).stdout).toContain("password=ghs_fake1\n");
		expect(broker.mints).toBe(1);
		// Other repos still go to the user's own helper.
		expect((await fill("acme/other.git")).stdout).toContain("password=users-own");

		// The shim hands GH_TOKEN to a stand-in real gh.
		const realDir = join(t.home, "real-gh");
		mkdirSync(realDir);
		writeFileSync(join(realDir, "gh"), '#!/bin/sh\necho "GH_TOKEN=$GH_TOKEN args=$*"\n', {
			mode: 0o755,
		});
		const shimEnv = {
			...t.env,
			PATH: `${join(t.home, ".agent-gh", "bin")}:${realDir}:${t.env.PATH}`,
		};
		const viaFlag = await sh(["gh", "pr", "list", "-R", "acme/docs"], { env: shimEnv });
		expect(viaFlag.stdout, viaFlag.stderr).toBe("GH_TOKEN=ghs_fake1 args=pr list -R acme/docs\n");

		// From a clone, the repo comes from origin.
		const clone = join(t.home, "docs");
		mkdirSync(clone);
		await sh(["git", "init", "-q"], { cwd: clone });
		await sh(["git", "remote", "add", "origin", "https://github.com/acme/docs.git"], {
			cwd: clone,
		});
		expect((await sh(["gh", "pr", "create", "--fill"], { env: shimEnv, cwd: clone })).stdout).toBe(
			"GH_TOKEN=ghs_fake1 args=pr create --fill\n",
		);
		expect(broker.mints).toBe(1);

		// A repo without a session fails clearly and never reaches gh.
		const other = await sh(["gh", "pr", "list", "-R", "acme/other"], { env: shimEnv });
		expect(other.status).toBe(1);
		expect(other.stderr).toContain("agent-gh has no session for it");
		expect(other.stdout).toBe("");

		// Logout: the live token is revoked, the session ended, the config as it was.
		expect(await run(["logout"], ctx), ctx.out.stderr).toBe(0);
		expect(broker.liveTokens.size).toBe(0);
		expect(broker.sessionEnded).toBe(true);
		expect(await globalList()).toBe(before);
		expect((await fill("acme/docs.git")).stdout).toContain("password=users-own");
		expect((await sh(["sh", "-c", "command -v gh"], { env: shimEnv })).stdout.trim()).toBe(
			join(realDir, "gh"),
		);
	});

	it("stops git with a clear message when the session is gone, instead of prompting", async () => {
		const ctx = testContext(t.env, {
			fetch: globalThis.fetch,
			sleep: async () => {},
			now: Date.now,
		});
		expect(await run(["login", "--repo", "acme/docs", "--role", "contributor"], ctx)).toBe(0);
		broker.sessionEnded = true;
		const r = await fill("acme/docs.git");
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain(
			"This session was revoked (logout). Run agent-gh login --repo acme/docs --role contributor.",
		);
		expect(r.stdout).not.toContain("password=");
	});

	it("drops a token git says was refused, and mints a fresh one", async () => {
		const ctx = testContext(t.env, {
			fetch: globalThis.fetch,
			sleep: async () => {},
			now: Date.now,
		});
		expect(await run(["login", "--repo", "acme/docs", "--role", "contributor"], ctx)).toBe(0);
		expect((await fill("acme/docs.git")).stdout).toContain("password=ghs_fake1");
		const reject = await sh(["git", "credential", "reject"], {
			input:
				"protocol=https\nhost=github.com\npath=acme/docs.git\nusername=x-access-token\npassword=ghs_fake1\n\n",
		});
		expect(reject.status, reject.stderr).toBe(0);
		expect((await fill("acme/docs.git")).stdout).toContain("password=ghs_fake2");
		// Logout still revokes both.
		expect(await run(["logout"], ctx)).toBe(0);
		expect(broker.liveTokens.size).toBe(0);
	});
});
