import {
	DEVICE_CODE_LIFETIME_S,
	DEVICE_POLL_INTERVAL_S,
	formatUserCode,
	type RoleName,
	SESSION_TOKEN_PREFIX,
	USER_CODE_ALPHABET,
	USER_CODE_LENGTH,
} from "@agent-gh/shared";
import { randomBase64Url, randomHex, randomIndex, sha256Hex } from "../crypto.ts";

/**
 * Device codes in D1: created by POST /device/code, approved or denied on the
 * approval page, and turned into a session by POST /device/token.
 *
 * Only the SHA-256 of a device code or session token is stored. Every state
 * change is a conditional UPDATE on the current status, so two requests
 * racing on one code can't both win.
 */

/** How long a broker session lives once approved, in seconds. */
export const SESSION_TTL_S = 8 * 60 * 60;

/** slow_down adds this to a code's interval (RFC 8628 section 3.5). */
export const SLOW_DOWN_STEP_S = 5;

/** A code's interval never grows past this. */
export const MAX_POLL_INTERVAL_S = 60;

/** Device codes and web sessions are deleted this long after they expire. */
export const EXPIRED_ROW_GRACE_S = 60 * 60;

export interface NewDeviceCode {
	installationId: number;
	repoId: number;
	repoFullName: string;
	role: RoleName;
	machine: string | null;
	ip: string | null;
	country: string | null;
}

export interface IssuedDeviceCode {
	deviceCode: string;
	userCode: string;
	expiresAt: number;
	interval: number;
}

/** A device code row, as the approval page and the poll see it. */
export interface DeviceCodeRow {
	deviceCodeHash: string;
	userCode: string;
	installationId: number;
	repoId: number;
	repoFullName: string;
	role: RoleName;
	machine: string | null;
	ip: string | null;
	country: string | null;
	status: "pending" | "approved" | "denied" | "consumed";
	approverLogin: string | null;
	sessionId: string | null;
	intervalS: number;
	lastPolledAt: number | null;
	createdAt: number;
	expiresAt: number;
}

interface RawRow {
	device_code_hash: string;
	user_code: string;
	installation_id: number;
	repo_id: number;
	repo_full_name: string;
	role: RoleName;
	machine: string | null;
	ip: string | null;
	country: string | null;
	status: DeviceCodeRow["status"];
	approver_login: string | null;
	session_id: string | null;
	interval_s: number;
	last_polled_at: number | null;
	created_at: number;
	expires_at: number;
}

function fromRaw(r: RawRow): DeviceCodeRow {
	return {
		deviceCodeHash: r.device_code_hash,
		userCode: r.user_code,
		installationId: r.installation_id,
		repoId: r.repo_id,
		repoFullName: r.repo_full_name,
		role: r.role,
		machine: r.machine,
		ip: r.ip,
		country: r.country,
		status: r.status,
		approverLogin: r.approver_login,
		sessionId: r.session_id,
		intervalS: r.interval_s,
		lastPolledAt: r.last_polled_at,
		createdAt: r.created_at,
		expiresAt: r.expires_at,
	};
}

/** 8 letters from the user code alphabet, as XXXX-XXXX. */
export function generateUserCode(): string {
	let letters = "";
	for (let i = 0; i < USER_CODE_LENGTH; i++) {
		letters += USER_CODE_ALPHABET[randomIndex(USER_CODE_ALPHABET.length)];
	}
	return formatUserCode(letters);
}

/** A device code: 32 random bytes, base64url. */
export function generateDeviceCode(): string {
	return randomBase64Url(32);
}

/** A session bearer token: agh_ then 32 random bytes, base64url. */
export function generateSessionToken(): string {
	return `${SESSION_TOKEN_PREFIX}${randomBase64Url(32)}`;
}

/**
 * Stores a new pending device code and returns the secrets to hand out. Rows
 * expired for over an hour are cleared on the way, which keeps user codes
 * from piling up against the UNIQUE index.
 */
