import type { Context } from "hono";
import type { AppEnv } from "../app.ts";
import { type BrokerDeps, clockFrom } from "../config.ts";
import { planWebhook } from "./events.ts";
import { verifyWebhookSignature } from "./signature.ts";

/**
 * POST /webhooks/github
 *
 * 1. The body must be signed with the webhook secret (X-Hub-Signature-256), or
 *    the answer is 401 and nothing is read from it.
 * 2. Events the broker doesn't handle get 204 and leave no trace.
 * 3. A handled event's writes and its X-GitHub-Delivery id go into D1 in one
 *    batch, which is one transaction. A delivery id already recorded means a
 *    redelivery or a replay: 200 with `duplicate: true` and no writes.
 */

// GitHub delivery ids are GUIDs; allow any short token-like value.
const DELIVERY_ID = /^[A-Za-z0-9-]{1,100}$/;
const EVENT_NAME = /^[a-z_]{1,64}$/;
// GitHub caps webhook payloads at 25 MB.
const MAX_BODY_BYTES = 25 * 1024 * 1024;

/** The handler, on `deps`'s clock so tests and the other routes agree on "now". */
export function webhookHandler(deps: BrokerDeps = {}) {
	const clock = clockFrom(deps);
	return (c: Context<AppEnv>) => handleGitHubWebhook(c, clock.s());
}

async function handleGitHubWebhook(c: Context<AppEnv>, now: number): Promise<Response> {
	const secret = c.env.GH_WEBHOOK_SECRET;
	if (!secret) {
		// Fail closed: without a secret no delivery can be trusted.
		console.error("webhook: GH_WEBHOOK_SECRET is not set; refusing the delivery");
		return c.json({ error: "webhook_secret_missing" }, 500);
	}

	const declared = Number(c.req.header("content-length") ?? "0");
	if (declared > MAX_BODY_BYTES) return c.json({ error: "payload_too_large" }, 413);
	const body = new Uint8Array(await c.req.arrayBuffer());
	if (body.byteLength > MAX_BODY_BYTES) return c.json({ error: "payload_too_large" }, 413);

	if (!(await verifyWebhookSignature(secret, body, c.req.header("x-hub-signature-256")))) {
		return c.json({ error: "bad_signature" }, 401);
	}

	const event = c.req.header("x-github-event") ?? "";
	const deliveryId = c.req.header("x-github-delivery") ?? "";
	if (!EVENT_NAME.test(event)) return c.json({ error: "bad_event_header" }, 400);
	if (!DELIVERY_ID.test(deliveryId)) return c.json({ error: "bad_delivery_header" }, 400);

	let payload: unknown;
	try {
		payload = JSON.parse(new TextDecoder().decode(body));
	} catch {
		return c.json({ error: "bad_json" }, 400);
	}

	const db = c.env.DB;
	const plan = planWebhook(event, payload, { db, deliveryId, now });
	if (plan.kind === "ignore") return c.body(null, 204);
	if (plan.kind === "invalid") {
		console.warn(`webhook ${deliveryId}: ${event} payload rejected: ${plan.problem}`);
		return c.json({ error: "bad_payload", problem: plan.problem }, 400);
	}

	const applied = await applyDelivery(
		db,
		{ deliveryId, event, action: plan.action, now },
		plan.statements,
	);
	return c.json({ ok: true, delivery_id: deliveryId, duplicate: !applied }, 200);
}

/**
 * Records the delivery and runs its writes in one transaction. Returns false,
 * having written nothing, when the delivery was already recorded.
 */
export async function applyDelivery(
	db: D1Database,
	delivery: { deliveryId: string; event: string; action: string; now: number },
	statements: D1PreparedStatement[],
): Promise<boolean> {
	const seen = await db
		.prepare("SELECT 1 FROM webhook_deliveries WHERE delivery_id = ?")
		.bind(delivery.deliveryId)
		.first();
	if (seen) return false;

	const record = db
		.prepare(
			"INSERT INTO webhook_deliveries (delivery_id, event, action, received_at) VALUES (?, ?, ?, ?)",
		)
		.bind(delivery.deliveryId, delivery.event, delivery.action, delivery.now);
	try {
		await db.batch([record, ...statements]);
		return true;
	} catch (err) {
		// Two copies of one delivery raced past the check above. The loser's
		// batch rolled back on the primary key, so its writes never happened.
		if (/UNIQUE constraint failed: webhook_deliveries\.delivery_id/.test(String(err))) {
			return false;
		}
		throw err;
	}
}
