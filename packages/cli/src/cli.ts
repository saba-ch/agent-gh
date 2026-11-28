import { parseArgs } from "node:util";

export const VERSION = "0.0.0";

const USAGE = `agent-gh ${VERSION}

Give an agent access to one GitHub repo with one role, after a human approves it.

Usage:
  agent-gh --version
  agent-gh --help

Commands (login, status, logout, token, git-credential) arrive in later releases.
`;

export interface Io {
	stdout: (text: string) => void;
	stderr: (text: string) => void;
}

/** Runs the CLI with the given arguments and returns the process exit code. */
export function run(argv: string[], io: Io): number {
	let parsed: ReturnType<typeof parse>;
	try {
		parsed = parse(argv);
	} catch (err) {
		io.stderr(`agent-gh: ${(err as Error).message}\n\n${USAGE}`);
		return 2;
	}

	if (parsed.values.version) {
		io.stdout(`${VERSION}\n`);
		return 0;
	}
	if (parsed.values.help || parsed.positionals.length === 0) {
		io.stdout(USAGE);
		return 0;
	}

	io.stderr(`agent-gh: unknown command "${parsed.positionals[0]}"\n\n${USAGE}`);
	return 2;
}

function parse(argv: string[]) {
	return parseArgs({
		args: argv,
		allowPositionals: true,
		strict: true,
		options: {
			help: { type: "boolean", short: "h" },
			version: { type: "boolean", short: "v" },
		},
	});
}
