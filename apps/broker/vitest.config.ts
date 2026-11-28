import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
	plugins: [
		cloudflareTest(async () => {
			const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
			return {
				wrangler: { configPath: "./wrangler.jsonc" },
				miniflare: {
					// Test-only binding so test/apply-migrations.ts can apply them.
					bindings: {
						TEST_MIGRATIONS: migrations,
						// Test-only values; the real ones are Worker secrets. Tests that
						// reach GitHub pass a generated key and a fake GitHub instead.
						GH_WEBHOOK_SECRET: "test-webhook-secret",
						GH_APP_KEY: "test-only: not a key",
						GH_APP_CLIENT_ID: "Iv23liTESTCLIENT01",
						GH_APP_CLIENT_SECRET: "test-client-secret",
					},
				},
			};
		}),
	],
	test: {
		setupFiles: ["./test/apply-migrations.ts"],
	},
});
