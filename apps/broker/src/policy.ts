import type { RoleName } from "@agent-gh/shared";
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
