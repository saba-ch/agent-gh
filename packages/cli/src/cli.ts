import { gitCredential, login, logout, status, token, whichGh } from "./commands.ts";
import type { Context } from "./context.ts";
import { CliError, UsageError } from "./errors.ts";
import { VERSION } from "./version.ts";

export type { Context, Io } from "./context.ts";
export { VERSION };

const USAGE = `agent-gh ${VERSION}

Give an agent access to one GitHub repo with one role, after a human approves it.

Usage:
  agent-gh login --repo OWNER/NAME --role ROLE [--broker URL] [--machine NAME]
      Log in: a human approves the printed code, then git and gh use fresh
      tokens for the repo. ROLE is read, contributor or maintainer.
  agent-gh status [--json]
      Sessions, roles and expiry.
  agent-gh logout [--repo OWNER/NAME]
      Revoke live tokens, end the session(s) and remove the git config and
      gh shim that login wrote. Without --repo, every session.
  agent-gh token --repo OWNER/NAME
      Print a token for the repo, for scripts (cached until 10 min before expiry).
  agent-gh --version | --help

Run by git and the gh shim:
  agent-gh git-credential get|store|erase
  agent-gh token --for GH_ARGS...
  agent-gh which-gh

The broker comes from --broker, AGENT_GH_BROKER, or broker = "URL" in
~/.config/agent-gh/config.toml.
`;

const COMMANDS: Record<string, (ctx: Context, argv: string[]) => number | Promise<number>> = {
	login,
	logout,
	status,
	token,
	"git-credential": gitCredential,
	"which-gh": whichGh,
};

/** Runs the CLI with the given arguments and returns the process exit code. */
export async function run(argv: string[], ctx: Context): Promise<number> {
	const [first, ...rest] = argv;
	if (first === undefined || first === "--help" || first === "-h" || first === "help") {
		ctx.io.stdout(USAGE);
		return 0;
	}
	if (first === "--version" || first === "-v") {
		ctx.io.stdout(`${VERSION}\n`);
		return 0;
	}
	const command = Object.hasOwn(COMMANDS, first) ? COMMANDS[first] : undefined;
	if (!command) {
		const what = first.startsWith("-") ? `unknown option "${first}"` : `unknown command "${first}"`;
		ctx.io.stderr(`agent-gh: ${what}\n\n${USAGE}`);
		return 2;
	}
	if (rest.includes("--help") && first !== "token") {
		ctx.io.stdout(USAGE);
		return 0;
	}
	try {
		return await command(ctx, rest);
	} catch (err) {
		if (err instanceof UsageError) {
			ctx.io.stderr(`agent-gh ${first}: ${err.message}\n\n${USAGE}`);
			return err.exitCode;
		}
		if (err instanceof CliError) {
			ctx.io.stderr(`agent-gh: ${err.message}\n`);
			return err.exitCode;
		}
		throw err;
	}
}
