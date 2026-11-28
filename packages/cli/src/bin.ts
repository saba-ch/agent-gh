#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { hostname } from "node:os";
import { run } from "./cli.ts";
import { gitResult } from "./context.ts";

async function readStdin(): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks).toString("utf8");
}

const script = process.argv[1] ? realpathSync(process.argv[1]) : "";

process.exitCode = await run(process.argv.slice(2), {
	io: {
		stdout: (text) => process.stdout.write(text),
		stderr: (text) => process.stderr.write(text),
		readStdin,
	},
	env: process.env,
	cwd: process.cwd(),
	fetch: globalThis.fetch,
	sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
	now: Date.now,
	git: (args, options) =>
		gitResult(
			spawnSync("git", args, {
				encoding: "utf8",
				cwd: options?.cwd ?? process.cwd(),
				stdio: ["ignore", "pipe", "pipe"],
			}),
		),
	hostname,
	selfCommand: [process.execPath, script],
});
