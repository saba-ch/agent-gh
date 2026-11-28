/** An error the CLI reports as one line, with the exit code to use. */
export class CliError extends Error {
	readonly exitCode: number;
	constructor(message: string, exitCode = 1) {
		super(message);
		this.name = "CliError";
		this.exitCode = exitCode;
	}
}

/** Bad arguments: exit code 2, and the usage is printed. */
export class UsageError extends CliError {
	constructor(message: string) {
		super(message, 2);
		this.name = "UsageError";
	}
}

/**
 * The session can't give tokens any more: it was revoked or expired, the App
 * lost the repo, or the role is no longer allowed. Only a new login helps.
 */
export class LoginAgainError extends CliError {
	constructor(message: string) {
		super(message);
		this.name = "LoginAgainError";
	}
}

/** The broker or GitHub failed or is unreachable; the same call may work later. */
export class TryLaterError extends CliError {
	constructor(message: string) {
		super(message);
		this.name = "TryLaterError";
	}
}

/**
 * Text from the broker or GitHub made safe to print on a terminal: control
 * characters (escape sequences, line breaks) removed and length capped, so a
 * reply can't rewrite what the human sees.
 */
export function printable(text: unknown, max = 300): string {
	const clean = String(text).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");
	return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}
