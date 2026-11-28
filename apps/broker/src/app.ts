import { Hono } from "hono";
import { type BrokerDeps, ConfigError } from "./config.ts";
import { deviceCodeHandler, deviceTokenHandler } from "./device/routes.ts";
import { logoutHandler, tokenHandler } from "./token/routes.ts";
import { registerApprovalRoutes } from "./web/approval.ts";
import { handleGitHubWebhook } from "./webhooks/route.ts";

export type AppEnv = { Bindings: Env };

/**
 * Builds the broker's Hono app. `deps` swaps the fetch used to reach GitHub,
 * the clock, the rate limiters and the policy, for tests; production uses
 * the defaults.
 */
export function createApp(deps: BrokerDeps = {}) {
	const app = new Hono<AppEnv>();

	// Liveness plus a round trip to D1, so a missing or broken binding shows up.
	app.get("/healthz", async (c) => {
		try {
			await c.env.DB.prepare("SELECT 1").first();
			return c.json({ ok: true, db: true });
		} catch (err) {
			console.error("healthz: D1 query failed", err);
			return c.json({ ok: false, db: false }, 503);
		}
	});

	app.post("/webhooks/github", handleGitHubWebhook);

	app.post("/device/code", deviceCodeHandler(deps));
	app.post("/device/token", deviceTokenHandler(deps));
	registerApprovalRoutes(app, deps);

	app.post("/token", tokenHandler(deps));
	app.delete("/session", logoutHandler(deps));

	app.notFound((c) => c.json({ error: "not_found" }, 404));

	app.onError((err, c) => {
		if (err instanceof ConfigError) {
			console.error("broker is misconfigured:", err.message);
			return c.json({ error: "server_misconfigured" }, 500);
		}
		console.error("unhandled error", err);
		return c.json({ error: "internal_error" }, 500);
	});

	return app;
}
