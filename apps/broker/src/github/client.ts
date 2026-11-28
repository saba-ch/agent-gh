import {
	isRoleName,
	type Permissions,
	permissionsCover,
	permissionsFor,
	type RoleName,
} from "@agent-gh/shared";
import { errorFromResponse, GitHubApiError, GitHubScopeError } from "./errors.ts";
import { signAppJwt } from "./jwt.ts";

/**
 * A small GitHub REST client for the App endpoints the broker needs. Plain
 * fetch, no Octokit; tests inject a fake GitHub through `fetch`.
 */

export const GITHUB_API_URL = "https://api.github.com";
export const GITHUB_API_VERSION = "2022-11-28";
export const USER_AGENT = "agent-gh-broker";
const REQUEST_TIMEOUT_MS = 10_000;

export interface GitHubAppCredentials {
	/** The App's client ID, the JWT's iss. */
	clientId: string;
	/** The App's private key, from importAppKey. */
	key: CryptoKey;
}

export interface GitHubClientOptions {
	app: GitHubAppCredentials;
	/** Defaults to the global fetch. */
	fetch?: typeof fetch;
	/** Defaults to https://api.github.com. GitHub Enterprise Server uses https://HOST/api/v3. */
	apiUrl?: string;
	/** Current time in milliseconds, for the App JWT. Defaults to Date.now. */
	now?: () => number;
}

export interface InstallationToken {
	/** The token itself. Hand it to the caller; never store or log it. */
	token: string;
	/** ISO 8601 time when GitHub expires the token (1 hour after minting). */
	expiresAt: string;
	/** Permissions GitHub says the token has. */
	permissions: Permissions;
	/** The one repo the token can reach. */
	repositoryId: number;
}

export class GitHubClient {
	readonly #app: GitHubAppCredentials;
	readonly #fetch: typeof fetch;
	readonly #apiUrl: string;
	readonly #now: () => number;

	constructor(options: GitHubClientOptions) {
		this.#app = options.app;
		// Wrap the global so it is never called with a foreign `this`.
		this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
		this.#apiUrl = (options.apiUrl ?? GITHUB_API_URL).replace(/\/+$/, "");
		this.#now = options.now ?? Date.now;
	}

	/**
	 * Mints a 1-hour installation token for exactly one repo with exactly the
	 * role's permissions. Both `repository_ids` and `permissions` are always
	 * sent: without them GitHub would mint for every repo and permission the
	 * installation has.
	 *
	 * The response is checked too: a token GitHub scoped wider than asked is
	 * refused with GitHubScopeError rather than handed out.
	 */
	async mintInstallationToken(
		installationId: number,
		repoId: number,
		role: RoleName,
	): Promise<InstallationToken> {
		assertGitHubId(installationId, "installationId");
		assertGitHubId(repoId, "repoId");
		if (!isRoleName(role)) {
			throw new TypeError(`mintInstallationToken: unknown role ${JSON.stringify(role)}`);
		}
		const permissions = permissionsFor(role);
		const action = `mint a ${role} token for repo ${repoId} on installation ${installationId}`;

		const res = await this.#request(
			"POST",
			`/app/installations/${installationId}/access_tokens`,
			{ repository_ids: [repoId], permissions },
			action,
		);
		if (res.status !== 201) throw await errorFromResponse(res, action);

		const body = await readJson(res, action);
		const minted = parseMintResponse(body, res, action);

		const details = {
			status: res.status,
			requestId: res.headers.get("x-github-request-id") ?? undefined,
		};
		if (minted.repositorySelection !== "selected") {
			throw new GitHubScopeError(
				`GitHub minted a token for ${minted.repositorySelection} repos while trying to ${action}`,
				details,
			);
		}
		if (minted.repositoryIds.length !== 1 || minted.repositoryIds[0] !== repoId) {
			throw new GitHubScopeError(
				`GitHub minted a token for other repos while trying to ${action}`,
				details,
			);
		}
		if (!permissionsCover(permissions, minted.permissions)) {
			throw new GitHubScopeError(
				`GitHub minted a token with more permissions than the ${role} role while trying to ${action}`,
				details,
			);
		}

		return {
			token: minted.token,
			expiresAt: minted.expiresAt,
			permissions: minted.permissions,
			repositoryId: repoId,
		};
	}

	async #request(method: string, path: string, body: unknown, action: string): Promise<Response> {
		const jwt = await signAppJwt({
			key: this.#app.key,
			clientId: this.#app.clientId,
			now: this.#now(),
		});
		let res: Response;
		try {
			res = await this.#fetch(`${this.#apiUrl}${path}`, {
				method,
				headers: {
					Accept: "application/vnd.github+json",
					Authorization: `Bearer ${jwt}`,
					"Content-Type": "application/json",
					"User-Agent": USER_AGENT,
					"X-GitHub-Api-Version": GITHUB_API_VERSION,
				},
				body: JSON.stringify(body),
				// Don't follow redirects with the App JWT attached.
				redirect: "manual",
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
		} catch (cause) {
			throw new GitHubApiError(`Couldn't reach GitHub to ${action}`, { status: null, cause });
		}
		return res;
	}
}

function assertGitHubId(value: number, name: string): void {
	if (!Number.isSafeInteger(value) || value <= 0) {
		throw new TypeError(`mintInstallationToken: ${name} must be a positive integer`);
	}
}

async function readJson(res: Response, action: string): Promise<unknown> {
	try {
		return await res.json();
	} catch (cause) {
		throw new GitHubApiError(`GitHub sent a response that isn't JSON while trying to ${action}`, {
			status: res.status,
			requestId: res.headers.get("x-github-request-id") ?? undefined,
			cause,
		});
	}
}

interface MintResponse {
	token: string;
	expiresAt: string;
	permissions: Permissions;
	repositorySelection: string;
	repositoryIds: number[];
}

function parseMintResponse(body: unknown, res: Response, action: string): MintResponse {
	const fail = (what: string) =>
		new GitHubApiError(`GitHub's token response ${what} while trying to ${action}`, {
			status: res.status,
			requestId: res.headers.get("x-github-request-id") ?? undefined,
		});

	if (!body || typeof body !== "object") throw fail("isn't an object");
	const b = body as Record<string, unknown>;

	if (typeof b.token !== "string" || b.token.length === 0) throw fail("has no token");
	if (typeof b.expires_at !== "string" || Number.isNaN(Date.parse(b.expires_at))) {
		throw fail("has no valid expires_at");
	}
	if (!isStringRecord(b.permissions)) throw fail("has no permissions");
	if (typeof b.repository_selection !== "string") throw fail("has no repository_selection");
	if (!Array.isArray(b.repositories)) throw fail("has no repositories");

	const repositoryIds: number[] = [];
	for (const repo of b.repositories) {
		const id = repo && typeof repo === "object" ? (repo as { id?: unknown }).id : undefined;
		if (typeof id !== "number") throw fail("has a repository without an id");
		repositoryIds.push(id);
	}

	return {
		token: b.token,
		expiresAt: b.expires_at,
		permissions: b.permissions as Permissions,
		repositorySelection: b.repository_selection,
		repositoryIds,
	};
}

function isStringRecord(value: unknown): value is Record<string, string> {
	return (
		!!value &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		Object.values(value).every((v) => typeof v === "string")
	);
}
