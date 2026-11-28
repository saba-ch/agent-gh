import type { GitHubClient } from "./github/client.ts";
import { isRepoFullName } from "./github/client.ts";
import { GitHubError } from "./github/errors.ts";
import { findRepo, upsertInstallation, upsertRepos } from "./registry.ts";

/**
 * Finds which installation covers a repo, for login. The registry answers
 * when it has a row. When it doesn't (a webhook was missed or arrived late),
 * GitHub is asked live and the answer is saved to the registry, so a missed
 * webhook never blocks a login.
 *
 * What the registry says about an installation it knows wins over GitHub: a
 * suspended row stays suspended, and a deleted installation id is never used
 * again even if GitHub still lists it for a moment.
 */

export type ResolvedRepo =
	| {
			kind: "found";
			repoId: number;
			/** owner/name as GitHub reports it. */
			fullName: string;
			installationId: number;
			source: "registry" | "github";
	  }
	| { kind: "suspended"; installationId: number }
	| { kind: "not_installed" };

export type RepoLookup = Pick<GitHubClient, "getRepoInstallation" | "lookupInstalledRepo">;

export async function resolveRepo(
	db: D1Database,
	github: RepoLookup,
	fullName: string,
	now: number,
): Promise<ResolvedRepo> {
	if (!isRepoFullName(fullName)) {
		throw new TypeError(`resolveRepo: ${JSON.stringify(fullName)} is not an owner/name repo`);
	}

	const known = await findRepo(db, fullName);
	if (known) {
		switch (known.installationStatus) {
			case "active":
				return {
					kind: "found",
					repoId: known.repoId,
					fullName: known.fullName,
					installationId: known.installationId,
					source: "registry",
				};
			case "suspended":
				return { kind: "suspended", installationId: known.installationId };
			default:
				return { kind: "not_installed" };
		}
	}

	let installation: Awaited<ReturnType<RepoLookup["getRepoInstallation"]>>;
	try {
		installation = await github.getRepoInstallation(fullName);
	} catch (err) {
		if (err instanceof GitHubError && err.kind === "not_found") return { kind: "not_installed" };
		throw err;
	}
	const accountType = installation.accountType;
	if (accountType !== "User" && accountType !== "Organization") return { kind: "not_installed" };

	const local = await db
		.prepare("SELECT status FROM installations WHERE id = ?")
		.bind(installation.id)
		.first<{ status: string }>();
	if (local?.status === "deleted") return { kind: "not_installed" };
	if (local?.status === "suspended" || installation.suspended) {
		return { kind: "suspended", installationId: installation.id };
	}

	let repo: Awaited<ReturnType<RepoLookup["lookupInstalledRepo"]>>;
	try {
		repo = await github.lookupInstalledRepo(installation.id, fullName);
	} catch (err) {
		// 422: the account has the App, but this repo isn't one it was given.
		if (err instanceof GitHubError && (err.kind === "unprocessable" || err.kind === "not_found")) {
			return { kind: "not_installed" };
		}
		throw err;
	}

	await db.batch([
		upsertInstallation(
			db,
			{
				id: installation.id,
				accountLogin: installation.accountLogin,
				accountType,
				initialStatus: "active",
			},
			now,
		),
		...upsertRepos(db, installation.id, [repo], now),
	]);

	return {
		kind: "found",
		repoId: repo.id,
		fullName: repo.fullName,
		installationId: installation.id,
		source: "github",
	};
}
