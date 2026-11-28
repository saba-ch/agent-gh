import { env } from "cloudflare:workers";
import { ROLES } from "@agent-gh/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { appClientFromEnv, ConfigError, githubApiUrl, githubWebUrl } from "../src/config.ts";
import { FakeGitHub } from "./fake-github.ts";
import { generateTestKeyPair, type TestKeyPair } from "./keys.ts";
import { testEnv } from "./test-env.ts";

let keys: TestKeyPair;
beforeAll(async () => {
	keys = await generateTestKeyPair();
});

describe("config", () => {
	it("defaults GitHub's URLs and trims trailing slashes", () => {
		expect(githubWebUrl(env)).toBe("https://github.com");
		expect(githubApiUrl(env)).toBe("https://api.github.com");
		const local = testEnv({ GITHUB_URL: "http://localhost:8788/", GITHUB_API_URL: "" });
		expect(githubWebUrl(local)).toBe("http://localhost:8788");
		expect(githubApiUrl(local)).toBe("https://api.github.com");
	});

	it.each(["GH_APP_KEY", "GH_APP_CLIENT_ID"] as const)(
		"refuses to run without %s",
		async (name) => {
			const missing = testEnv({ GH_APP_KEY: keys.pkcs1Pem, [name]: "  " });
			await expect(appClientFromEnv(missing, {})).rejects.toBeInstanceOf(ConfigError);
		},
	);

	it("builds an App client that GitHub accepts", async () => {
		const github = new FakeGitHub({
			clientId: env.GH_APP_CLIENT_ID,
			publicKey: keys.publicKey,
			installations: [
				{ id: 1, permissions: ROLES.maintainer, repos: [{ id: 10, fullName: "acme/docs" }] },
			],
		});
		const client = await appClientFromEnv(
			testEnv({ GH_APP_KEY: keys.pkcs1Pem, GITHUB_API_URL: "https://ghe.example/api/v3" }),
			{ fetch: github.fetch },
		);
		const minted = await client.mintInstallationToken(1, 10, "read");
		expect(minted.repositoryId).toBe(10);
		expect(github.requests[0]?.url.origin).toBe("https://ghe.example");
	});
});
