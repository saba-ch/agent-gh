import { beforeAll, describe, expect, it } from "vitest";
import { AppKeyError, importAppKey, wrapPkcs1InPkcs8 } from "../src/github/app-key.ts";
import { generateTestKeyPair, signsFor, type TestKeyPair, toPem } from "./keys.ts";

let keys: TestKeyPair;

beforeAll(async () => {
	keys = await generateTestKeyPair();
});

async function expectKeyError(pem: string, code: AppKeyError["code"]) {
	const err = await importAppKey(pem).catch((e: unknown) => e);
	expect(err).toBeInstanceOf(AppKeyError);
	expect((err as AppKeyError).code).toBe(code);
	return err as AppKeyError;
}

describe("importAppKey", () => {
	it("loads the PKCS#1 PEM GitHub hands out", async () => {
		expect(keys.pkcs1Pem).toContain("-----BEGIN RSA PRIVATE KEY-----");
		const key = await importAppKey(keys.pkcs1Pem);
		expect(await signsFor(key, keys.publicKey)).toBe(true);
	});

	it("loads a PKCS#8 PEM", async () => {
		expect(keys.pkcs8Pem).toContain("-----BEGIN PRIVATE KEY-----");
		const key = await importAppKey(keys.pkcs8Pem);
		expect(await signsFor(key, keys.publicKey)).toBe(true);
	});

	it("wraps PKCS#1 into the same PKCS#8 bytes Web Crypto exports", async () => {
		const exported = new Uint8Array(
			(await crypto.subtle.exportKey("pkcs8", keys.privateKey)) as ArrayBuffer,
		);
		const pkcs1 = pemBody(keys.pkcs1Pem);
		expect(wrapPkcs1InPkcs8(pkcs1)).toEqual(exported);
	});

	it("imports the key non-extractable and for signing only", async () => {
		const key = await importAppKey(keys.pkcs1Pem);
		expect(key.extractable).toBe(false);
		expect(key.type).toBe("private");
		expect(key.usages).toEqual(["sign"]);
		expect(key.algorithm).toMatchObject({
			name: "RSASSA-PKCS1-v1_5",
			hash: { name: "SHA-256" },
			modulusLength: 2048,
		});
		await expect(crypto.subtle.exportKey("pkcs8", key)).rejects.toThrow();
		await expect(crypto.subtle.exportKey("jwk", key)).rejects.toThrow();
	});

	it("doesn't load a key that belongs to a different pair", async () => {
		const other = await generateTestKeyPair();
		const key = await importAppKey(other.pkcs1Pem);
		expect(await signsFor(key, keys.publicKey)).toBe(false);
	});

	it.each([
		["literal \\n sequences, as in a one-line env var", (p: string) => p.replace(/\n/g, "\\n")],
		["Windows line endings", (p: string) => p.replace(/\n/g, "\r\n")],
		["surrounding whitespace", (p: string) => `\n\n   ${p}   \n`],
		["the base64 on one line", (p: string) => oneLineBody(p)],
	])("tolerates %s", async (_name, mangle) => {
		for (const pem of [keys.pkcs1Pem, keys.pkcs8Pem]) {
			const key = await importAppKey(mangle(pem));
			expect(await signsFor(key, keys.publicKey)).toBe(true);
		}
	});

	it("refuses things that aren't a PEM block", async () => {
		await expectKeyError("", "malformed_pem");
		await expectKeyError("not a key", "malformed_pem");
		await expectKeyError(
			keys.pkcs1Pem.replace("-----END RSA PRIVATE KEY-----", ""),
			"malformed_pem",
		);
	});

	it("refuses two PEM blocks", async () => {
		await expectKeyError(`${keys.pkcs1Pem}${keys.pkcs8Pem}`, "malformed_pem");
	});

	it("refuses mismatched BEGIN and END labels", async () => {
		const pem = keys.pkcs1Pem.replace("END RSA PRIVATE KEY", "END PRIVATE KEY");
		await expectKeyError(pem, "malformed_pem");
	});

	it("refuses a body that isn't base64", async () => {
		await expectKeyError(keys.pkcs1Pem.replace(/\n(.)/, "\n!$1"), "malformed_pem");
		await expectKeyError(
			"-----BEGIN RSA PRIVATE KEY-----\n-----END RSA PRIVATE KEY-----",
			"malformed_pem",
		);
	});

	it("refuses encrypted keys in both PEM styles", async () => {
		await expectKeyError(
			toPem("ENCRYPTED PRIVATE KEY", Uint8Array.of(0x30, 0x00)),
			"encrypted_key",
		);
		const legacy =
			"-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,00\n\nAAAA\n-----END RSA PRIVATE KEY-----";
		await expectKeyError(legacy, "encrypted_key");
	});

	it("refuses public keys and other key types", async () => {
		const spki = new Uint8Array(
			(await crypto.subtle.exportKey("spki", keys.publicKey)) as ArrayBuffer,
		);
		await expectKeyError(toPem("PUBLIC KEY", spki), "unsupported_key_type");
		await expectKeyError(
			toPem("EC PRIVATE KEY", Uint8Array.of(0x30, 0x00)),
			"unsupported_key_type",
		);
	});

	it("refuses bytes that aren't an RSA key", async () => {
		await expectKeyError(toPem("RSA PRIVATE KEY", Uint8Array.of(1, 2, 3, 4)), "invalid_key");
		await expectKeyError(
			toPem("RSA PRIVATE KEY", Uint8Array.of(0x30, 0x03, 2, 1, 0)),
			"invalid_key",
		);
		await expectKeyError(toPem("PRIVATE KEY", Uint8Array.of(0x30, 0x03, 2, 1, 0)), "invalid_key");
	});

	it("refuses keys under 2048 bits", async () => {
		const small = await generateTestKeyPair(1024);
		await expectKeyError(small.pkcs1Pem, "weak_key");
	});

	it("never puts key material in an error message", async () => {
		const body = oneLineBody(keys.pkcs1Pem).split("\n")[1] ?? "";
		// Corrupt the key's DER so the import fails after the PEM parses.
		const broken = keys.pkcs1Pem.replace(body.slice(0, 8), "AAAAAAAA");
		const err = await expectKeyError(broken, "invalid_key");
		for (let i = 0; i + 16 <= body.length; i += 16) {
			expect(err.message).not.toContain(body.slice(i, i + 16));
		}
		expect(String(err.stack)).not.toContain(body.slice(64, 96));
	});
});

function pemBody(pem: string): Uint8Array {
	const b64 = pem.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "");
	return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

function oneLineBody(pem: string): string {
	const lines = pem.trim().split("\n");
	return [lines[0], lines.slice(1, -1).join(""), lines.at(-1)].join("\n");
}
