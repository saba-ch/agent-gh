import { isRoleName, type RoleName } from "@agent-gh/shared";
import type { RepoPermission } from "./github/client.ts";

/**
 * Built-in approval policy: the repo permission a human must hold on GitHub
 * to approve a login for each role. An org-level agent-gh.yml comes after
 * the MVP.
 */
export const APPROVER_PERMISSION: Readonly<Record<RoleName, Exclude<RepoPermission, "none">>> =
	Object.freeze({
		read: "read",
		contributor: "write",
		maintainer: "admin",
	});

const RANK: Readonly<Record<RepoPermission, number>> = { none: 0, read: 1, write: 2, admin: 3 };

/** True when `have` is at least the permission the role needs. */
export function mayApprove(have: RepoPermission, role: RoleName): boolean {
	return RANK[have] >= RANK[APPROVER_PERMISSION[role]];
}

/**
 * Which roles agents may hold on a repo. Checked when a login starts and on
 * every token mint, so a policy change takes effect on live sessions at
 * their next mint.
 */
export interface Policy {
	allowsRole(repoFullName: string, role: RoleName): boolean;
}

/** The MVP's policy: every role on every installed repo. agent-gh.yml comes later. */
export const BUILT_IN_POLICY: Policy = Object.freeze({
	allowsRole: (_repoFullName: string, role: RoleName) => isRoleName(role),
});
