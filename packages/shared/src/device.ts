import type { RoleName } from "./roles.ts";

/**
 * The device login API (RFC 8628) shared by the broker and the CLI.
 *
 * 1. The CLI sends POST /device/code with the repo, role and machine name.
 * 2. It prints the user_code and verification_uri for a human.
 * 3. It polls POST /device/token with the device_code every `interval`
 *    seconds until the human approves or denies, or the code expires.
 */

/** The grant_type the CLI sends to POST /device/token (RFC 8628 section 3.4). */
export const DEVICE_CODE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";

/**
 * Letters a user code is made of: consonants only, so no code spells a word,
 * and none that look alike (RFC 8628 section 6.1).
 */
export const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";

/** Letters in a user code, shown as XXXX-XXXX. */
export const USER_CODE_LENGTH = 8;

/** How long a device code lives, in seconds. */
export const DEVICE_CODE_LIFETIME_S = 600;

/** The poll interval a device code starts with, in seconds. */
export const DEVICE_POLL_INTERVAL_S = 5;

/** Longest machine name the broker keeps; longer ones are refused. */
export const MACHINE_NAME_MAX_LENGTH = 100;

/** Prefix of a broker session token, so secret scanners can spot one. */
export const SESSION_TOKEN_PREFIX = "agh_";

/** Body of POST /device/code. */
export interface DeviceCodeRequest {
	/** owner/name. */
	repo: string;
	role: RoleName;
	/** A name for the machine the agent runs on, shown to the approver. */
	machine?: string;
}

/** 200 reply to POST /device/code (RFC 8628 section 3.2). */
export interface DeviceCodeResponse {
	device_code: string;
	/** XXXX-XXXX. */
	user_code: string;
	verification_uri: string;
	verification_uri_complete: string;
	expires_in: number;
	interval: number;
}

/** 200 reply to POST /device/token once the login is approved. */
export interface DeviceTokenResponse {
	/** The broker session token, agh_…. Exchanged for GitHub tokens on POST /token. */
	access_token: string;
	token_type: "Bearer";
	/** Seconds until the session ends. */
	expires_in: number;
	session_id: string;
	repo: string;
	role: RoleName;
	approver: string;
}

/** Errors POST /device/token answers with, as RFC 8628 section 3.5 and RFC 6749 section 5.2 name them. */
export type DeviceTokenErrorCode =
	| "authorization_pending"
	| "slow_down"
	| "access_denied"
	| "expired_token"
	| "invalid_grant"
	| "invalid_request"
	| "unsupported_grant_type";

/** 400 reply to POST /device/token. */
export interface DeviceTokenError {
	error: DeviceTokenErrorCode;
	error_description?: string;
	/** On slow_down: the interval to use from now on, in seconds. */
	interval?: number;
}

/** Formats 8 code letters as XXXX-XXXX. */
export function formatUserCode(letters: string): string {
	return `${letters.slice(0, 4)}-${letters.slice(4)}`;
}

/**
 * Reads a user code as a human typed it: any case, with or without the dash
 * or spaces. Returns the code as XXXX-XXXX, or null when it can't be one.
 */
export function normalizeUserCode(input: string): string | null {
	if (input.length > 32) return null;
	const letters = input.toUpperCase().replace(/[\s-]/g, "");
	if (letters.length !== USER_CODE_LENGTH) return null;
	for (const ch of letters) {
		if (!USER_CODE_ALPHABET.includes(ch)) return null;
	}
	return formatUserCode(letters);
}

/** True for a machine name the broker accepts: short, printable, one line. */
export function isMachineName(value: string): boolean {
	return (
		value.length > 0 &&
		value.length <= MACHINE_NAME_MAX_LENGTH &&
		// Printable characters only: no control characters, no line breaks.
		/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u.test(value) &&
		value.trim() === value
	);
}
