/**
 * The roles an agent can ask for on a repo. Each maps to a set of GitHub App
 * permissions sent when minting an installation token. The D1 schema
 * constrains the `role` columns to exactly this list, and a broker test keeps
 * the two in sync.
 */
export const ROLE_NAMES = ["read", "contributor", "maintainer"] as const;

export type RoleName = (typeof ROLE_NAMES)[number];

export function isRoleName(value: unknown): value is RoleName {
	return typeof value === "string" && (ROLE_NAMES as readonly string[]).includes(value);
}

/** Access levels GitHub uses for App permissions, weakest first. */
export const PERMISSION_LEVELS = ["read", "write"] as const;

export type PermissionLevel = (typeof PERMISSION_LEVELS)[number];

/**
 * The GitHub App permissions agent-gh ever asks for. The App requests the
 * maintainer set at install; each role is a subset cut at mint time.
 */
export const PERMISSION_NAMES = [
	"metadata",
	"contents",
	"pull_requests",
	"issues",
	"actions",
	"checks",
	"workflows",
] as const;

export type PermissionName = (typeof PERMISSION_NAMES)[number];

/** A permission set as sent in the `permissions` body of a token mint. */
export type Permissions = Readonly<Partial<Record<PermissionName, PermissionLevel>>>;

/**
 * Role to permissions, as in the spec's roles table. A permission left out is
 * not granted. `metadata: read` is sent explicitly on every role even though
 * GitHub grants it to every App, so the mint body says exactly what the token
 * can do.
 *
 * contributor has no `workflows`, so an agent can't edit `.github/workflows`
 * to reach the repo's secrets.
 */
export const ROLES: Readonly<Record<RoleName, Permissions>> = Object.freeze({
	read: Object.freeze({
		metadata: "read",
		contents: "read",
		pull_requests: "read",
		issues: "read",
		actions: "read",
		checks: "read",
	}),
	contributor: Object.freeze({
		metadata: "read",
		contents: "write",
		pull_requests: "write",
		issues: "write",
		actions: "read",
		checks: "read",
	}),
	maintainer: Object.freeze({
		metadata: "read",
		contents: "write",
		pull_requests: "write",
		issues: "write",
		actions: "write",
		checks: "read",
		workflows: "write",
	}),
});

/** The permissions a role mints with. */
export function permissionsFor(role: RoleName): Permissions {
	return ROLES[role];
}

/**
 * True when `granted` covers every permission in `wanted` at the same or a
 * higher level. Used to check a role against what an installation was granted
 * and a minted token against what was asked for.
 */
export function permissionsCover(
	granted: Readonly<Record<string, string | undefined>>,
	wanted: Readonly<Record<string, string | undefined>>,
): boolean {
	// Walk the wanted set's own keys, not a fixed list, so a permission or
	// level agent-gh doesn't know (say, "administration" or "admin") is never
	// silently treated as covered.
	for (const [name, want] of Object.entries(wanted)) {
		if (want === undefined) continue;
		const have = Object.hasOwn(granted, name) ? granted[name] : undefined;
		if (have === undefined) return false;
		if (have === want) continue;
		const haveRank = (PERMISSION_LEVELS as readonly string[]).indexOf(have);
		const wantRank = (PERMISSION_LEVELS as readonly string[]).indexOf(want);
		if (haveRank === -1 || wantRank === -1 || haveRank < wantRank) return false;
	}
	return true;
}
