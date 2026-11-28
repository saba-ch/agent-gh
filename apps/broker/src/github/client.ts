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

export interface RepoInstallation {
	id: number;
	accountLogin: string;
	/** "User" or "Organization" on github.com; passed through as GitHub sent it. */
	accountType: string;
	suspended: boolean;
}

/**
 * A user's access to a repo, from GitHub's legacy `permission` field: admin,
 * write (which includes maintain), read (which includes triage) or none.
 */
export type RepoPermission = "admin" | "write" | "read" | "none";

export interface InstalledRepo {
	id: number;
	/** owner/name as GitHub reports it now. */
	fullName: string;
}

/** The least a token can hold; enough to learn a repo's id. */
const LOOKUP_PERMISSIONS: Permissions = { metadata: "read" };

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
			{ body: { repository_ids: [repoId], permissions } },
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

	/**
	 * Finds the App's installation that covers a repo, with
	 * `GET /repos/{owner}/{repo}/installation`. GitHub answers 404 (a
	 * GitHubNotFoundError) when the App isn't installed there. This is the live
	 * fallback for a repo the registry has no row for, so a missed webhook
	 * never blocks a login.
	 */
	async getRepoInstallation(fullName: string): Promise<RepoInstallation> {
		const [owner, name] = splitFullName(fullName, "getRepoInstallation");
		const action = `find the installation for ${owner}/${name}`;
		const res = await this.#request(
			"GET",
			`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/installation`,
			{},
			action,
		);
		if (res.status !== 200) throw await errorFromResponse(res, action);
		const body = await readJson(res, action);
		const fail = (what: string) =>
			new GitHubApiError(`GitHub's installation response ${what} while trying to ${action}`, {
				status: res.status,
				requestId: requestIdOf(res),
			});
		if (!body || typeof body !== "object") throw fail("isn't an object");
		const b = body as { id?: unknown; account?: unknown; suspended_at?: unknown };
		if (typeof b.id !== "number" || !Number.isSafeInteger(b.id) || b.id <= 0) {
			throw fail("has no valid id");
		}
		const account = (b.account ?? {}) as { login?: unknown; type?: unknown };
		if (typeof account.login !== "string" || account.login.length === 0) {
			throw fail("has no account login");
		}
		return {
			id: b.id,
			accountLogin: account.login,
			accountType: typeof account.type === "string" ? account.type : "",
			suspended: !!b.suspended_at,
		};
	}

	/**
	 * Learns a repo's id from GitHub and confirms the installation can reach it,
	 * by minting a token for that one repo by name with only `metadata: read`.
	 * The token is revoked straight away (best effort; it dies within the hour
	 * anyway) and never leaves this method. A repo outside the installation is
	 * a 422 (GitHubValidationError).
	 */
	async lookupInstalledRepo(installationId: number, fullName: string): Promise<InstalledRepo> {
		assertGitHubId(installationId, "installationId", "lookupInstalledRepo");
		const [owner, name] = splitFullName(fullName, "lookupInstalledRepo");
		const action = `look up ${owner}/${name} on installation ${installationId}`;
		const res = await this.#request(
			"POST",
			`/app/installations/${installationId}/access_tokens`,
			{ body: { repositories: [name], permissions: LOOKUP_PERMISSIONS } },
			action,
		);
		if (res.status !== 201) throw await errorFromResponse(res, action);
		const minted = parseMintResponse(await readJson(res, action), res, action);

		try {
			const details = { status: res.status, requestId: requestIdOf(res) };
			if (
				minted.repositorySelection !== "selected" ||
				minted.repositoryIds.length !== 1 ||
				!permissionsCover(LOOKUP_PERMISSIONS, minted.permissions)
			) {
				throw new GitHubScopeError(
					`GitHub minted a wider token than asked for while trying to ${action}`,
					details,
				);
			}
			const repoFullName = minted.repositoryFullNames[0];
			if (!repoFullName || repoFullName.toLowerCase() !== `${owner}/${name}`.toLowerCase()) {
				throw new GitHubApiError(
					`GitHub's token covers another repo than ${owner}/${name} while trying to ${action}`,
					details,
				);
			}
			return { id: minted.repositoryIds[0] as number, fullName: repoFullName };
		} finally {
			await this.revokeInstallationToken(minted.token);
		}
	}

	/**
	 * Reads a GitHub user's permission on one repo with
	 * `GET /repos/{owner}/{repo}/collaborators/{username}/permission`, asked
	 * as the App with a `metadata: read` token for that one repo. The token is
	 * revoked straight away and never leaves this method.
	 *
	 * Asking from the App's side means the answer doesn't depend on what the
	 * user's own sign-in token can see. A user GitHub doesn't know (404) has no
	 * access.
	 */
	async getCollaboratorPermission(
		installationId: number,
		repoId: number,
		repoFullName: string,
		login: string,
	): Promise<RepoPermission> {
		assertGitHubId(installationId, "installationId", "getCollaboratorPermission");
		assertGitHubId(repoId, "repoId", "getCollaboratorPermission");
		const [owner, name] = splitFullName(repoFullName, "getCollaboratorPermission");
		if (!GITHUB_LOGIN.test(login)) {
			throw new TypeError(
				`getCollaboratorPermission: ${JSON.stringify(login)} is not a GitHub login`,
			);
		}
		const action = `read ${login}'s permission on ${owner}/${name}`;

		const mintRes = await this.#request(
			"POST",
			`/app/installations/${installationId}/access_tokens`,
			{ body: { repository_ids: [repoId], permissions: LOOKUP_PERMISSIONS } },
			action,
		);
		if (mintRes.status !== 201) throw await errorFromResponse(mintRes, action);
		const minted = parseMintResponse(await readJson(mintRes, action), mintRes, action);
		try {
			if (
				minted.repositorySelection !== "selected" ||
				minted.repositoryIds.length !== 1 ||
				minted.repositoryIds[0] !== repoId ||
				!permissionsCover(LOOKUP_PERMISSIONS, minted.permissions)
			) {
				throw new GitHubScopeError(
					`GitHub minted a wider token than asked for while trying to ${action}`,
					{ status: mintRes.status, requestId: requestIdOf(mintRes) },
				);
			}
			const res = await this.#request(
				"GET",
				`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/collaborators/${encodeURIComponent(login)}/permission`,
				{ token: minted.token },
				action,
			);
			if (res.status === 404) return "none";
			if (res.status !== 200) throw await errorFromResponse(res, action);
			const body = await readJson(res, action);
			const permission =
				body && typeof body === "object"
					? (body as { permission?: unknown }).permission
					: undefined;
			const mapped = typeof permission === "string" ? LEGACY_PERMISSION.get(permission) : undefined;
			if (!mapped) {
				throw new GitHubApiError(
					`GitHub's permission response has no known permission while trying to ${action}`,
					{ status: res.status, requestId: requestIdOf(res) },
				);
			}
			return mapped;
		} finally {
			await this.revokeInstallationToken(minted.token);
		}
	}

	/**
	 * Revokes an installation token with `DELETE /installation/token`. Never
	 * throws: the token expires within the hour anyway.
	 */
	async revokeInstallationToken(token: string): Promise<void> {
		try {
			const res = await this.#request(
				"DELETE",
				"/installation/token",
				{ token },
				"revoke an installation token",
			);
			if (res.status !== 204) console.warn(`GitHub answered ${res.status} to a token revoke`);
		} catch (err) {
			console.warn(
				"Couldn't revoke an installation token",
				err instanceof Error ? err.message : err,
			);
		}
	}

	/**
	 * Calls GitHub as the App (a fresh App JWT) or with an installation token.
	 * The JSON body is sent only when given.
	 */
	async #request(
		method: string,
		path: string,
		opts: { body?: unknown; token?: string },
		action: string,
	): Promise<Response> {
		const bearer =
			opts.token ??
			(await signAppJwt({
				key: this.#app.key,
				clientId: this.#app.clientId,
				now: this.#now(),
			}));
		const headers: Record<string, string> = {
			Accept: "application/vnd.github+json",
			Authorization: `Bearer ${bearer}`,
			"User-Agent": USER_AGENT,
			"X-GitHub-Api-Version": GITHUB_API_VERSION,
		};
		if (opts.body !== undefined) headers["Content-Type"] = "application/json";
		let res: Response;
		try {
			res = await this.#fetch(`${this.#apiUrl}${path}`, {
				method,
				headers,
				...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
				// Don't follow redirects with a credential attached.
				redirect: "manual",
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
		} catch (cause) {
			throw new GitHubApiError(`Couldn't reach GitHub to ${action}`, { status: null, cause });
		}
		return res;
	}
}

