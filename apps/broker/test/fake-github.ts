import { type Permissions, permissionsCover } from "@agent-gh/shared";
import { decodeJwt, verifyJwt } from "./jwt-verify.ts";

/**
 * A fake of the GitHub REST endpoints the broker calls, for tests. It behaves
 * like GitHub where agent-gh depends on it: it checks the App JWT against the
 * App's public key, knows which installations exist and which repos and
 * permissions each was granted, and answers 401, 404 or 422 as GitHub does.
 *
 * Pass `fake.fetch` as a GitHubClient's fetch. Every request is recorded in
 * `fake.requests` so tests can assert exactly what was sent.
 */

export interface FakeInstallation {
	id: number;
	repos: { id: number; fullName: string }[];
	/** What the installation was granted; tokens can't exceed it. */
	permissions: Permissions;
	/** Defaults to an Organization named after the first repo's owner. */
	account?: { login: string; type: string };
	/** A suspended installation can't mint tokens (GitHub answers 403). */
	suspended?: boolean;
}

export interface RecordedRequest {
	method: string;
	url: URL;
	headers: Headers;
	body: unknown;
}

export interface FakeGitHubOptions {
	clientId: string;
	/** The App's client secret, for the OAuth endpoints. */
	clientSecret?: string;
	publicKey: CryptoKey;
	installations: FakeInstallation[];
	/** Fake clock in milliseconds, for JWT checks and token expiry. */
	now?: () => number;
}

type Override = (req: RecordedRequest) => Response | Promise<Response>;

export class FakeGitHub {
	readonly requests: RecordedRequest[] = [];
	readonly #options: FakeGitHubOptions;
	#override: Override | undefined;
	#minted = 0;
	/** Tokens minted and not revoked. */
	readonly liveTokens = new Set<string>();

	constructor(options: FakeGitHubOptions) {
		this.#options = options;
	}

	/** Answers the next requests with this handler instead of the fake's logic. */
	respondWith(handler: Override): void {
		this.#override = handler;
	}

