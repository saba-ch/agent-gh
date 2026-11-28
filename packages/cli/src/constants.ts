import type { RoleName } from "@agent-gh/shared";

/**
 * Copies of the few runtime values the CLI needs from @agent-gh/shared. The
 * CLI imports only types from shared, so its build has no runtime
 * dependencies; test/shared-sync.test.ts keeps these equal to shared's.
 */

export const ROLE_NAMES = [
	"read",
	"contributor",
	"maintainer",
] as const satisfies readonly RoleName[];

export function isRoleName(value: unknown): value is RoleName {
	return typeof value === "string" && (ROLE_NAMES as readonly string[]).includes(value);
}

export const DEVICE_CODE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";

export const MACHINE_NAME_MAX_LENGTH = 100;

export function isMachineName(value: string): boolean {
	return (
		value.length > 0 &&
		value.length <= MACHINE_NAME_MAX_LENGTH &&
		/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u.test(value) &&
		value.trim() === value
	);
}

export function isSessionToken(value: string): boolean {
	return /^agh_[A-Za-z0-9_-]{43}$/.test(value);
}

/** The host the git helper and gh shim serve. GitHub Enterprise Server comes later. */
export const GITHUB_HOST = "github.com";

/** The GitHub API the CLI calls to revoke its own tokens, unless config.toml says otherwise. */
export const DEFAULT_GITHUB_API = "https://api.github.com";

/** A cached token is used until this many seconds before it expires. */
export const REFRESH_MARGIN_S = 600;
