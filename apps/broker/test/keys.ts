/**
 * Test-only RSA key helpers. Keys are generated per test run with Web Crypto,
 * so no private key is ever committed.
 *
 * The PKCS#1 encoder here builds an RSAPrivateKey from the JWK fields. It is
 * written independently of src/github/app-key.ts, so a test that loads its
 * output exercises the production PKCS#1 → PKCS#8 wrap against a real key.
 */

export interface TestKeyPair {
	privateKey: CryptoKey;
	publicKey: CryptoKey;
	/** "BEGIN PRIVATE KEY" PEM. */
	pkcs8Pem: string;
	/** "BEGIN RSA PRIVATE KEY" PEM, the format GitHub downloads. */
	pkcs1Pem: string;
}

const RS256 = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;

export async function generateTestKeyPair(modulusLength = 2048): Promise<TestKeyPair> {
	const pair = (await crypto.subtle.generateKey(
		{ ...RS256, modulusLength, publicExponent: Uint8Array.of(1, 0, 1) },
		true,
		["sign", "verify"],
	)) as CryptoKeyPair;
	const pkcs8 = new Uint8Array(
		(await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
	);
	const jwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
	return {
		privateKey: pair.privateKey,
		publicKey: pair.publicKey,
		pkcs8Pem: toPem("PRIVATE KEY", pkcs8),
		pkcs1Pem: toPem("RSA PRIVATE KEY", pkcs1FromJwk(jwk)),
	};
}

export function toPem(label: string, der: Uint8Array): string {
	let bin = "";
	for (const byte of der) bin += String.fromCharCode(byte);
	const lines = btoa(bin).match(/.{1,64}/g) ?? [];
	return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

/** RSAPrivateKey ::= SEQUENCE { version, n, e, d, p, q, dp, dq, qi } (RFC 8017 A.1.2). */
function pkcs1FromJwk(jwk: JsonWebKey): Uint8Array {
	const fields = [jwk.n, jwk.e, jwk.d, jwk.p, jwk.q, jwk.dp, jwk.dq, jwk.qi];
	const ints: Uint8Array[] = [Uint8Array.of(0x02, 0x01, 0x00)];
	for (const field of fields) {
		if (field === undefined) throw new Error("JWK is missing an RSA private field");
		ints.push(derInteger(fromBase64Url(field)));
	}
	return derSequence(concat(ints));
}

function derInteger(unsigned: Uint8Array): Uint8Array {
	let start = 0;
	while (start < unsigned.length - 1 && unsigned[start] === 0) start++;
	let value = unsigned.subarray(start);
	// Keep the INTEGER positive when its top bit is set.
	if ((value[0] ?? 0) & 0x80) value = concat([Uint8Array.of(0), value]);
	return concat([Uint8Array.of(0x02), derLen(value.length), value]);
}

function derSequence(body: Uint8Array): Uint8Array {
	return concat([Uint8Array.of(0x30), derLen(body.length), body]);
}

function derLen(n: number): Uint8Array {
	if (n < 128) return Uint8Array.of(n);
	if (n < 256) return Uint8Array.of(0x81, n);
	return Uint8Array.of(0x82, n >> 8, n & 0xff);
}

function concat(parts: Uint8Array[]): Uint8Array {
	const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}

export function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
	const b64 = value.replace(/-/g, "+").replace(/_/g, "/");
	const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
	const bin = atob(padded);
	return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

/** Signs and verifies a fixed message, to prove a loaded key matches a public key. */
export async function signsFor(privateKey: CryptoKey, publicKey: CryptoKey): Promise<boolean> {
	const data = new TextEncoder().encode("agent-gh key check");
	const sig = await crypto.subtle.sign(RS256, privateKey, data);
	return crypto.subtle.verify(RS256, publicKey, sig, data);
}
