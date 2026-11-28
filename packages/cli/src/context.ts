import type { SpawnSyncReturns } from "node:child_process";

export interface Io {
	stdout: (text: string) => void;
	stderr: (text: string) => void;
	/** All of standard input, for the git credential helper. */
	readStdin: () => Promise<string>;
}

export interface GitResult {
	status: number;
	stdout: string;
	stderr: string;
}

/** Runs git with the CLI's environment. `cwd` defaults to the CLI's own. */
export type RunGit = (args: readonly string[], options?: { cwd?: string }) => GitResult;

/** Everything the CLI touches outside its own code, so tests can swap it. */
export interface Context {
	io: Io;
	env: Readonly<Record<string, string | undefined>>;
	cwd: string;
	fetch: typeof fetch;
	sleep: (ms: number) => Promise<void>;
	/** Milliseconds since the epoch. */
	now: () => number;
	git: RunGit;
	hostname: () => string;
	/**
	 * How to run this CLI again from git and from the gh shim: the absolute
	 * path of node and of the entry script, so it works whatever PATH is.
	 */
	selfCommand: readonly string[];
}

export function gitResult(result: SpawnSyncReturns<string>): GitResult {
	if (result.error) throw result.error;
	return { status: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
}