export async function createDeviceCode(
	db: D1Database,
	code: NewDeviceCode,
	now: number,
): Promise<IssuedDeviceCode> {
	await db.batch([
		db.prepare("DELETE FROM device_codes WHERE expires_at < ?").bind(now - EXPIRED_ROW_GRACE_S),
		db.prepare("DELETE FROM web_sessions WHERE expires_at < ?").bind(now - EXPIRED_ROW_GRACE_S),
	]);

	const expiresAt = now + DEVICE_CODE_LIFETIME_S;
	// 20^8 user codes; a clash is very unlikely, but retry rather than fail.
	for (let attempt = 0; ; attempt++) {
		const deviceCode = generateDeviceCode();
		const userCode = generateUserCode();
		try {
			await db
				.prepare(
					`INSERT INTO device_codes (device_code_hash, user_code, installation_id, repo_id,
					   repo_full_name, role, machine, ip, country, status, interval_s, created_at, expires_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
				)
				.bind(
					await sha256Hex(deviceCode),
					userCode,
					code.installationId,
					code.repoId,
					code.repoFullName,
					code.role,
					code.machine,
					code.ip,
					code.country,
					DEVICE_POLL_INTERVAL_S,
					now,
					expiresAt,
				)
				.run();
			return { deviceCode, userCode, expiresAt, interval: DEVICE_POLL_INTERVAL_S };
		} catch (err) {
			if (attempt < 4 && /UNIQUE constraint failed/.test(String(err))) continue;
			throw err;
		}
	}
}

export async function findByDeviceCode(
	db: D1Database,
	deviceCode: string,
): Promise<DeviceCodeRow | null> {
	const row = await db
		.prepare("SELECT * FROM device_codes WHERE device_code_hash = ?")
		.bind(await sha256Hex(deviceCode))
		.first<RawRow>();
	return row ? fromRaw(row) : null;
}

/** The code a human typed, if it is pending and not expired. */
export async function findPendingByUserCode(
	db: D1Database,
	userCode: string,
	now: number,
): Promise<DeviceCodeRow | null> {
	const row = await db
		.prepare(
			"SELECT * FROM device_codes WHERE user_code = ? AND status = 'pending' AND expires_at > ?",
		)
		.bind(userCode, now)
		.first<RawRow>();
	return row ? fromRaw(row) : null;
}

/**
 * True while the installation is active and still has the repo. Webhooks
 * revoke sessions but leave pending codes alone, so approval and the poll
 * check this themselves.
 */
const STILL_INSTALLED = `EXISTS (
	SELECT 1 FROM repos r JOIN installations i ON i.id = r.installation_id
	WHERE r.repo_id = device_codes.repo_id
	  AND r.installation_id = device_codes.installation_id
	  AND i.status = 'active')`;

export async function isStillInstalled(db: D1Database, code: DeviceCodeRow): Promise<boolean> {
	const row = await db
		.prepare(
			`SELECT 1 AS ok FROM repos r JOIN installations i ON i.id = r.installation_id
			 WHERE r.repo_id = ? AND r.installation_id = ? AND i.status = 'active'`,
		)
		.bind(code.repoId, code.installationId)
		.first<{ ok: number }>();
	return !!row;
}

/**
 * Records the approver's decision on a pending, unexpired code, with an audit
 * row. Approval also requires the installation to still be active and have
 * the repo. Returns false, writing nothing, when the code was no longer
 * pending (decided in another tab, or expired) or the repo is gone.
 */
export async function decideDeviceCode(
	db: D1Database,
	code: DeviceCodeRow,
	decision: "approved" | "denied",
	approverLogin: string,
	now: number,
): Promise<boolean> {
	const installed = decision === "approved" ? `AND ${STILL_INSTALLED}` : "";
	const [update] = await db.batch([
		db
			.prepare(
				`UPDATE device_codes SET status = ?1, approver_login = ?2
				 WHERE device_code_hash = ?3 AND status = 'pending' AND expires_at > ?4 ${installed}`,
			)
			.bind(decision, approverLogin, code.deviceCodeHash, now),
		// Written only if the update above changed the row.
		db
			.prepare(
				`INSERT INTO audit (ts, event, repo, role, actor, detail)
				 SELECT ?1, ?2, repo_full_name, role, ?3,
				        json_object('user_code', user_code, 'machine', machine, 'ip', ip, 'country', country)
				 FROM device_codes
				 WHERE device_code_hash = ?4 AND status = ?5 AND approver_login = ?3 AND changes() > 0`,
			)
			.bind(
				now,
				decision === "approved" ? "login.approved" : "login.denied",
				approverLogin,
				code.deviceCodeHash,
				decision,
			),
	]);
	return (update?.meta.changes ?? 0) > 0;
}

/** Records an approver who signed in but lacks the repo permission. */
export async function auditForbiddenApproval(
	db: D1Database,
	code: DeviceCodeRow,
	approverLogin: string,
	permission: string,
	now: number,
): Promise<void> {
	await db
		.prepare(
			`INSERT INTO audit (ts, event, repo, role, actor, detail)
			 VALUES (?, 'login.forbidden', ?, ?, ?, json_object('user_code', ?, 'permission', ?))`,
		)
		.bind(now, code.repoFullName, code.role, approverLogin, code.userCode, permission)
		.run();
}

export type PollOutcome =
	| { kind: "pending"; interval: number }
	| { kind: "slow_down"; interval: number }
	| { kind: "denied"; reason: "approver" | "uninstalled" }
	| { kind: "expired" }
	| { kind: "invalid" }
	| {
			kind: "session";
			token: string;
			sessionId: string;
			expiresAt: number;
			code: DeviceCodeRow;
	  };

/**
 * One poll of POST /device/token, following RFC 8628 section 3.5:
 * - an unknown or already used code is invalid_grant;
 * - an expired code is expired_token;
 * - a denied code is access_denied;
 * - a pending code polled sooner than its interval is slow_down, and the
 *   interval grows by 5 s for this and later polls;
 * - an approved code becomes a session exactly once.
 */
export async function pollDeviceCode(
	db: D1Database,
	deviceCode: string,
	now: number,
): Promise<PollOutcome> {
	const code = await findByDeviceCode(db, deviceCode);
	if (!code || code.status === "consumed") return { kind: "invalid" };
	if (now >= code.expiresAt) return { kind: "expired" };
	if (code.status === "denied") return { kind: "denied", reason: "approver" };

	if (code.status === "pending") {
		const tooSoon = code.lastPolledAt !== null && now - code.lastPolledAt < code.intervalS;
		const interval = tooSoon
			? Math.min(code.intervalS + SLOW_DOWN_STEP_S, MAX_POLL_INTERVAL_S)
			: code.intervalS;
		await db
			.prepare(
				"UPDATE device_codes SET last_polled_at = ?, interval_s = ? WHERE device_code_hash = ?",
			)
			.bind(now, interval, code.deviceCodeHash)
			.run();
		return tooSoon ? { kind: "slow_down", interval } : { kind: "pending", interval };
	}

	// Approved: mint the session token and consume the code in one
	// transaction. The INSERT copies from the code row only while it is still
	// approved and the repo is still installed, so a second poll racing this
	// one, or an uninstall since approval, creates nothing.
	const token = generateSessionToken();
	const sessionId = randomHex(16);
	const expiresAt = now + SESSION_TTL_S;
	const [insert] = await db.batch([
		db
			.prepare(
				`INSERT INTO sessions (id, token_hash, installation_id, repo_id, repo_full_name, role,
				   approver_login, machine, created_at, expires_at)
				 SELECT ?1, ?2, installation_id, repo_id, repo_full_name, role,
				        approver_login, machine, ?3, ?4
				 FROM device_codes
				 WHERE device_code_hash = ?5 AND status = 'approved' AND expires_at > ?3
				   AND ${STILL_INSTALLED}`,
			)
			.bind(sessionId, await sha256Hex(token), now, expiresAt, code.deviceCodeHash),
		db
			.prepare(
				`UPDATE device_codes SET status = 'consumed', session_id = ?1
				 WHERE device_code_hash = ?2 AND status = 'approved'
				   AND EXISTS (SELECT 1 FROM sessions WHERE id = ?1)`,
			)
			.bind(sessionId, code.deviceCodeHash),
		db
			.prepare(
				`INSERT INTO audit (ts, event, session_id, repo, role, actor, detail)
				 SELECT ?1, 'session.created', id, repo_full_name, role, approver_login,
				        json_object('machine', machine, 'expires_at', expires_at)
				 FROM sessions WHERE id = ?2`,
			)
			.bind(now, sessionId),
	]);
	if ((insert?.meta.changes ?? 0) > 0) {
		return { kind: "session", token, sessionId, expiresAt, code };
	}

	// Nothing was created. Either another poll consumed the code first, or
	// the App lost the repo after approval: then the login can't go ahead.
	const again = await findByDeviceCode(db, deviceCode);
	if (again?.status !== "approved") return { kind: "invalid" };
	await db.batch([
		db
			.prepare(
				"UPDATE device_codes SET status = 'denied' WHERE device_code_hash = ? AND status = 'approved'",
			)
			.bind(code.deviceCodeHash),
		db
			.prepare(
				`INSERT INTO audit (ts, event, repo, role, actor, detail)
				 VALUES (?, 'login.cancelled', ?, ?, 'github', json_object('reason', 'not_installed'))`,
			)
			.bind(now, code.repoFullName, code.role),
	]);
	return { kind: "denied", reason: "uninstalled" };
}
