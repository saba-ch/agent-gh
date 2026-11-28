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

/** A repo role on GitHub, as `role_name` has it. */
export type FakeRepoRole = "admin" | "maintain" | "write" | "triage" | "read";

export interface FakeRepo {
	id: number;
	fullName: string;
	/** GitHub users with a role on the repo, by login. Anyone else has none. */
	collaborators?: Record<string, FakeRepoRole>;
}

export interface FakeUser {
	id: number;
	login: string;
}

export interface FakeInstallation {
	id: number;
	repos: FakeRepo[];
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
	/** GitHub users who can sign in with the App's OAuth. */
	users?: FakeUser[];
	/** Fake clock in milliseconds, for JWT checks and token expiry. */
	now?: () => number;
}

type Override = (req: RecordedRequest) => Response | Promise<Response>;

export class FakeGitHub {
	readonly requests: RecordedRequest[] = [];
	readonly #options: FakeGitHubOptions;
	#override: Override | undefined;
	#minted = 0;
	/** Installation tokens minted and not revoked. */
	readonly liveTokens = new Set<string>();
	/** Which installation and repos each installation token covers. */
	readonly #tokenScopes = new Map<string, { installationId: number; repoIds: number[] }>();
	/** OAuth codes handed out by authorize() and not yet exchanged. */
	readonly #oauthCodes = new Map<
		string,
		{ login: string; redirectUri: string; codeChallenge: string | null; expiresAt: number }
	>();
	/** User tokens from the OAuth exchange and not revoked. */
	readonly liveUserTokens = new Map<string, FakeUser>();
	#issued = 0;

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
		const form = (request.headers.get("content-type") ?? "").startsWith(
			"application/x-www-form-urlencoded",
		);
		const recorded: RecordedRequest = {
			method: request.method,
			url: new URL(request.url),
			headers: request.headers,
			body: !text
				? undefined
				: form
					? Object.fromEntries(new URLSearchParams(text))
					: JSON.parse(text),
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
			const token = bearerOf(req);
			if (!this.liveTokens.delete(token)) return json(401, { message: "Bad credentials" });
			this.#tokenScopes.delete(token);
			return new Response(null, { status: 204 });
		}
		const permission = path.match(
			/^\/repos\/([^/]+)\/([^/]+)\/collaborators\/([^/]+)\/permission$/,
		);
		if (req.method === "GET" && permission) {
			const fullName = `${decodeURIComponent(permission[1] ?? "")}/${decodeURIComponent(permission[2] ?? "")}`;
			return this.#permission(req, fullName, decodeURIComponent(permission[3] ?? ""));
		}
		if (req.method === "POST" && path === "/login/oauth/access_token") return this.#exchange(req);
		if (req.method === "GET" && path === "/user") {
			const user = this.liveUserTokens.get(bearerOf(req));
			if (!user) return json(401, { message: "Bad credentials" });
			return json(200, { login: user.login, id: user.id, type: "User", site_admin: false });
		}
		const revoke = path.match(/^\/applications\/([^/]+)\/token$/);
		if (req.method === "DELETE" && revoke) {
			const expected = `Basic ${btoa(`${this.#options.clientId}:${this.#options.clientSecret ?? ""}`)}`;
			if (decodeURIComponent(revoke[1] ?? "") !== this.#options.clientId) {
				return json(404, { message: "Not Found" });
			}
			if (req.headers.get("authorization") !== expected) {
				return json(401, { message: "Bad credentials" });
			}
			const token = (req.body as { access_token?: unknown } | undefined)?.access_token;
			if (typeof token !== "string" || !this.liveUserTokens.delete(token)) {
				return json(404, { message: "Not Found" });
			}
			return new Response(null, { status: 204 });
		}
		return json(404, { message: "Not Found" });
	}

