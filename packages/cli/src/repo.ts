import { GITHUB_HOST } from "./constants.ts";

/** GitHub owner (user or org) names: letters, digits, single hyphens, up to 39. */
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
/** GitHub repo names: letters, digits, . _ -, up to 100, never . or .. */
const NAME = /^[A-Za-z0-9._-]{1,100}$/;

/** True for owner/name as GitHub allows it. */
export function isRepoFullName(value: string): boolean {
	const parts = value.split("/");
	if (parts.length !== 2) return false;
	const [owner = "", name = ""] = parts;
	return OWNER.test(owner) && NAME.test(name) && name !== "." && name !== "..";
}

/** GitHub names are case-insensitive, so sessions are keyed by the lowercased name. */
export function repoKey(fullName: string): string {
	return fullName.toLowerCase();
}

function fromParts(owner: string | undefined, name: string | undefined): string | null {
	if (!owner || !name) return null;
	const repo = `${owner}/${name.replace(/\.git$/, "")}`;
	return isRepoFullName(repo) ? repo : null;
}

/**
 * The repo a git remote URL points at on github.com, or null for anything
 * else. Takes https://github.com/o/r(.git), ssh://git@github.com/o/r.git and
 * git@github.com:o/r.git.
 */
export function repoFromRemoteUrl(url: string): string | null {
	const scp = /^(?:[^@/:]+@)?([^/:]+):(?!\/)([^/]+)\/([^/]+?)\/?$/.exec(url);
	if (scp && !url.includes("://")) {
		return scp[1]?.toLowerCase() === GITHUB_HOST ? fromParts(scp[2], scp[3]) : null;
	}
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return null;
	}
	if (!["https:", "http:", "ssh:", "git:"].includes(parsed.protocol)) return null;
	if (parsed.hostname.toLowerCase() !== GITHUB_HOST) return null;
	const segments = parsed.pathname.split("/").filter(Boolean);
	if (segments.length !== 2) return null;
	return fromParts(segments[0], segments[1]);
}

/**
 * The repo named by a `gh -R` value: OWNER/REPO, HOST/OWNER/REPO or a URL.
 * Throws for a host other than github.com, returns null for anything that
 * isn't a repo.
 */
export function repoFromGhRepoFlag(value: string): string | null {
	if (value.includes("://")) return repoFromRemoteUrl(value);
	const parts = value.split("/");
	if (parts.length === 3) {
		if (parts[0]?.toLowerCase() !== GITHUB_HOST) {
			throw new Error(`agent-gh only serves ${GITHUB_HOST}, not ${parts[0]}`);
		}
		return fromParts(parts[1], parts[2]);
	}
	return parts.length === 2 ? fromParts(parts[0], parts[1]) : null;
}

/**
 * The value of gh's -R/--repo flag in an argument list, or null when there is
 * none. Takes `-R x`, `-Rx`, `--repo x` and `--repo=x`, and stops at `--`.
 */
export function ghRepoFlag(args: readonly string[]): string | null {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? "";
		if (arg === "--") return null;
		if (arg === "-R" || arg === "--repo") return args[i + 1] ?? null;
		if (arg.startsWith("--repo=")) return arg.slice("--repo=".length);
		if (arg.startsWith("-R") && arg.length > 2) return arg.slice(2);
	}
	return null;
}
