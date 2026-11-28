/**
 * The roles an agent can ask for on a repo. Each maps to a set of GitHub App
 * permissions at mint time (milestone 2). The D1 schema constrains the `role`
 * columns to exactly this list, and a broker test keeps the two in sync.
 */
export const ROLE_NAMES = ["read", "contributor", "maintainer"] as const;

export type RoleName = (typeof ROLE_NAMES)[number];

export function isRoleName(value: unknown): value is RoleName {
	return typeof value === "string" && (ROLE_NAMES as readonly string[]).includes(value);
}
