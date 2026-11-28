import { APP_JWT_ALGORITHM } from "./app-key.ts";

/**
 * Signs the short-lived JWT a GitHub App uses to call App endpoints, such as
 * minting an installation token. RS256 with:
 * - iat 60 s in the past, to allow for clock drift (GitHub's advice);
 * - exp 540 s ahead, inside GitHub's 10-minute limit with room to spare;
 * - iss the App's client ID (GitHub recommends it over the numeric App ID).
 */

/** Seconds iat is backdated by. */
export const JWT_BACKDATE_SECONDS = 60;
/** Seconds until exp. */
export const JWT_LIFETIME_SECONDS = 540;

export interface SignAppJwtOptions {
	/** The App's private key, from importAppKey. */
	key: CryptoKey;
	/** The App's client ID, used as iss. */
	clientId: string;
	/** Current time in milliseconds; defaults to Date.now(). */
	now?: number;
}

export interface AppJwtClaims {
	iat: number;
	exp: number;
	iss: string;
}

export async function signAppJwt({
	key,
	clientId,
	now = Date.now(),
}: SignAppJwtOptions): Promise<string> {
	if (typeof clientId !== "string" || !/^[A-Za-z0-9._-]+$/.test(clientId)) {
		throw new TypeError("signAppJwt: clientId must be a non-empty GitHub App client ID");
	}
	if (!Number.isFinite(now)) {
		throw new TypeError("signAppJwt: now must be a finite time in milliseconds");
	}
	const seconds = Math.floor(now / 1000);
	const claims: AppJwtClaims = {
		iat: seconds - JWT_BACKDATE_SECONDS,
		exp: seconds + JWT_LIFETIME_SECONDS,
		iss: clientId,
	};

	const signingInput = `${encodeJson({ alg: "RS256", typ: "JWT" })}.${encodeJson(claims)}`;
	const signature = await crypto.subtle.sign(
		APP_JWT_ALGORITHM,
		key,
		new TextEncoder().encode(signingInput),
	);
	return `${signingInput}.${base64Url(new Uint8Array(signature))}`;
}

function encodeJson(value: unknown): string {
	return base64Url(new TextEncoder().encode(JSON.stringify(value)));
}

function base64Url(bytes: Uint8Array): string {
	let bin = "";
	for (const byte of bytes) bin += String.fromCharCode(byte);
	return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
