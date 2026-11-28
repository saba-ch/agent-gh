import {
	accessSync,
	constants,
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	rmdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { CliError } from "./errors.ts";
import { shellQuote } from "./git-config.ts";

/**
 * gh has no token hook but reads GH_TOKEN, so login puts a shim named gh in
 * ~/.agent-gh/bin. Put that first on PATH and every gh call gets a fresh
 * token for the repo it is about to use. macOS and Linux only for now.
 */

export const SHIM_MARKER = "# agent-gh gh shim";

export function shimScript(selfCommand: readonly string[]): string {
	const self = selfCommand.map(shellQuote).join(" ");
	return `#!/bin/sh
${SHIM_MARKER}: written by \`agent-gh login\`, removed by \`agent-gh logout\`.
# Runs the real gh with GH_TOKEN set to a token for the repo gh is about to
# use (from -R/--repo, GH_REPO, or the origin remote here).
real=$(${self} which-gh) || exit 1
token=$(${self} token --for "$@") || exit 1
GH_TOKEN=$token
export GH_TOKEN
exec "$real" "$@"
`;
}

function isOurs(file: string): boolean {
	try {
		return readFileSync(file, "utf8").includes(SHIM_MARKER);
	} catch {
		return false;
	}
}

/** Writes the shim. Refuses to replace a gh at that path that agent-gh didn't write. */
export function installShim(path: string, selfCommand: readonly string[]): void {
	if (existsSync(path) && !isOurs(path)) {
		throw new CliError(`${path} exists and agent-gh didn't write it; not replacing it.`);
	}
	mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
	writeFileSync(path, shimScript(selfCommand), { mode: 0o755 });
}

/** Removes the shim if agent-gh wrote it, then the bin dirs if that left them empty. */
export function removeShim(path: string): void {
	if (!existsSync(path) || !isOurs(path)) return;
	rmSync(path);
	for (let dir = dirname(path), i = 0; i < 2; dir = dirname(dir), i++) {
		try {
			rmdirSync(dir);
		} catch {
			break;
		}
	}
}

function executableFile(file: string): boolean {
	try {
		accessSync(file, constants.X_OK);
		return statSync(file).isFile();
	} catch {
		return false;
	}
}

/** The real gh: the first gh on PATH that isn't an agent-gh shim. */
export function findRealGh(pathVar: string | undefined, shim: string): string {
	let shimReal: string | null = null;
	try {
		shimReal = realpathSync(shim);
	} catch {
		shimReal = null;
	}
	for (const dir of (pathVar ?? "").split(delimiter)) {
		// An empty entry means the current directory; never run a gh from there.
		if (dir === "" || dir === ".") continue;
		const candidate = join(dir, "gh");
		if (!executableFile(candidate)) continue;
		if (shimReal !== null && realpathSync(candidate) === shimReal) continue;
		if (isOurs(candidate)) continue;
		return candidate;
	}
	throw new CliError("gh isn't installed: no gh on PATH other than the agent-gh shim.");
}

/** True when the shim's directory comes before any other gh on PATH. */
export function shimFirstOnPath(pathVar: string | undefined, shim: string): boolean {
	for (const dir of (pathVar ?? "").split(delimiter)) {
		if (dir === "" || dir === ".") continue;
		const candidate = join(dir, "gh");
		if (join(dir) === dirname(shim)) return existsSync(shim);
		if (executableFile(candidate)) return false;
	}
	return false;
}
