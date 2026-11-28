/**
 * Webhook payloads shaped like the examples in GitHub's "Webhook events and
 * payloads" docs for `installation` and `installation_repositories`, trimmed
 * of fields the broker never reads but keeping their neighbours so parsing is
 * tested against realistic objects. Real deliveries get compared against
 * these in milestone 7.
 */

export const SENDER = {
	login: "octocat",
	id: 1,
	node_id: "MDQ6VXNlcjE=",
	type: "User",
	site_admin: false,
};

export interface FixtureRepo {
	id: number;
	full_name: string;
}

export function repo(id: number, fullName: string) {
	const [, name] = fullName.split("/");
	return {
		id,
		node_id: `R_kgDO${id}`,
		name,
		full_name: fullName,
		private: true,
	};
}

export function installationObject(
	id: number,
	opts: { login?: string; type?: string; suspended?: boolean } = {},
) {
	const login = opts.login ?? "acme";
	const type = opts.type ?? "Organization";
	return {
		id,
		client_id: "Iv23liTESTCLIENT01",
		account: {
			login,
			id: 9000 + id,
			node_id: "MDEyOk9yZ2FuaXphdGlvbjE=",
			type,
			site_admin: false,
		},
		repository_selection: "selected",
		access_tokens_url: `https://api.github.com/app/installations/${id}/access_tokens`,
		repositories_url: "https://api.github.com/installation/repositories",
		html_url: `https://github.com/organizations/${login}/settings/installations/${id}`,
		app_id: 42,
		app_slug: "agent-gh",
		target_id: 9000 + id,
		target_type: type,
		permissions: {
			actions: "write",
			checks: "read",
			contents: "write",
			issues: "write",
			metadata: "read",
			pull_requests: "write",
			workflows: "write",
		},
		events: [],
		created_at: "2026-11-28T12:00:00.000Z",
		updated_at: "2026-11-28T12:00:00.000Z",
		single_file_name: null,
		has_multiple_single_files: false,
		single_file_paths: [],
		suspended_by: opts.suspended ? SENDER : null,
		suspended_at: opts.suspended ? "2026-11-28T12:30:00.000Z" : null,
	};
}

export function installationEvent(
	action: string,
	installationId: number,
	repos: ReturnType<typeof repo>[] = [],
	opts: Parameters<typeof installationObject>[1] = {},
) {
	return {
		action,
		installation: installationObject(installationId, opts),
		repositories: repos,
		requester: null,
		sender: SENDER,
	};
}

export function installationRepositoriesEvent(
	action: "added" | "removed",
	installationId: number,
	repos: ReturnType<typeof repo>[],
	opts: Parameters<typeof installationObject>[1] = {},
) {
	return {
		action,
		installation: installationObject(installationId, opts),
		repository_selection: "selected",
		repositories_added: action === "added" ? repos : [],
		repositories_removed: action === "removed" ? repos : [],
		requester: null,
		sender: SENDER,
	};
}