function assertGitHubId(value: number, name: string, method = "mintInstallationToken"): void {
	if (!Number.isSafeInteger(value) || value <= 0) {
		throw new TypeError(`${method}: ${name} must be a positive integer`);
	}
}

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
/** A GitHub user login: letters, digits and single hyphens, up to 39 characters. */
export const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

/**
 * GitHub's legacy `permission` values. maintain and triage only show up in
 * `role_name` today; they are mapped here too in case GitHub ever sends them.
 */
const LEGACY_PERMISSION: ReadonlyMap<string, RepoPermission> = new Map([
	["admin", "admin"],
	["maintain", "write"],
	["write", "write"],
	["triage", "read"],
	["read", "read"],
	["none", "none"],
]);
const REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/;

/** True for a plausible GitHub owner/name pair; rules out path tricks like "..". */
export function isRepoFullName(fullName: string): boolean {
	const parts = fullName.split("/");
	if (parts.length !== 2) return false;
	const [owner = "", name = ""] = parts;
	return OWNER.test(owner) && REPO_NAME.test(name) && name !== "." && name !== "..";
}

function splitFullName(fullName: string, method: string): [string, string] {
	if (!isRepoFullName(fullName)) {
		throw new TypeError(`${method}: ${JSON.stringify(fullName)} is not an owner/name repo`);
	}
	const [owner = "", name = ""] = fullName.split("/");
	return [owner, name];
}

function requestIdOf(res: Response): string | undefined {
	return res.headers.get("x-github-request-id") ?? undefined;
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
	/** full_name of each repo, where GitHub sent one. */
	repositoryFullNames: (string | undefined)[];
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
	const repositoryFullNames: (string | undefined)[] = [];
	for (const repo of b.repositories) {
		const r =
			repo && typeof repo === "object" ? (repo as { id?: unknown; full_name?: unknown }) : {};
		if (typeof r.id !== "number") throw fail("has a repository without an id");
		repositoryIds.push(r.id);
		repositoryFullNames.push(typeof r.full_name === "string" ? r.full_name : undefined);
	}

	return {
		token: b.token,
		expiresAt: b.expires_at,
		permissions: b.permissions as Permissions,
		repositorySelection: b.repository_selection,
		repositoryIds,
		repositoryFullNames,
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
