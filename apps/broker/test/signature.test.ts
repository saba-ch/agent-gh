import { describe, expect, it } from "vitest";
import { signWebhookBody, verifyWebhookSignature } from "../src/webhooks/signature.ts";

const SECRET = "It's a Secret to Everybody";
const BODY = "Hello, World!";
// The worked example from GitHub's "Validating webhook deliveries" docs.
const GITHUB_DOCS_SIGNATURE =
	"sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";

const bytes = (s: string) => new TextEncoder().encode(s);

describe("verifyWebhookSignature", () => {
	it("accepts GitHub's documented example", async () => {
		expect(await verifyWebhookSignature(SECRET, bytes(BODY), GITHUB_DOCS_SIGNATURE)).toBe(true);
	});

	it("accepts the digest in upper case hex", async () => {
		const upper = `sha256=${GITHUB_DOCS_SIGNATURE.slice(7).toUpperCase()}`;
		expect(await verifyWebhookSignature(SECRET, bytes(BODY), upper)).toBe(true);
	});

	it("accepts an ArrayBuffer body", async () => {
		const buf = bytes(BODY).buffer as ArrayBuffer;
		expect(await verifyWebhookSignature(SECRET, buf, GITHUB_DOCS_SIGNATURE)).toBe(true);
	});

	it("matches what signWebhookBody produces", async () => {
		expect(await signWebhookBody(SECRET, BODY)).toBe(GITHUB_DOCS_SIGNATURE);
	});

	it("rejects a body that changed by one byte", async () => {
		expect(
			await verifyWebhookSignature(SECRET, bytes("Hello, World?"), GITHUB_DOCS_SIGNATURE),
		).toBe(false);
	});

	it("rejects the right body under another secret", async () => {
		expect(await verifyWebhookSignature("other secret", bytes(BODY), GITHUB_DOCS_SIGNATURE)).toBe(
			false,
		);
	});

	it("rejects a digest with one hex digit changed", async () => {
		const last = GITHUB_DOCS_SIGNATURE.at(-1) === "7" ? "8" : "7";
		const tampered = GITHUB_DOCS_SIGNATURE.slice(0, -1) + last;
		expect(await verifyWebhookSignature(SECRET, bytes(BODY), tampered)).toBe(false);
	});

	it.each([
		["missing", null],
		["undefined", undefined],
		["empty", ""],
		["the bare prefix", "sha256="],
		["the old SHA-1 header format", "sha1=0123456789abcdef0123456789abcdef01234567"],
		["no prefix", GITHUB_DOCS_SIGNATURE.slice(7)],
		["a short digest", GITHUB_DOCS_SIGNATURE.slice(0, -2)],
		["a long digest", `${GITHUB_DOCS_SIGNATURE}00`],
		["non-hex characters", `sha256=${"z".repeat(64)}`],
		["surrounding whitespace", ` ${GITHUB_DOCS_SIGNATURE} `],
	])("rejects a header that is %s", async (_label, header) => {
		expect(await verifyWebhookSignature(SECRET, bytes(BODY), header)).toBe(false);
	});

	it("refuses to run with an empty secret", async () => {
		await expect(verifyWebhookSignature("", bytes(BODY), GITHUB_DOCS_SIGNATURE)).rejects.toThrow(
			/secret is empty/,
		);
	});
});
