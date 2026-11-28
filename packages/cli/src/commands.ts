import { parseArgs } from "node:util";
import type { RoleName } from "@agent-gh/shared";
import { endSession, pollDeviceToken, requestDeviceCode, revokeGitHubToken } from "./broker.ts";
import { readConfig, resolveBroker, resolveGitHubApi } from "./config.ts";
import { isMachineName, isRoleName, MACHINE_NAME_MAX_LENGTH, ROLE_NAMES } from "./constants.ts";
import type { Context } from "./context.ts";
import { formatCredential, parseCredential, repoFromCredential } from "./credential.ts";
import { CliError, printable, TryLaterError, UsageError } from "./errors.ts";
import {
	gitConfigured,
	helperValue,
	mergeGitRecords,
	removeGitConfig,
	writeGitConfig,
} from "./git-config.ts";
import { type Paths, pathsFrom } from "./paths.ts";
import {
	ghRepoFlag,
	isRepoFullName,
	repoFromGhRepoFlag,
	repoFromRemoteUrl,
	repoKey,
} from "./repo.ts";
import { findRealGh, installShim, removeShim, shimFirstOnPath } from "./shim.ts";
import { readState, type StoredSession, updateState } from "./state.ts";
import { liveTokens, tokenFor } from "./tokens.ts";

type Options = NonNullable<Parameters<typeof parseArgs>[0]>["options"];

function parse<O extends Options>(argv: string[], options: O) {
	try {
		return parseArgs({ args: argv, options, allowPositionals: false, strict: true });
	} catch (err) {
		throw new UsageError((err as Error).message);
	}
}

function requireRepo(value: string | undefined): string {
	if (value === undefined) throw new UsageError("--repo owner/name is required.");
	if (!isRepoFullName(value)) throw new UsageError(`--repo must be owner/name, not "${value}".`);
	return value;
}

