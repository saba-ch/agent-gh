/**
 * Loads the GitHub App private key for signing App JWTs.
 *
 * GitHub hands out keys as PKCS#1 PEM ("BEGIN RSA PRIVATE KEY"), but Web
 * Crypto only imports PKCS#8. We wrap PKCS#1 in the fixed PKCS#8 envelope in
 * code, so self-hosters paste the key exactly as GitHub gave it. PKCS#8 PEM
 * ("BEGIN PRIVATE KEY") is accepted too.
 *
 * The key is imported non-extractable and for signing only. Errors never
 * include any of the key material.
 */

export type AppKeyErrorCode =
	| "malformed_pem"
	| "encrypted_key"
	| "unsupported_key_type"
	| "invalid_key"
	| "weak_key";

export class AppKeyError extends Error {
	override readonly name = "AppKeyError";
	readonly code: AppKeyErrorCode;

	constructor(code: AppKeyErrorCode, message: string) {
		super(message);
		this.code = code;
	}
}

/** RS256 as GitHub expects for App JWTs. */
export const APP_JWT_ALGORITHM = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;

/** GitHub generates 2048-bit keys; anything smaller is refused. */
const MIN_MODULUS_BITS = 2048;

/**
 * Parses a PEM private key (PKCS#1 or PKCS#8) and imports it as a
 * non-extractable RS256 signing key.
 */
export async function importAppKey(pem: string): Promise<CryptoKey> {
	const { label, der } = parsePem(pem);

	let pkcs8: Uint8Array<ArrayBuffer>;
	if (label === "RSA PRIVATE KEY") {
		pkcs8 = wrapPkcs1InPkcs8(der);
	} else if (label === "PRIVATE KEY") {
		pkcs8 = der;
	} else if (label === "ENCRYPTED PRIVATE KEY") {
		throw new AppKeyError(
			"encrypted_key",
			"The App key is encrypted. Use the unencrypted key GitHub downloads.",
		);
	} else {
		throw new AppKeyError(
			"unsupported_key_type",
			`Expected an RSA private key PEM, got "BEGIN ${label}".`,
		);
	}

	let key: CryptoKey;
	try {
		key = await crypto.subtle.importKey("pkcs8", pkcs8, APP_JWT_ALGORITHM, false, ["sign"]);
	} catch {
		throw new AppKeyError("invalid_key", "The App key could not be imported as an RSA key.");
	}

	const bits = (key.algorithm as { modulusLength?: unknown }).modulusLength;
	if (typeof bits !== "number" || bits < MIN_MODULUS_BITS) {
		throw new AppKeyError(
			"weak_key",
			`The App key must be at least ${MIN_MODULUS_BITS} bits, got ${String(bits)}.`,
		);
	}
	return key;
}

const PEM_BLOCK = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END ([A-Z0-9 ]+)-----/g;

function parsePem(input: string): { label: string; der: Uint8Array<ArrayBuffer> } {
	// Secrets pasted into env vars often arrive with literal "\n" sequences or
	// Windows line endings; normalise both.
	const text = input.replace(/\\n/g, "\n").replace(/\r/g, "").trim();

	const blocks = [...text.matchAll(PEM_BLOCK)];
	if (blocks.length !== 1) {
		throw new AppKeyError(
			"malformed_pem",
			blocks.length === 0
				? "The App key is not a PEM block."
				: "The App key must hold exactly one PEM block.",
		);
	}
	const [, label = "", rawBody = "", endLabel] = blocks[0] as RegExpMatchArray;
	if (label !== endLabel) {
		throw new AppKeyError("malformed_pem", "The App key's BEGIN and END lines don't match.");
	}

	// OpenSSL's legacy encrypted PKCS#1 keeps the payload under these headers.
	if (/^Proc-Type:\s*4,ENCRYPTED/m.test(rawBody)) {
		throw new AppKeyError(
			"encrypted_key",
			"The App key is encrypted. Use the unencrypted key GitHub downloads.",
		);
	}

	const body = rawBody.replace(/\s+/g, "");
	if (body.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(body) || body.length % 4 !== 0) {
		throw new AppKeyError("malformed_pem", "The App key's PEM body is not valid base64.");
	}
	return { label, der: base64ToBytes(body) };
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
	const bin = atob(b64);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

/** DER length octets for a definite length. */
function derLength(length: number): Uint8Array<ArrayBuffer> {
	if (length < 0x80) return Uint8Array.of(length);
	const bytes: number[] = [];
	for (let n = length; n > 0; n = Math.floor(n / 256)) bytes.unshift(n & 0xff);
	return Uint8Array.of(0x80 | bytes.length, ...bytes);
}

function derTlv(tag: number, value: Uint8Array): Uint8Array<ArrayBuffer> {
	const len = derLength(value.length);
	const out = new Uint8Array(1 + len.length + value.length);
	out[0] = tag;
	out.set(len, 1);
	out.set(value, 1 + len.length);
	return out;
}

/**
 * The fixed start of a PKCS#8 PrivateKeyInfo for RSA: version 0 and the
 * AlgorithmIdentifier for rsaEncryption (OID 1.2.840.113549.1.1.1, NULL
 * parameters), as in RFC 5208 and RFC 8017.
 */
// biome-ignore format: DER bytes read better grouped by field.
const PKCS8_RSA_PREFIX = Uint8Array.of(
	0x02, 0x01, 0x00, // INTEGER 0
	0x30, 0x0d, // SEQUENCE (AlgorithmIdentifier)
	0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, // OID rsaEncryption
	0x05, 0x00, // NULL
);

/**
 * Wraps a PKCS#1 RSAPrivateKey (DER) in a PKCS#8 PrivateKeyInfo:
 * SEQUENCE { INTEGER 0, AlgorithmIdentifier, OCTET STRING { RSAPrivateKey } }.
 */
export function wrapPkcs1InPkcs8(pkcs1: Uint8Array): Uint8Array<ArrayBuffer> {
	// An RSAPrivateKey is itself a DER SEQUENCE; anything else isn't PKCS#1.
	if (pkcs1.length < 2 || pkcs1[0] !== 0x30) {
		throw new AppKeyError("invalid_key", "The App key is not a PKCS#1 RSA private key.");
	}
	const octetString = derTlv(0x04, pkcs1);
	const inner = new Uint8Array(PKCS8_RSA_PREFIX.length + octetString.length);
	inner.set(PKCS8_RSA_PREFIX, 0);
	inner.set(octetString, PKCS8_RSA_PREFIX.length);
	return derTlv(0x30, inner);
}
