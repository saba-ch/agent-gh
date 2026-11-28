import { randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import type { RoleName } from "@agent-gh/shared";
import { CliError } from "./errors.ts";

/**
 * Sessions and cached tokens, in one JSON file with mode 0600. An OS
 * keychain comes later: Node has no maintained built-in keychain access.
 */

/** Git config the CLI wrote for one credential URL, so logout removes exactly that. */
export interface GitConfigRecord {
	/** e.g. https://github.com/acme/docs */
	url: string;
	/** True when login set credential.<url>.useHttpPath (it wasn't set before). */
	useHttpPath: boolean;
	/** Helper values login appended, each after an empty value that resets inherited helpers. */
	helpers: string[];
}

export interface CachedToken {
	value: string;
	/** ISO 8601. */
	expires_at: string;
	/** git said GitHub refused it (credential erase): never reuse it, but still revoke it. */
	refused?: boolean;
}

export interface StoredSession {
	/** owner/name as the broker spells it. */
	repo: string;
	role: RoleName;
	broker: string;
	/** Where this session's GitHub tokens are revoked on logout. */
	github_api: string;
	session_token: string;
	session_id: string;
	approver: string;
	/** ISO 8601 time the broker session ends. */
	expires_at: string;
	created_at: string;
	git: GitConfigRecord[];
	/**
	 * Every token handed out that hasn't expired yet, newest last. The newest
	 * is the cache; logout revokes all of them, since a token replaced by a
	 * refresh still works until it expires.
	 */
	tokens: CachedToken[];
}

export interface State {
	version: 1;
	/** Keyed by the lowercased owner/name. */
	sessions: Record<string, StoredSession>;
}

export function emptyState(): State {
	return { version: 1, sessions: {} };
}

function isState(value: unknown): value is State {
	if (!value || typeof value !== "object") return false;
	const v = value as Record<string, unknown>;
	if (v.version !== 1 || !v.sessions || typeof v.sessions !== "object") return false;
	for (const s of Object.values(v.sessions as Record<string, unknown>)) {
		if (!s || typeof s !== "object") return false;
		const session = s as Record<string, unknown>;
		for (const key of ["repo", "role", "broker", "github_api", "session_token", "expires_at"]) {
			if (typeof session[key] !== "string") return false;
		}
		if (!Array.isArray(session.git) || !Array.isArray(session.tokens)) return false;
	}
	return true;
}

export function readState(file: string): State {
	if (!existsSync(file)) return emptyState();
	const info = statSync(file);
	// Like ssh with a private key: refuse a file others can read, since the
	// tokens in it may already have been seen.
	if ((info.mode & 0o077) !== 0) {
		throw new CliError(
			`${file} can be read by other users, so its tokens may have leaked. Run agent-gh logout, then chmod 600 it or delete it, and log in again.`,
		);
	}
	if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
		throw new CliError(`${file} belongs to another user; not reading it.`);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(file, "utf8"));
	} catch {
		parsed = undefined;
	}
	if (!isState(parsed)) {
		throw new CliError(`${file} is damaged. Delete it and log in again.`);
	}
	return parsed;
}

/** Writes the state atomically (temp file, then rename), mode 0600 from the start. */
export function writeState(file: string, state: State): void {
	const dir = dirname(file);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (Object.keys(state.sessions).length === 0) {
		rmSync(file, { force: true });
		return;
	}
	const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	try {
		writeFileSync(tmp, `${JSON.stringify(state, null, "\t")}\n`, { mode: 0o600, flag: "wx" });
		renameSync(tmp, file);
	} catch (err) {
		rmSync(tmp, { force: true });
		throw err;
	}
}

/** Reads, changes and writes the state, reading it fresh so concurrent helpers don't lose updates. */
export function updateState(file: string, change: (state: State) => void): State {
	const state = readState(file);
	change(state);
	writeState(file, state);
	return state;
}
