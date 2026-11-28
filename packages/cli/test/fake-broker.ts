import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { json } from "./helpers.ts";

/**
 * A stand-in broker (and GitHub's token revoke endpoint) for CLI tests. It
 * speaks the same API as apps/broker; the real broker runs in the manual
 * check with wrangler dev.
 */
export class FakeBroker {
	repo = "acme/docs";
	role = "contributor";
	sessionToken = `agh_${"S".repeat(43)}`;
	/** Polls answered authorization_pending before the approval. */
	pendingPolls = 1;
	/** Overrides the next replies to POST /token, in order. */
	tokenReplies: Array<() => Response> = [];
	mints = 0;
	tokenLifetimeMs = 60 * 60 * 1000;
	now: () => number = Date.now;
	liveTokens = new Set<string>();
	sessionEnded = false;
	calls: string[] = [];
	#server: Server | null = null;
	url = "";

	fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const req = new Request(input, init);
		const path = new URL(req.url).pathname;
		this.calls.push(`${req.method} ${path}`);
		const auth = req.headers.get("authorization") ?? "";
		if (req.method === "POST" && path === "/device/code") {
			const body = (await req.json()) as Record<string, string>;
			this.calls.push(`device/code ${JSON.stringify(body)}`);
			return json(200, {
				device_code: "dc1",
				user_code: "BCDF-GHJK",
				verification_uri: `${this.url || "https://broker.test"}/device`,
				verification_uri_complete: `${this.url || "https://broker.test"}/device?user_code=BCDF-GHJK`,
				expires_in: 600,
				interval: 5,
			});
		}
		if (req.method === "POST" && path === "/device/token") {
			const form = new URLSearchParams(await req.text());
			if (
				form.get("grant_type") !== "urn:ietf:params:oauth:grant-type:device_code" ||
				form.get("device_code") !== "dc1"
			) {
				return json(400, { error: "invalid_grant" });
			}
			if (this.pendingPolls-- > 0) return json(400, { error: "authorization_pending" });
			return json(200, {
				access_token: this.sessionToken,
				token_type: "Bearer",
				expires_in: 8 * 3600,
				session_id: "sess-1",
				repo: this.repo,
				role: this.role,
				approver: "octocat",
			});
		}
		if (req.method === "POST" && path === "/token") {
			if (auth !== `Bearer ${this.sessionToken}`) return json(401, { error: "invalid_token" });
			const override = this.tokenReplies.shift();
			if (override) return override();
			if (this.sessionEnded)
				return json(401, {
					error: "session_revoked",
					error_description: "This session was revoked (logout).",
				});
			this.mints++;
			const token = `ghs_fake${this.mints}`;
			this.liveTokens.add(token);
			return json(200, {
				token,
				expires_at: new Date(this.now() + this.tokenLifetimeMs)
					.toISOString()
					.replace(/\.\d{3}Z$/, "Z"),
				repo: this.repo,
				role: this.role,
				permissions: { contents: "write" },
				session_id: "sess-1",
				session_expires_at: new Date(this.now() + 8 * 3600 * 1000)
					.toISOString()
					.replace(/\.\d{3}Z$/, "Z"),
			});
		}
		if (req.method === "DELETE" && path === "/session") {
			if (auth !== `Bearer ${this.sessionToken}`) return json(401, { error: "invalid_token" });
			this.sessionEnded = true;
			return new Response(null, { status: 204 });
		}
		if (req.method === "DELETE" && path === "/installation/token") {
			const token = auth.replace(/^Bearer /, "");
			if (!this.liveTokens.delete(token)) return json(401, { message: "Bad credentials" });
			return new Response(null, { status: 204 });
		}
		return json(404, { error: "not_found" });
	};

	/** Serves this fake over HTTP on 127.0.0.1, for CLI processes git and the shim start. */
	async listen(): Promise<string> {
		this.#server = createServer(async (req, res) => {
			const chunks: Buffer[] = [];
			for await (const c of req) chunks.push(c as Buffer);
			const headers = new Headers();
			for (const [k, v] of Object.entries(req.headers))
				if (typeof v === "string") headers.set(k, v);
			const body = chunks.length ? Buffer.concat(chunks) : undefined;
			const reply = await this.fetch(`http://127.0.0.1${req.url}`, {
				method: req.method ?? "GET",
				headers,
				...(body ? { body } : {}),
			});
			res.writeHead(reply.status, Object.fromEntries(reply.headers));
			res.end(Buffer.from(await reply.arrayBuffer()));
		});
		await new Promise<void>((resolve) => this.#server?.listen(0, "127.0.0.1", resolve));
		this.url = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
		return this.url;
	}

	async close(): Promise<void> {
		await new Promise<void>((resolve) =>
			this.#server ? this.#server.close(() => resolve()) : resolve(),
		);
	}
}