	/**
	 * Plays the approver's browser at GitHub's authorize page: given the URL the
	 * broker redirected to, returns the callback URL GitHub would send the
	 * browser back to, with a fresh code for this user.
	 */
	authorize(authorizeUrl: string, login: string): URL {
		const url = new URL(authorizeUrl);
		if (url.pathname !== "/login/oauth/authorize") throw new Error(`not an authorize URL: ${url}`);
		if (url.searchParams.get("client_id") !== this.#options.clientId) {
			throw new Error("authorize: wrong client_id");
		}
		if (!this.#user(login)) throw new Error(`authorize: no fake user ${login}`);
		const redirectUri = url.searchParams.get("redirect_uri") ?? "";
		const method = url.searchParams.get("code_challenge_method");
		const challenge = url.searchParams.get("code_challenge");
		if (challenge !== null && method !== "S256") throw new Error("authorize: PKCE must be S256");
		const code = `fakecode${String(++this.#issued).padStart(12, "0")}`;
		this.#oauthCodes.set(code, {
			login,
			redirectUri,
			codeChallenge: challenge,
			expiresAt: this.#now() + 600_000,
		});
		const callback = new URL(redirectUri);
		callback.searchParams.set("code", code);
		const state = url.searchParams.get("state");
		if (state !== null) callback.searchParams.set("state", state);
		return callback;
	}

	async #exchange(req: RecordedRequest): Promise<Response> {
		const b = (req.body ?? {}) as Record<string, string | undefined>;
		const error = (error: string) => json(200, { error, error_description: error });
		if (b.client_id !== this.#options.clientId || b.client_secret !== this.#options.clientSecret) {
			return error("incorrect_client_credentials");
		}
		const grant = b.code ? this.#oauthCodes.get(b.code) : undefined;
		if (!grant || !b.code) return error("bad_verification_code");
		// One use, like GitHub's codes.
		this.#oauthCodes.delete(b.code);
		if (grant.expiresAt <= this.#now()) return error("bad_verification_code");
		if (b.redirect_uri !== grant.redirectUri) return error("redirect_uri_mismatch");
		if (grant.codeChallenge !== null) {
			const digest = new Uint8Array(
				await crypto.subtle.digest("SHA-256", new TextEncoder().encode(b.code_verifier ?? "")),
			);
			const computed = btoa(String.fromCharCode(...digest))
				.replace(/\+/g, "-")
				.replace(/\//g, "_")
				.replace(/=+$/, "");
			if (computed !== grant.codeChallenge) return error("bad_verification_code");
		}
		const user = this.#user(grant.login);
		if (!user) return error("bad_verification_code");
		const token = `ghu_fake${String(++this.#issued).padStart(28, "0")}`;
		this.liveUserTokens.set(token, user);
		return json(200, { access_token: token, token_type: "bearer", scope: "" });
	}

	#permission(req: RecordedRequest, fullName: string, login: string): Response {
		const scope = this.#tokenScopes.get(bearerOf(req));
		if (!scope) return json(401, { message: "Bad credentials" });
		const installation = this.#options.installations.find((i) => i.id === scope.installationId);
		const repo = installation?.repos.find(
			(r) => r.fullName.toLowerCase() === fullName.toLowerCase(),
		);
		if (!repo || !scope.repoIds.includes(repo.id)) return json(404, { message: "Not Found" });
		const user = this.#user(login);
		if (!user) return json(404, { message: `${login} is not a user` });
		const role =
			Object.entries(repo.collaborators ?? {}).find(
				([name]) => name.toLowerCase() === login.toLowerCase(),
			)?.[1] ?? null;
		const legacy =
			role === "admin"
				? "admin"
				: role === "maintain" || role === "write"
					? "write"
					: role
						? "read"
						: "none";
		return json(200, {
			permission: legacy,
			role_name: role ?? "none",
			user: { login: user.login, id: user.id },
		});
	}

	#user(login: string): FakeUser | undefined {
		return this.#options.users?.find((u) => u.login.toLowerCase() === login.toLowerCase());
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
		this.#tokenScopes.set(token, { installationId, repoIds: repos.map((r) => r.id) });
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

function bearerOf(req: RecordedRequest): string {
	const auth = req.headers.get("authorization") ?? "";
	return auth.startsWith("Bearer ") ? auth.slice("Bearer ".length) : "";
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
