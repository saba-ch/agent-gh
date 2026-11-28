import { mintToken, revokeGitHubToken } from "./broker.ts";
import { REFRESH_MARGIN_S } from "./constants.ts";
import type { Context } from "./context.ts";
import { LoginAgainError, TryLaterError } from "./errors.ts";
import { repoKey } from "./repo.ts";
import { type CachedToken, readState, type StoredSession, updateState } from "./state.ts";

/** The hint every "log in again" message ends with. */
export function loginHint(session: Pick<StoredSession, "repo" | "role">): string {
	return `Run agent-gh login --repo ${session.repo} --role ${session.role}.`;
}

/** Drops tokens that have expired; they can't be used or revoked any more. */
export function liveTokens(tokens: readonly CachedToken[], nowMs: number): CachedToken[] {
	return tokens.filter((t) => Date.parse(t.expires_at) > nowMs);
}

/**
 * A GitHub token for the session's repo: the cached one while it has more
 * than 10 minutes left, else a fresh one from the broker, which is cached.
 */
export async function tokenFor(ctx: Context, stateFile: string, key: string): Promise<CachedToken> {
	const session = readState(stateFile).sessions[key];
	if (!session) throw new LoginAgainError(`No agent-gh session for ${key}.`);
	const now = ctx.now();
	const cached = session.tokens.at(-1);
	if (cached && !cached.refused && Date.parse(cached.expires_at) - now > REFRESH_MARGIN_S * 1000)
		return cached;

	if (now >= Date.parse(session.expires_at)) {
		throw new LoginAgainError(
			`The agent-gh session for ${session.repo} has ended. ${loginHint(session)}`,
		);
	}
	let minted: Awaited<ReturnType<typeof mintToken>>;
	try {
		minted = await mintToken(ctx, session.broker, session.session_token);
	} catch (err) {
		if (err instanceof LoginAgainError) {
			throw new LoginAgainError(`${err.message} ${loginHint(session)}`);
		}
		throw err;
	}
	if (repoKey(minted.repo) !== key || minted.role !== session.role) {
		throw new TryLaterError(
			`The broker sent a token for ${minted.repo} (${minted.role}), not ${session.repo} (${session.role}); not using it.`,
		);
	}
	const token: CachedToken = { value: minted.token, expires_at: minted.expires_at };
	if (Date.parse(token.expires_at) - now <= 0) {
		throw new TryLaterError("The broker sent a token that has already expired.");
	}
	let kept = false;
	updateState(stateFile, (state) => {
		const current = state.sessions[key];
		if (!current || current.session_id !== session.session_id) return;
		current.tokens = [...liveTokens(current.tokens, now), token];
		kept = true;
	});
	if (!kept) {
		// Logged out (or in again) while this token was minted: logout can't
		// know about it, so take it back now rather than hand it out.
		await revokeGitHubToken(ctx, session.github_api, token.value).catch(() => {});
		throw new LoginAgainError(
			`The agent-gh session for ${session.repo} ended. ${loginHint(session)}`,
		);
	}
	return token;
}
