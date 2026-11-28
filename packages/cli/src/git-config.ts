import { GITHUB_HOST } from "./constants.ts";
import type { RunGit } from "./context.ts";
import { CliError } from "./errors.ts";
import type { GitConfigRecord } from "./state.ts";

/**
 * The global git config login writes and logout removes. For each repo, two
 * credential URLs (git matches `.../acme/docs` only for paths without .git):
 *
 *   credential.https://github.com/acme/docs.useHttpPath true
 *   credential.https://github.com/acme/docs.helper ""          # reset inherited helpers
 *   credential.https://github.com/acme/docs.helper "!<agent-gh> git-credential"
 *
 * useHttpPath is set only on these URLs, so other github.com credentials
 * behave as before. Every write is recorded, and logout removes exactly what
 * was recorded, so `git config --global --list` ends as it began.
 */

export function credentialUrls(repo: string): string[] {
	return [`https://${GITHUB_HOST}/${repo}`, `https://${GITHUB_HOST}/${repo}.git`];
}

/** Quotes one word for /bin/sh. */
export function shellQuote(word: string): string {
	return /^[A-Za-z0-9_./:=@%+-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

/** The helper value: git runs it through the shell, with get, store or erase appended. */
export function helperValue(selfCommand: readonly string[]): string {
	return `!${selfCommand.map(shellQuote).join(" ")} git-credential`;
}

function run(git: RunGit, args: string[], okStatuses: number[] = [0]): string {
	const result = git(["config", "--global", ...args]);
	if (!okStatuses.includes(result.status)) {
		throw new CliError(`git config ${args.join(" ")} failed: ${result.stderr.trim()}`);
	}
	return result.stdout;
}

/** All values of a key; git exits 1 when there are none. */
function getAll(git: RunGit, key: string): string[] {
	const out = run(git, ["--null", "--get-all", key], [0, 1]);
	return out === "" ? [] : out.split("\0").slice(0, -1);
}

/**
 * Writes the credential config for a repo. Idempotent: a URL that already has
 * this helper is left alone and records nothing new.
 */
export function writeGitConfig(git: RunGit, repo: string, helper: string): GitConfigRecord[] {
	const records: GitConfigRecord[] = [];
	for (const url of credentialUrls(repo)) {
		const record: GitConfigRecord = { url, useHttpPath: false, helpers: [] };
		const useHttpPath = getAll(git, `credential.${url}.useHttpPath`);
		if (useHttpPath.length === 0) {
			run(git, [`credential.${url}.useHttpPath`, "true"]);
			record.useHttpPath = true;
		} else if (useHttpPath.at(-1)?.toLowerCase() !== "true") {
			throw new CliError(
				`Your git config sets credential.${url}.useHttpPath to "${useHttpPath.at(-1)}"; agent-gh needs it true. Remove it and log in again.`,
			);
		}
		if (!getAll(git, `credential.${url}.helper`).includes(helper)) {
			run(git, ["--add", `credential.${url}.helper`, ""]);
			run(git, ["--add", `credential.${url}.helper`, helper]);
			record.helpers.push(helper);
		}
		records.push(record);
	}
	return records;
}

/** Joins two records for the same URLs, so a second login doesn't forget what the first wrote. */
export function mergeGitRecords(
	older: readonly GitConfigRecord[],
	newer: readonly GitConfigRecord[],
): GitConfigRecord[] {
	const byUrl = new Map<string, GitConfigRecord>();
	for (const r of [...older, ...newer]) {
		const seen = byUrl.get(r.url);
		byUrl.set(r.url, {
			url: r.url,
			useHttpPath: (seen?.useHttpPath ?? false) || r.useHttpPath,
			helpers: [...new Set([...(seen?.helpers ?? []), ...r.helpers])],
		});
	}
	return [...byUrl.values()];
}

/**
 * Removes the empty value login wrote before its helper. When it is the only
 * empty value, it goes by exact match, in place. When the user has their own
 * (they can't be told apart), the key is rewritten with one fewer, keeping
 * the order of its values.
 */
function removeOneEmpty(git: RunGit, key: string): void {
	const values = getAll(git, key);
	const empties = values.filter((v) => v === "").length;
	if (empties === 0) return;
	if (empties === 1) {
		run(git, ["--fixed-value", "--unset", key, ""]);
		return;
	}
	const at = values.lastIndexOf("");
	const kept = [...values.slice(0, at), ...values.slice(at + 1)];
	run(git, ["--unset-all", key]);
	for (const value of kept) run(git, ["--add", key, value]);
}

function regexEscape(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Removes exactly what `writeGitConfig` recorded, and the section if that leaves it empty. */
export function removeGitConfig(git: RunGit, records: readonly GitConfigRecord[]): void {
	for (const record of records) {
		const key = `credential.${record.url}.helper`;
		for (const helper of record.helpers) {
			if (!getAll(git, key).includes(helper)) continue;
			// Our helper value is unique, so it goes by exact match, in place.
			run(git, ["--fixed-value", "--unset-all", key, helper]);
			removeOneEmpty(git, key);
		}
		if (record.useHttpPath) {
			const current = getAll(git, `credential.${record.url}.useHttpPath`);
			if (current.length === 1 && current[0]?.toLowerCase() === "true") {
				run(git, ["--unset", `credential.${record.url}.useHttpPath`]);
			}
		}
		const left = run(
			git,
			["--name-only", "--get-regexp", `^credential\\.${regexEscape(record.url)}\\.`],
			[0, 1],
		);
		if (left.trim() === "") {
			// Only an empty [credential "<url>"] header is left; 128 when it's already gone.
			run(git, ["--remove-section", `credential.${record.url}`], [0, 128]);
		}
	}
}

/** True when the config still sends this repo's credentials to agent-gh. */
export function gitConfigured(git: RunGit, repo: string, helper: string): boolean {
	return credentialUrls(repo).every((url) =>
		getAll(git, `credential.${url}.helper`).includes(helper),
	);
}
