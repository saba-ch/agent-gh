import { beforeAll, describe, expect, it } from "vitest";
import { importAppKey } from "../src/github/app-key.ts";
import { signAppJwt } from "../src/github/jwt.ts";
import { decodeJwt, verifyJwt } from "./jwt-verify.ts";
import { generateTestKeyPair, type TestKeyPair } from "./keys.ts";

const CLIENT_ID = "Iv23liTESTCLIENT01";
// 2026-11-28T12:00:00.250Z, with milliseconds to check they are floored.
const NOW_MS = Date.UTC(2026, 10, 28, 12, 0, 0, 250);
const NOW_S = Math.floor(NOW_MS / 1000);

let keys: TestKeyPair;
let appKey: CryptoKey;

beforeAll(async () => {
	keys = await generateTestKeyPair();
	appKey = await importAppKey(keys.pkcs1Pem);
});

describe("signAppJwt", () => {
	it("makes an RS256 JWT that verifies with the App's public key", async () => {
		const jwt = await signAppJwt({ key: appKey, clientId: CLIENT_ID, now: NOW_MS });
		expect(jwt.split(".")).toHaveLength(3);
		expect(jwt).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
		expect(await verifyJwt(jwt, keys.publicKey)).toBe(true);
	});

	it("uses the header and claims GitHub asks for", async () => {
		const jwt = await signAppJwt({ key: appKey, clientId: CLIENT_ID, now: NOW_MS });
		const { header, claims } = decodeJwt(jwt);
		expect(header).toEqual({ alg: "RS256", typ: "JWT" });
		expect(claims).toEqual({ iat: NOW_S - 60, exp: NOW_S + 540, iss: CLIENT_ID });
	});

	it("stays inside GitHub's 10-minute limit", async () => {
		const jwt = await signAppJwt({ key: appKey, clientId: CLIENT_ID, now: NOW_MS });
		const { claims } = decodeJwt(jwt);
		expect(claims.exp - NOW_S).toBeLessThanOrEqual(600);
		expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
		expect(claims.iat).toBeLessThan(NOW_S);
	});

	it("defaults to the current time", async () => {
		const before = Math.floor(Date.now() / 1000);
		const { claims } = decodeJwt(await signAppJwt({ key: appKey, clientId: CLIENT_ID }));
		const after = Math.floor(Date.now() / 1000);
		expect(claims.iat).toBeGreaterThanOrEqual(before - 60);
		expect(claims.iat).toBeLessThanOrEqual(after - 60);
		expect(claims.exp - claims.iat).toBe(600);
	});

	it("doesn't verify with another key", async () => {
		const other = await generateTestKeyPair();
		const jwt = await signAppJwt({ key: appKey, clientId: CLIENT_ID, now: NOW_MS });
		expect(await verifyJwt(jwt, other.publicKey)).toBe(false);
	});

	it("refuses a missing or odd client ID", async () => {
		for (const clientId of ["", " ", "Iv1.abc def", "a\nb", 'x"y']) {
			await expect(signAppJwt({ key: appKey, clientId, now: NOW_MS })).rejects.toThrow(TypeError);
		}
		await expect(
			signAppJwt({ key: appKey, clientId: undefined as unknown as string }),
		).rejects.toThrow(TypeError);
	});

	it("refuses a time that isn't a number", async () => {
		await expect(signAppJwt({ key: appKey, clientId: CLIENT_ID, now: Number.NaN })).rejects.toThrow(
			TypeError,
		);
	});
});
