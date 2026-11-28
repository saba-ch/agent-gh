import { GITHUB_API_VERSION, GITHUB_LOGIN, USER_AGENT } from "./client.ts";
import { GitHubApiError } from "./errors.ts";

/**
 * The approver's GitHub sign-in, with the App's own OAuth (a GitHub App user
 * authorization). The broker only needs to know who the approver is: the
 * user token is used once for `GET /user` and revoked straight away. What the
 * approver may approve is read from the App's side (see
 * GitHubClient.getCollaboratorPermission).
 *
 * PKCE (S256) is sent along with the client secret.
 */

const REQUEST_TIMEOUT_MS = 10_000;

export interface GitHubOAuthOptions {
	clientId: string;
	clientSecret: string;
	/** https://github.com, or a GitHub Enterprise Server's web URL. */
	webUrl: string;
	/** https://api.github.com, or https://HOST/api/v3. */
	apiUrl: string;
	fetch?: typeof fetch;
}

export interface GitHubUser {
	id: number;
	login: string;
}

/** The sign-in failed: the user cancelled, the code was bad or expired, or GitHub answered oddly. */
export class GitHubOAuthError extends Error {
	override readonly name = "GitHubOAuthError";
	/** GitHub's OAuth error code (bad_verification_code, …) or our own. */
	readonly code: string;
	constructor(code: string, message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.code = code;
	}
}

export class GitHubOAuth {
	readonly #o: Required<Omit<GitHubOAuthOptions, "fetch">>;
	readonly #fetch: typeof fetch;

	constructor(options: GitHubOAuthOptions) {
		this.#o = {
			clientId: options.clientId,
			clientSecret: options.clientSecret,
			webUrl: options.webUrl.replace(/\/+$/, ""),
			apiUrl: options.apiUrl.replace(/\/+$/, ""),
		};
		this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
	}

	/** Where to send the approver's browser to sign in. */
	authorizeUrl(params: { state: string; redirectUri: string; codeChallenge: string }): string {
		const url = new URL(`${this.#o.webUrl}/login/oauth/authorize`);
		url.searchParams.set("client_id", this.#o.clientId);
		url.searchParams.set("redirect_uri", params.redirectUri);
		url.searchParams.set("state", params.state);
		url.searchParams.set("code_challenge", params.codeChallenge);
		url.searchParams.set("code_challenge_method", "S256");
		url.searchParams.set("allow_signup", "false");
		return url.toString();
	}

	/**
	 * Trades the callback's code for a user token, reads who the user is, and
	 * revokes the token whatever happens. The token never leaves this method.
	 */
	async identify(params: {
		code: string;
		redirectUri: string;
		codeVerifier: string;
	}): Promise<GitHubUser> {
		const token = await this.#exchange(params);
		try {
			return await this.#getUser(token);
		} finally {
			await this.#revoke(token);
		}
	}

	async #exchange(params: { code: string; redirectUri: string; codeVerifier: string }) {
		const res = await this.#send(
			`${this.#o.webUrl}/login/oauth/access_token`,
			{
				method: "POST",
				headers: {
					Accept: "application/json",
					"Content-Type": "application/x-www-form-urlencoded",
					"User-Agent": USER_AGENT,
				},
				body: new URLSearchParams({
					client_id: this.#o.clientId,
					client_secret: this.#o.clientSecret,
					code: params.code,
					redirect_uri: params.redirectUri,
					code_verifier: params.codeVerifier,
				}).toString(),
			},
			"exchange the sign-in code",
		);
		let body: unknown;
		try {
			body = await res.json();
		} catch (cause) {
			throw new GitHubOAuthError(
				"bad_response",
				`GitHub answered ${res.status} with no JSON to the code exchange`,
				{ cause },
			);
		}
		const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
		// GitHub reports a bad or expired code as 200 with an `error` field.
		if (typeof b.error === "string") {
			throw new GitHubOAuthError(
				b.error.slice(0, 64),
				`GitHub refused the sign-in code: ${b.error.slice(0, 64)}`,
			);
		}
		if (res.status !== 200 || typeof b.access_token !== "string" || b.access_token === "") {
			throw new GitHubOAuthError(
				"bad_response",
				`GitHub answered ${res.status} with no token to the code exchange`,
			);
		}
		return b.access_token;
	}

	async #getUser(token: string): Promise<GitHubUser> {
		const res = await this.#send(
			`${this.#o.apiUrl}/user`,
			{ method: "GET", headers: this.#apiHeaders(`Bearer ${token}`) },
			"read the signed-in user",
		);
		if (res.status !== 200) {
			throw new GitHubOAuthError(
				"user_lookup_failed",
				`GitHub answered ${res.status} to GET /user`,
			);
		}
		const body = (await res.json().catch(() => null)) as { id?: unknown; login?: unknown } | null;
		if (
			!body ||
			typeof body.id !== "number" ||
			!Number.isSafeInteger(body.id) ||
			body.id <= 0 ||
			typeof body.login !== "string" ||
			!GITHUB_LOGIN.test(body.login)
		) {
			throw new GitHubOAuthError(
				"user_lookup_failed",
				"GitHub's GET /user answer has no valid id and login",
			);
		}
		return { id: body.id, login: body.login };
	}

	/** Revokes a user token. Never throws: a revoke that fails leaves a token that expires anyway. */
	async #revoke(token: string): Promise<void> {
		try {
			const basic = btoa(`${this.#o.clientId}:${this.#o.clientSecret}`);
			const res = await this.#send(
				`${this.#o.apiUrl}/applications/${encodeURIComponent(this.#o.clientId)}/token`,
				{
					method: "DELETE",
					headers: { ...this.#apiHeaders(`Basic ${basic}`), "Content-Type": "application/json" },
					body: JSON.stringify({ access_token: token }),
				},
				"revoke the sign-in token",
			);
			if (res.status !== 204) console.warn(`GitHub answered ${res.status} to a user token revoke`);
		} catch (err) {
			console.warn("Couldn't revoke a user token", err instanceof Error ? err.message : err);
		}
	}

	#apiHeaders(authorization: string): Record<string, string> {
		return {
			Accept: "application/vnd.github+json",
			Authorization: authorization,
			"User-Agent": USER_AGENT,
			"X-GitHub-Api-Version": GITHUB_API_VERSION,
		};
	}

	async #send(url: string, init: RequestInit, action: string): Promise<Response> {
		try {
			return await this.#fetch(url, {
				...init,
				redirect: "manual",
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
		} catch (cause) {
			throw new GitHubApiError(`Couldn't reach GitHub to ${action}`, { status: null, cause });
		}
	}
}
