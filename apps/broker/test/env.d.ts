import type { D1Migration } from "cloudflare:test";

declare global {
	namespace Cloudflare {
		interface Env {
			// Test-only binding filled by vitest.config.ts from migrations/.
			TEST_MIGRATIONS: D1Migration[];
		}
	}
}