function iso(ms: number): string {
	return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** "in 7h 58m", "in 3m", "ended". */
function until(ms: number, now: number): string {
	const left = Math.floor((ms - now) / 60_000);
	if (left < 0) return "ended";
	const h = Math.floor(left / 60);
	return h > 0 ? `in ${h}h ${left % 60}m` : `in ${left}m`;
}

/** The machine name shown to the approver: the hostname, made printable and short. */
export function machineName(hostname: string): string | undefined {
	const name = printable(hostname, MACHINE_NAME_MAX_LENGTH)
		.trim()
		.slice(0, MACHINE_NAME_MAX_LENGTH)
		.trim();
	return isMachineName(name) ? name : undefined;
}

function pathHint(ctx: Context, paths: Paths): string | null {
	if (shimFirstOnPath(ctx.env.PATH, paths.shim)) return null;
	return `For gh, put the shim first on PATH: export PATH="${paths.binDir}:$PATH"`;
}

// ── login ────────────────────────────────────────────────────────────────

export async function login(ctx: Context, argv: string[]): Promise<number> {
	const { values } = parse(argv, {
		repo: { type: "string" },
		role: { type: "string" },
		broker: { type: "string" },
		machine: { type: "string" },
	});
	const repo = requireRepo(values.repo);
	if (!isRoleName(values.role)) {
		throw new UsageError(`--role must be one of ${ROLE_NAMES.join(", ")}.`);
	}
	const role: RoleName = values.role;
	const paths = pathsFrom(ctx.env);
	const config = readConfig(paths.configFile);
	const broker = resolveBroker(values.broker, ctx.env, config, paths.configFile);
	const githubApi = resolveGitHubApi(config);
	const machine = values.machine ?? machineName(ctx.hostname());
	if (machine !== undefined && !isMachineName(machine)) {
		throw new UsageError(
			`--machine must be one line of up to ${MACHINE_NAME_MAX_LENGTH} printable characters.`,
		);
	}
	// Fail on a bad state file before a human spends time approving.
	readState(paths.stateFile);

	const code = await requestDeviceCode(ctx, broker, {
		repo,
		role,
		...(machine ? { machine } : {}),
	});
	const link = printable(code.verification_uri_complete ?? code.verification_uri, 500);
	ctx.io.stderr(
		`To let this agent use ${repo} as ${role}, a person with access to it opens:\n\n  ${link}\n\nand checks that the page shows the code ${printable(code.user_code, 20)}\n\nWaiting for approval (the code expires ${until(ctx.now() + code.expires_in * 1000, ctx.now())})…\n`,
	);

	const deadline = ctx.now() + code.expires_in * 1000;
	let interval = Math.max(1, code.interval);
	let approved:
		| Extract<Awaited<ReturnType<typeof pollDeviceToken>>, { kind: "approved" }>["session"]
		| null = null;
	while (!approved) {
		if (ctx.now() >= deadline)
			throw new CliError("The code expired before anyone approved it. Run login again.");
		await ctx.sleep(interval * 1000);
		let poll: Awaited<ReturnType<typeof pollDeviceToken>>;
		try {
			poll = await pollDeviceToken(ctx, broker, code.device_code);
		} catch (err) {
			// A dropped connection mid-wait shouldn't lose the login.
			if (err instanceof TryLaterError) {
				interval = Math.min(interval + 5, 60);
				continue;
			}
			throw err;
		}
		if (poll.kind === "approved") approved = poll.session;
		else if (poll.kind === "slow_down") interval = poll.interval ?? Math.min(interval + 5, 60);
		else if (poll.kind === "denied") throw new CliError(`The login for ${repo} was denied.`);
		else if (poll.kind === "expired")
			throw new CliError("The code expired before anyone approved it. Run login again.");
	}
	if (repoKey(approved.repo) !== repoKey(repo) || approved.role !== role) {
		await endSession(ctx, broker, approved.access_token).catch(() => {});
		throw new CliError(
			`The broker approved ${approved.repo} (${approved.role}), not ${repo} (${role}); logged out of it.`,
		);
	}

	const key = repoKey(approved.repo);
	const helper = helperValue(ctx.selfCommand);
	let records: ReturnType<typeof writeGitConfig> = [];
	try {
		records = writeGitConfig(ctx.git, approved.repo, helper);
		installShim(paths.shim, ctx.selfCommand);
	} catch (err) {
		// Leave nothing half set up: no git config, no session.
		removeGitConfig(ctx.git, records);
		await endSession(ctx, broker, approved.access_token).catch(() => {});
		throw err;
	}

	const now = ctx.now();
	const session: StoredSession = {
		repo: approved.repo,
		role: approved.role,
		broker,
		github_api: githubApi,
		session_token: approved.access_token,
		session_id: approved.session_id,
		approver: approved.approver,
		expires_at: iso(now + approved.expires_in * 1000),
		created_at: iso(now),
		git: records,
		tokens: [],
	};
	let replaced: StoredSession | undefined;
	updateState(paths.stateFile, (state) => {
		replaced = state.sessions[key];
		if (replaced) session.git = mergeGitRecords(replaced.git, records);
		state.sessions[key] = session;
	});
	// A login over an existing session for the repo ends the old one.
	if (replaced) await endRemote(ctx, replaced);

	ctx.io.stdout(
		`Logged in to ${approved.repo} as ${approved.role}, approved by ${printable(approved.approver, 100)}. The session ends ${until(Date.parse(session.expires_at), now)}.\ngit now gets tokens from agent-gh for ${approved.repo}.\n`,
	);
	const hint = pathHint(ctx, paths);
	if (hint) ctx.io.stdout(`${hint}\n`);
	return 0;
}

/** Revokes the session's live GitHub tokens, then ends it at the broker. Returns problems as text. */
async function endRemote(ctx: Context, session: StoredSession): Promise<string[]> {
	const problems: string[] = [];
	// Tokens first: one handed out keeps working for up to an hour after the
	// session ends.
	for (const token of liveTokens(session.tokens, ctx.now())) {
		try {
			await revokeGitHubToken(ctx, session.github_api, token.value);
		} catch (err) {
			problems.push(
				`couldn't revoke a GitHub token for ${session.repo} (it expires at ${token.expires_at}): ${(err as Error).message}`,
			);
		}
	}
	try {
		await endSession(ctx, session.broker, session.session_token);
	} catch (err) {
		problems.push(
			`couldn't end the session for ${session.repo} at the broker (it ends on its own at ${session.expires_at}): ${(err as Error).message}`,
		);
	}
	return problems;
}

// ── logout ───────────────────────────────────────────────────────────────

export async function logout(ctx: Context, argv: string[]): Promise<number> {
	const { values } = parse(argv, { repo: { type: "string" } });
	const paths = pathsFrom(ctx.env);
	const state = readState(paths.stateFile);
	const keys =
		values.repo === undefined ? Object.keys(state.sessions) : [repoKey(requireRepo(values.repo))];
	if (keys.length === 0) {
		ctx.io.stdout("Not logged in.\n");
		removeShim(paths.shim);
		return 0;
	}
	const problems: string[] = [];
	for (const key of keys) {
		const session = state.sessions[key];
		if (!session) {
			ctx.io.stderr(`agent-gh: not logged in to ${values.repo}.\n`);
			return 1;
		}
		problems.push(...(await endRemote(ctx, session)));
		removeGitConfig(ctx.git, session.git);
		const left = updateState(paths.stateFile, (s) => {
			delete s.sessions[key];
		});
		if (Object.keys(left.sessions).length === 0) removeShim(paths.shim);
		ctx.io.stdout(`Logged out of ${session.repo}.\n`);
	}
	for (const problem of problems) ctx.io.stderr(`agent-gh: ${problem}\n`);
	return problems.length > 0 ? 1 : 0;
}

// ── status ───────────────────────────────────────────────────────────────

export function status(ctx: Context, argv: string[]): number {
	const { values } = parse(argv, { json: { type: "boolean" } });
	const paths = pathsFrom(ctx.env);
	const now = ctx.now();
	const sessions = Object.values(readState(paths.stateFile).sessions);
	const helper = helperValue(ctx.selfCommand);
	const rows = sessions.map((s) => {
		const token = liveTokens(s.tokens, now).at(-1);
		return {
			repo: s.repo,
			role: s.role,
			approver: s.approver,
			broker: s.broker,
			session_expires_at: s.expires_at,
			session_active: Date.parse(s.expires_at) > now,
			token_expires_at: token?.expires_at ?? null,
			git_configured: gitConfigured(ctx.git, s.repo, helper),
		};
	});
	if (values.json) {
		ctx.io.stdout(
			`${JSON.stringify({ sessions: rows, gh_shim_on_path: shimFirstOnPath(ctx.env.PATH, paths.shim) }, null, 2)}\n`,
		);
		return rows.length > 0 ? 0 : 1;
	}
	if (rows.length === 0) {
		ctx.io.stdout("Not logged in.\n");
		return 1;
	}
	for (const r of rows) {
		ctx.io.stdout(
			[
				`${r.repo}  ${r.role}  approved by ${printable(r.approver, 100)}`,
				`  broker   ${r.broker}`,
				`  session  ${r.session_active ? `ends ${until(Date.parse(r.session_expires_at), now)} (${r.session_expires_at})` : `ended ${r.session_expires_at}; log in again`}`,
				`  token    ${r.token_expires_at ? `cached, expires ${until(Date.parse(r.token_expires_at), now)}` : "none cached"}`,
				`  git      ${r.git_configured ? "uses agent-gh" : "not set up; log in again"}`,
				"",
			].join("\n"),
		);
	}
	const hint = pathHint(ctx, paths);
	ctx.io.stdout(hint ? `gh: ${hint}\n` : `gh: the agent-gh shim is first on PATH.\n`);
	return 0;
}

// ── token ────────────────────────────────────────────────────────────────

/** The repo a gh call is about: -R/--repo, then GH_REPO, then the origin remote here. */
function repoForGh(ctx: Context, ghArgs: string[]): string | null {
	const flag = ghRepoFlag(ghArgs) ?? ctx.env.GH_REPO;
	if (flag) {
		let repo: string | null;
		try {
			repo = repoFromGhRepoFlag(flag);
		} catch (err) {
			throw new CliError((err as Error).message);
		}
		if (!repo) throw new CliError(`"${printable(flag, 100)}" isn't a github.com repo.`);
		return repo;
	}
	const origin = ctx.git(["remote", "get-url", "origin"], { cwd: ctx.cwd });
	return origin.status === 0 ? repoFromRemoteUrl(origin.stdout.trim()) : null;
}

export async function token(ctx: Context, argv: string[]): Promise<number> {
	const paths = pathsFrom(ctx.env);
	let key: string;
	if (argv[0] === "--for") {
		// From the gh shim: everything after --for is gh's own arguments.
		const sessions = readState(paths.stateFile).sessions;
		const repo = repoForGh(ctx, argv.slice(1));
		if (repo) {
			key = repoKey(repo);
			if (!sessions[key]) {
				throw new CliError(
					`gh is about to use ${repo}, and agent-gh has no session for it. Run agent-gh login --repo ${repo} --role ROLE.`,
				);
			}
		} else {
			const only = Object.keys(sessions);
			if (only.length !== 1 || !only[0]) {
				throw new CliError(
					"agent-gh can't tell which repo this gh call is for. Run it inside a clone, or pass -R owner/name.",
				);
			}
			// Outside a repo with one session (gh --version, gh api …): use that one.
			key = only[0];
		}
	} else {
		const { values } = parse(argv, { repo: { type: "string" } });
		key = repoKey(requireRepo(values.repo));
		if (!readState(paths.stateFile).sessions[key]) {
			throw new CliError(
				`No agent-gh session for ${values.repo}. Run agent-gh login --repo ${values.repo} --role ROLE.`,
			);
		}
	}
	const t = await tokenFor(ctx, paths.stateFile, key);
	ctx.io.stdout(`${t.value}\n`);
	return 0;
}

// ── git-credential ───────────────────────────────────────────────────────

export async function gitCredential(ctx: Context, argv: string[]): Promise<number> {
	const operation = argv[0];
	if (argv.length !== 1 || !["get", "store", "erase"].includes(operation ?? "")) {
		throw new UsageError("git-credential takes one of get, store or erase (git runs it).");
	}
	const fields = parseCredential(await ctx.io.readStdin());
	const repo = repoFromCredential(fields);
	// Not ours to answer (another host, no path): say nothing, git moves on.
	if (!repo || operation === "store") return 0;
	const paths = pathsFrom(ctx.env);
	const key = repoKey(repo);

	if (operation === "erase") {
		// git erases a credential it was refused with: drop it from the cache
		// (logout still revokes it), so the next get mints a fresh one.
		updateState(paths.stateFile, (state) => {
			const cached = state.sessions[key]?.tokens.at(-1);
			if (cached && cached.value === fields.password) cached.refused = true;
		});
		return 0;
	}

	try {
		if (!readState(paths.stateFile).sessions[key]) return 0;
		const t = await tokenFor(ctx, paths.stateFile, key);
		ctx.io.stdout(
			formatCredential({
				username: "x-access-token",
				password: t.value,
				password_expiry_utc: String(Math.floor(Date.parse(t.expires_at) / 1000)),
			}),
		);
	} catch (err) {
		if (!(err instanceof CliError)) throw err;
		ctx.io.stderr(`agent-gh: ${err.message}\n`);
		// Stop git here instead of prompting for a password nobody will type.
		ctx.io.stdout(formatCredential({ quit: "1" }));
	}
	return 0;
}

// ── which-gh ─────────────────────────────────────────────────────────────

export function whichGh(ctx: Context, argv: string[]): number {
	if (argv.length > 0) throw new UsageError("which-gh takes no arguments.");
	ctx.io.stdout(`${findRealGh(ctx.env.PATH, pathsFrom(ctx.env).shim)}\n`);
	return 0;
}
