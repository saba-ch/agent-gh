/**
 * GitHub webhook signature check.
 *
 * GitHub signs each delivery with HMAC SHA-256 over the raw request body,
 * keyed with the App's webhook secret, and sends the hex digest as
 * `X-Hub-Signature-256: sha256=<64 hex chars>`. The compare must be constant
 * time; `crypto.subtle.verify` does that, so the digest is never compared with
 * `===` here.
 */

const PREFIX = "sha256=";
const HEX_DIGEST = /^[0-9a-f]{64}$/i;

/**
 * True only when `signatureHeader` is a well-formed `sha256=` signature of
 * `body` under `secret`. A missing or malformed header is false, never an
 * exception. An empty secret throws: a broker without a webhook secret must
 * not be able to accept anything.
 */
export async function verifyWebhookSignature(
	secret: string,
	body: ArrayBuffer | Uint8Array,
	signatureHeader: string | null | undefined,
): Promise<boolean> {
	if (!secret) throw new Error("verifyWebhookSignature: the webhook secret is empty");
	if (!signatureHeader?.startsWith(PREFIX)) return false;
	const hex = signatureHeader.slice(PREFIX.length);
	if (!HEX_DIGEST.test(hex)) return false;

	const key = await importHmacKey(secret, ["verify"]);
	return crypto.subtle.verify("HMAC", key, hexToBytes(hex), toBytes(body));
}

/** Signs `body` the way GitHub does. Used by tests and local tooling. */
export async function signWebhookBody(
	secret: string,
	body: ArrayBuffer | Uint8Array | string,
): Promise<string> {
	const key = await importHmacKey(secret, ["sign"]);
	const bytes = typeof body === "string" ? new TextEncoder().encode(body) : toBytes(body);
	const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes));
	return PREFIX + [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function importHmacKey(secret: string, usages: ("sign" | "verify")[]): Promise<CryptoKey> {
	return crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		usages,
	);
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(hex.length / 2);
	for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	return out;
}

function toBytes(body: ArrayBuffer | Uint8Array): Uint8Array<ArrayBuffer> {
	return body instanceof Uint8Array ? new Uint8Array(body) : new Uint8Array(body);
}
