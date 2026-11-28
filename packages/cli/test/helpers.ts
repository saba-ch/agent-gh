import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Context, GitResult } from "../src/context.ts";

export const BIN = resolve(import.meta.dirname, "../src/bin.ts");
/** How tests run the CLI from git and the shim: node strips the TypeScript types. */
export const SELF = [process.execPath, BIN];

/** A throwaway HOME, so no test reads or writes the real git config. */
export function tempHome(): { home: string; env: Record<string, string>; cleanup: () => void } {
	const root = mkdtempSync(join(tmpdir(), "agent-gh-test-"));
	const home = join(root, "home");
	mkdirSync(home);
	const env: Record<string, string> = {
		HOME: home,
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_TERMINAL_PROMPT: "0",
		LANG: "C",
	};
	return { home, env, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

export function realGit(env: Record<string, string>, cwd: string) {
	return (args: readonly string[], options?: { cwd?: string }): GitResult => {
		const r = spawnSync("git", args, { encoding: "utf8", env, cwd: options?.cwd ?? cwd });
		if (r.error) throw r.error;
		return { status: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
	};
}

export interface TestContext extends Context {
	out: { stdout: string; stderr: string };
	clock: { ms: number };
	sleeps: number[];
}

export function testContext(
	env: Record<string, string>,
	overrides: Partial<Context> & { stdin?: string } = {},
): TestContext {
	const out = { stdout: "", stderr: "" };
	const clock = { ms: Date.parse("2026-11-28T12:00:00Z") };
	const sleeps: number[] = [];
	const { stdin, ...rest } = overrides;
	const ctx: TestContext = {
		out,
		clock,
		sleeps,
		io: {
			stdout: (t) => {
				out.stdout += t;
			},
			stderr: (t) => {
				out.stderr += t;
			},
			readStdin: async () => stdin ?? "",
		},
		env,
		cwd: env.HOME ?? "/",
		fetch: async () => {
			throw new Error("no fetch in this test");
		},
		sleep: async (ms) => {
			sleeps.push(ms);
			clock.ms += ms;
		},
		now: () => clock.ms,
		git: realGit(env, env.HOME ?? "/"),
		hostname: () => "test-box",
		selfCommand: SELF,
		...rest,
	};
	return ctx;
}

export function json(
	status: number,
	body: unknown,
	headers: Record<string, string> = {},
): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});
}
