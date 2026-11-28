/**
 * Small Web Crypto helpers for the secrets the broker hands out: device
 * codes, session tokens, web session cookies and CSRF tokens. Each is random
 * bytes from the platform CSPRNG; the broker stores only their SHA-256.
 */

/** `bytes` random bytes as base64url without padding. */
export function randomBase64Url(bytes: number): string {
	return base64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** `bytes` random bytes as lowercase hex. */
export function randomHex(bytes: number): string {
	return toHex(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** SHA-256 of the UTF-8 text, as lowercase hex. */
export async function sha256Hex(text: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return toHex(new Uint8Array(digest));
}

/** SHA-256 of the UTF-8 text, as base64url (for PKCE's S256 challenge). */
export async function sha256Base64Url(text: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return base64Url(new Uint8Array(digest));
}

/** Compares two strings without leaking where they differ. */
export function constantTimeEqual(a: string, b: string): boolean {
	const enc = new TextEncoder();
	const left = enc.encode(a);
	const right = enc.encode(b);
	// timingSafeEqual needs equal lengths; compare the left with itself so the
	// time taken doesn't depend on where a short guess stops.
	if (left.byteLength !== right.byteLength) {
		crypto.subtle.timingSafeEqual(left, left);
		return false;
	}
	return crypto.subtle.timingSafeEqual(left, right);
}

/** A random integer in [0, bound), without modulo bias. */
export function randomIndex(bound: number): number {
	if (!Number.isInteger(bound) || bound <= 0 || bound > 256) {
		throw new RangeError("randomIndex: bound must be an integer from 1 to 256");
	}
	const limit = 256 - (256 % bound);
	const buf = new Uint8Array(1);
	for (;;) {
		crypto.getRandomValues(buf);
		const value = buf[0] as number;
		if (value < limit) return value % bound;
	}
}

function toHex(bytes: Uint8Array): string {
	let out = "";
	for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
	return out;
}

function base64Url(bytes: Uint8Array): string {
	let bin = "";
	for (const byte of bytes) bin += String.fromCharCode(byte);
	return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
