import { isAbsolute, join } from "node:path";
import { CliError } from "./errors.ts";

export interface Paths {
	/** ~/.config/agent-gh (or $XDG_CONFIG_HOME/agent-gh). */
	configDir: string;
	/** config.toml: broker URL and GitHub API for self-hosters. */
	configFile: string;
	/** sessions.json: sessions and cached tokens, mode 0600. */
	stateFile: string;
	/** ~/.agent-gh/bin, which holds the gh shim. */
	binDir: string;
	/** ~/.agent-gh/bin/gh. */
	shim: string;
}

export function pathsFrom(env: Readonly<Record<string, string | undefined>>): Paths {
	const home = env.HOME;
	if (!home || !isAbsolute(home)) throw new CliError("HOME isn't set to an absolute path.");
	const xdg = env.XDG_CONFIG_HOME;
	const configRoot = xdg && isAbsolute(xdg) ? xdg : join(home, ".config");
	const configDir = join(configRoot, "agent-gh");
	const binDir = join(home, ".agent-gh", "bin");
	return {
		configDir,
		configFile: join(configDir, "config.toml"),
		stateFile: join(configDir, "sessions.json"),
		binDir,
		shim: join(binDir, "gh"),
	};
}
