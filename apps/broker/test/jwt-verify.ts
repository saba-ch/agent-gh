import { fromBase64Url } from "./keys.ts";

/** Test-side JWT decode and RS256 verify, independent of src/github/jwt.ts. */

export interface DecodedJwt {
	header: Record<string, unknown>;
	claims: { iat: number; exp: number; iss: string } & Record<string, unknown>;
}

export function decodeJwt(jwt: string): DecodedJwt {
	const [header, claims] = jwt.split(".");
	if (header === undefined || claims === undefined) throw new Error("not a JWT");
	const json = (part: string) => JSON.parse(new TextDecoder().decode(fromBase64Url(part)));
	return { header: json(header), claims: json(claims) };
}

export async function verifyJwt(jwt: string, publicKey: CryptoKey): Promise<boolean> {
	const parts = jwt.split(".");
	if (parts.length !== 3) return false;
	const [header = "", claims = "", signature = ""] = parts;
	return crypto.subtle.verify(
		{ name: "RSASSA-PKCS1-v1_5" },
		publicKey,
		fromBase64Url(signature),
		new TextEncoder().encode(`${header}.${claims}`),
	);
}