	readonly fetch: typeof fetch = async (input, init) => {
		const request = new Request(input, init);
		const text = await request.text();
		const recorded: RecordedRequest = {
			method: request.method,
			url: new URL(request.url),
			headers: request.headers,
			body: text ? JSON.parse(text) : undefined,
		};
		this.requests.push(recorded);
		if (this.#override) return this.#override(recorded);
		return this.#handle(recorded);
	};

	async #handle(req: RecordedRequest): Promise<Response> {
		const path = req.url.pathname.replace(/^\/api\/v3(?=\/)/, "");
		const mint = path.match(/^\/app\/installations\/(\d+)\/access_tokens$/);
		if (req.method === "POST" && mint) {
			const denied = await this.#checkAppJwt(req);
			if (denied) return denied;
			return this.#mint(Number(mint[1]), req);
		}
		const repoInstallation = path.match(/^\/repos\/([^/]+)\/([^/]+)\/installation$/);
		if (req.method === "GET" && repoInstallation) {
			const denied = await this.#checkAppJwt(req);
			if (denied) return denied;
			const fullName = `${decodeURIComponent(repoInstallation[1] ?? "")}/${decodeURIComponent(repoInstallation[2] ?? "")}`;
			return this.#repoInstallation(fullName);
		}
		if (req.method === "DELETE" && path === "/installation/token") {
			const auth = req.headers.get("authorization") ?? "";
			const token = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length) : "";
			if (!this.liveTokens.delete(token)) return json(401, { message: "Bad credentials" });
			return new Response(null, { status: 204 });
		}
		return json(404, { message: "Not Found" });
	}

	#repoInstallation(fullName: string): Response {
		const wanted = fullName.toLowerCase();
		const installation = this.#options.installations.find((i) =>
			i.repos.some((r) => r.fullName.toLowerCase() === wanted),
		);
		if (!installation) return json(404, { message: "Not Found" });
		const account = accountOf(installation);
		return json(200, {
			id: installation.id,
			client_id: this.#options.clientId,
			account: { login: account.login, id: 1000 + installation.id, type: account.type },
			repository_selection: "selected",
			access_tokens_url: `https://api.github.com/app/installations/${installation.id}/access_tokens`,
			app_slug: "agent-gh",
			suspended_by: null,
			suspended_at: installation.suspended ? "2026-11-28T12:00:00Z" : null,
		});
	}

	async #checkAppJwt(req: RecordedRequest): Promise<Response | undefined> {
		const auth = req.headers.get("authorization") ?? "";
		const jwt = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length) : "";
		const unauthorized = json(401, {
			message: "A JSON web token could not be decoded",
			documentation_url: "https://docs.github.com/rest",
		});
		if (!jwt || !(await verifyJwt(jwt, this.#options.publicKey).catch(() => false))) {
			return unauthorized;
		}
		const { claims } = decodeJwt(jwt);
		const nowS = Math.floor(this.#now() / 1000);
		if (claims.iss !== this.#options.clientId) return unauthorized;
		if (claims.exp - claims.iat > 600 || claims.exp <= nowS || claims.iat > nowS + 60) {
			return json(401, {
				message: "'Expiration time' claim ('exp') is too far in the future",
			});
		}
		return undefined;
	}

	#mint(installationId: number, req: RecordedRequest): Response {
		const installation = this.#options.installations.find((i) => i.id === installationId);
		if (!installation) return json(404, { message: "Not Found" });
		if (installation.suspended) {
			return json(403, { message: "This installation has been suspended" });
		}

		const body = (req.body ?? {}) as {
			repository_ids?: unknown;
			repositories?: unknown;
			permissions?: Record<string, string>;
		};
		let repos = installation.repos;
		let selection = "all";
		if (body.repositories !== undefined) {
			// Repo names without the owner, as GitHub takes them.
			const names = body.repositories;
			if (!Array.isArray(names) || names.some((n) => typeof n !== "string")) {
				return json(422, { message: "Invalid request." });
			}
			const wanted = installation.repos.filter((r) =>
				names.some((n) => r.fullName.split("/")[1]?.toLowerCase() === String(n).toLowerCase()),
			);
			if (wanted.length !== names.length) {
				return json(422, {
					message: "There is at least one repository that does not exist or is not accessible.",
				});
			}
			repos = wanted;
			selection = "selected";
		}
		if (body.repository_ids !== undefined) {
			const ids = body.repository_ids;
			if (!Array.isArray(ids) || ids.some((id) => typeof id !== "number")) {
				return json(422, { message: "Invalid request." });
			}
			const wanted = installation.repos.filter((r) => ids.includes(r.id));
			if (wanted.length !== ids.length) {
				return json(422, {
					message: "There is at least one repository that does not exist or is not accessible.",
				});
			}
			repos = wanted;
			selection = "selected";
		}

		const permissions = body.permissions ?? installation.permissions;
		if (!permissionsCover(installation.permissions, permissions)) {
			return json(422, {
				message: "The permissions requested are not granted to this installation.",
			});
		}

		this.#minted += 1;
		const token = `ghs_fake${String(this.#minted).padStart(32, "0")}`;
		this.liveTokens.add(token);
		return json(201, {
			token,
			expires_at: new Date(this.#now() + 3600_000).toISOString().replace(/\.\d{3}Z$/, "Z"),
			permissions,
			repository_selection: selection,
			repositories: repos.map((r) => ({ id: r.id, full_name: r.fullName })),
		});
	}

	#now(): number {
		return this.#options.now?.() ?? Date.now();
	}
}

function accountOf(installation: FakeInstallation): { login: string; type: string } {
	return (
		installation.account ?? {
			login: installation.repos[0]?.fullName.split("/")[0] ?? "acme",
			type: "Organization",
		}
	);
}

export function json(status: number, body: unknown, headers: Record<string, string> = {}) {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			"content-type": "application/json",
			"x-github-request-id": "FAKE:REQ:1",
			...headers,
		},
	});
}
