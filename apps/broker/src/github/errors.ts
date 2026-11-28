/**
 * Typed errors for GitHub API calls. Routes map them to broker responses in
 * later milestones; `kind` is the stable value to switch on.
 *
 * Messages carry GitHub's own `message` text (trimmed) and never a token or a
 * JWT.
 */

export type GitHubErrorKind =
	/** 401: GitHub rejected the App JWT (wrong key or client ID, clock skew). */
	| "unauthorized"
	/** 404: the installation (or other resource) doesn't exist or isn't visible. */
	| "not_found"
	/** 422: GitHub refused the request body, e.g. a repo outside the installation. */
	| "unprocessable"
	/** GitHub granted more than was asked for; the token is discarded. */
	| "scope_mismatch"
	/** Anything else: other statuses, network failures, malformed responses. */
	| "api";

export interface GitHubErrorDetails {
	/** HTTP status, or null when no response arrived. */
	status: number | null;
	/** GitHub's `message` field, when the response had one. */
	githubMessage?: string | undefined;
	/** GitHub's `x-github-request-id`, for support requests. */
	requestId?: string | undefined;
	cause?: unknown;
}

export class GitHubError extends Error {
	override readonly name: string = "GitHubError";
	readonly kind: GitHubErrorKind;
	readonly status: number | null;
	readonly githubMessage: string | undefined;
	readonly requestId: string | undefined;

	constructor(kind: GitHubErrorKind, message: string, details: GitHubErrorDetails) {
		super(message, details.cause === undefined ? undefined : { cause: details.cause });
		this.kind = kind;
		this.status = details.status;
		this.githubMessage = details.githubMessage;
		this.requestId = details.requestId;
	}
}

export class GitHubAuthError extends GitHubError {
	override readonly name = "GitHubAuthError";
	constructor(message: string, details: GitHubErrorDetails) {
		super("unauthorized", message, details);
	}
}

export class GitHubNotFoundError extends GitHubError {
	override readonly name = "GitHubNotFoundError";
	constructor(message: string, details: GitHubErrorDetails) {
		super("not_found", message, details);
	}
}

export class GitHubValidationError extends GitHubError {
	override readonly name = "GitHubValidationError";
	constructor(message: string, details: GitHubErrorDetails) {
		super("unprocessable", message, details);
	}
}

export class GitHubScopeError extends GitHubError {
	override readonly name = "GitHubScopeError";
	constructor(message: string, details: GitHubErrorDetails) {
		super("scope_mismatch", message, details);
	}
}

export class GitHubApiError extends GitHubError {
	override readonly name = "GitHubApiError";
	constructor(message: string, details: GitHubErrorDetails) {
		super("api", message, details);
	}
}

const MAX_GITHUB_MESSAGE = 200;

/** Builds the typed error for a non-success GitHub response. */
export async function errorFromResponse(res: Response, action: string): Promise<GitHubError> {
	const requestId = res.headers.get("x-github-request-id") ?? undefined;
	const githubMessage = await readGitHubMessage(res);
	const details: GitHubErrorDetails = { status: res.status, githubMessage, requestId };
	const suffix = githubMessage ? `: ${githubMessage}` : "";

	switch (res.status) {
		case 401:
			return new GitHubAuthError(
				`GitHub rejected the App credentials while trying to ${action} (401)${suffix}`,
				details,
			);
		case 404:
			return new GitHubNotFoundError(`GitHub found nothing to ${action} (404)${suffix}`, details);
		case 422:
			return new GitHubValidationError(
				`GitHub refused the request to ${action} (422)${suffix}`,
				details,
			);
		default:
			return new GitHubApiError(`GitHub failed to ${action} (${res.status})${suffix}`, details);
	}
}

async function readGitHubMessage(res: Response): Promise<string | undefined> {
	try {
		const body: unknown = await res.json();
		if (body && typeof body === "object" && "message" in body) {
			const message = (body as { message: unknown }).message;
			if (typeof message === "string" && message.length > 0) {
				return message.replace(/\s+/g, " ").trim().slice(0, MAX_GITHUB_MESSAGE);
			}
		}
	} catch {
		// Not JSON (an HTML error page, an empty body): no message to report.
	}
	return undefined;
}
