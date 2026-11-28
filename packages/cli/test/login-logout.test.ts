import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { run } from "../src/cli.ts";
import { machineName } from "../src/commands.ts";
import { readState } from "../src/state.ts";
import { FakeBroker } from "./fake-broker.ts";
import { json, tempHome, testContext } from "./helpers.ts";

let cleanup: () => void = () => {};
afterEach(() => cleanup());

function setup() {
	const t = tempHome();
	cleanup = t.cleanup;
	const broker = new FakeBroker();
	const ctx = testContext(t.env, { fetch: broker.fetch });
	broker.now = ctx.now;
	const stateFile = join(t.home, ".config", "agent-gh", "sessions.json");
	const list = () => ctx.git(["config", "--global", "--list"]).stdout;
	const login = (...extra: string[]) =>
		run(
			[
				"login",
				"--repo",
				"acme/docs",
				"--role",
				"contributor",
				"--broker",
				"https://broker.test",
				...extra,
			],
			ctx,
		);
	return { ...t, broker, ctx, stateFile, list, login };
}

describe("login", () => {
	it("prints the code and link, waits for approval, then sets up git and gh", async () => {
		const s = setup();
		s.broker.pendingPolls = 2;
		expect(await s.login()).toBe(0);
		expect(s.ctx.out.stderr).toContain("https://broker.test/device?user_code=BCDF-GHJK");
		expect(s.ctx.out.stderr).toContain("BCDF-GHJK");
		expect(s.ctx.out.stdout).toContain(
			"Logged in to acme/docs as contributor, approved by octocat",
		);
		expect(s.ctx.out.stdout).toContain(`export PATH="${join(s.home, ".agent-gh", "bin")}:$PATH"`);
		// It polled at the interval: three polls, 5 s apart.
		expect(s.ctx.sleeps).toEqual([5000, 5000, 5000]);
		expect(s.broker.calls).toContain(
			'device/code {"repo":"acme/docs","role":"contributor","machine":"test-box"}',
		);
		const session = readState(s.stateFile).sessions["acme/docs"];
		expect(session).toMatchObject({
			repo: "acme/docs",
			role: "contributor",
			broker: "https://broker.test",
			approver: "octocat",
			tokens: [],
		});
		expect(session?.expires_at).toBe("2026-11-28T20:00:15Z");
		expect(statSync(s.stateFile).mode & 0o777).toBe(0o600);
		expect(s.list()).toContain("credential.https://github.com/acme/docs.git.helper=!");
		expect(readFileSync(join(s.home, ".agent-gh", "bin", "gh"), "utf8")).toContain("token --for");
	});

	it("slows down when the broker says so", async () => {
		const s = setup();
		let polls = 0;
		const base = s.broker.fetch;
		s.ctx.fetch = async (input, init) => {
			const url = String(input instanceof Request ? input.url : input);
			if (url.endsWith("/device/token") && polls++ === 0)
				return json(400, { error: "slow_down", interval: 15 });
			return base(input, init);
		};
		s.broker.pendingPolls = 1;
		expect(await s.login()).toBe(0);
		expect(s.ctx.sleeps).toEqual([5000, 15000, 15000]);
	});

	it("keeps waiting through a dropped connection", async () => {
		const s = setup();
		let polls = 0;
		const base = s.broker.fetch;
		s.ctx.fetch = async (input, init) => {
			const url = String(input instanceof Request ? input.url : input);
			if (url.endsWith("/device/token") && polls++ === 0) throw new TypeError("fetch failed");
			return base(input, init);
		};
		expect(await s.login()).toBe(0);
	});

	it("stops on denial or expiry, and writes nothing", async () => {
		for (const error of ["access_denied", "expired_token"]) {
			const s = setup();
			const base = s.broker.fetch;
			s.ctx.fetch = async (input, init) => {
				const url = String(input instanceof Request ? input.url : input);
				if (url.endsWith("/device/token")) return json(400, { error });
				return base(input, init);
			};
			const before = s.list();
			expect(await s.login(), error).toBe(1);
			expect(s.ctx.out.stderr).toMatch(error === "access_denied" ? /was denied/ : /code expired/);
			expect(existsSync(s.stateFile)).toBe(false);
			expect(s.list()).toBe(before);
			expect(existsSync(join(s.home, ".agent-gh"))).toBe(false);
			cleanup();
		}
	});

	it("gives up when the code runs out while the broker keeps saying pending", async () => {
		const s = setup();
		s.broker.pendingPolls = 1000;
		expect(await s.login()).toBe(1);
		expect(s.ctx.out.stderr).toContain("code expired");
		expect(s.ctx.sleeps.length).toBe(120);
	});

	it("ends a session the broker approved for another repo", async () => {
		const s = setup();
		s.broker.repo = "acme/other";
		expect(await s.login()).toBe(1);
		expect(s.ctx.out.stderr).toContain("approved acme/other (contributor), not acme/docs");
		expect(s.broker.sessionEnded).toBe(true);
		expect(existsSync(s.stateFile)).toBe(false);
	});

	it("ends the old session when logging in to the same repo again", async () => {
		const s = setup();
		expect(await s.login()).toBe(0);
		await run(["token", "--repo", "acme/docs"], s.ctx);
		const oldToken = `agh_${"S".repeat(43)}`;
		expect(s.broker.liveTokens.has("ghs_fake1")).toBe(true);
		s.broker.sessionToken = `agh_${"T".repeat(43)}`;
		s.broker.pendingPolls = 0;
		// The fake checks the bearer, so ending the old session must use the old token.
		const ended: string[] = [];
		const base = s.broker.fetch;
		s.ctx.fetch = async (input, init) => {
			const req = new Request(input, init);
			if (req.method === "DELETE" && req.url.endsWith("/session"))
				ended.push(req.headers.get("authorization") ?? "");
			return base(req);
		};
		const before = s.list();
		expect(await s.login()).toBe(0);
		expect(ended).toEqual([`Bearer ${oldToken}`]);
		expect(s.broker.liveTokens.has("ghs_fake1")).toBe(false);
		expect(s.list()).toBe(before);
		expect(readState(s.stateFile).sessions["acme/docs"]?.session_token).toBe(s.broker.sessionToken);
	});

	it("undoes the git config and ends the session when it can't finish setting up", async () => {
		const s = setup();
		const before = s.list();
		mkdirSync(join(s.home, ".agent-gh", "bin"), { recursive: true });
		writeFileSync(join(s.home, ".agent-gh", "bin", "gh"), "#!/bin/sh\necho mine\n", {
			mode: 0o755,
		});
		expect(await s.login()).toBe(1);
		expect(s.ctx.out.stderr).toContain("agent-gh didn't write it");
		expect(s.list()).toBe(before);
		expect(s.broker.sessionEnded).toBe(true);
		expect(existsSync(s.stateFile)).toBe(false);
	});

	it("sends a printable machine name, or none", () => {
		expect(machineName("laptop.local")).toBe("laptop.local");
		expect(machineName("bad\u001bname")).toBe("bad name");
		expect(machineName("x".repeat(300))).toBe("x".repeat(100));
		expect(machineName("")).toBe(undefined);
	});
});

describe("logout", () => {
	it("revokes live tokens first, then ends the session, then removes the git config and shim", async () => {
		const s = setup();
		s.ctx.git(["config", "--global", "user.name", "Someone"]);
		const before = s.list();
		expect(await s.login()).toBe(0);
		await run(["token", "--repo", "acme/docs"], s.ctx);
		s.broker.calls = [];
		expect(await run(["logout"], s.ctx)).toBe(0);
		expect(s.broker.calls).toEqual(["DELETE /installation/token", "DELETE /session"]);
		expect(s.broker.liveTokens.size).toBe(0);
		expect(s.broker.sessionEnded).toBe(true);
		expect(s.list()).toBe(before);
		expect(existsSync(s.stateFile)).toBe(false);
		expect(existsSync(join(s.home, ".agent-gh"))).toBe(false);
	});

	it("with --repo, leaves the other sessions and the shim", async () => {
		const s = setup();
		expect(await s.login()).toBe(0);
		s.broker.repo = "acme/wiki";
		s.broker.pendingPolls = 0;
		expect(
			await run(
				[
					"login",
					"--repo",
					"acme/wiki",
					"--role",
					"contributor",
					"--broker",
					"https://broker.test",
				],
				s.ctx,
			),
		).toBe(0);
		expect(await run(["logout", "--repo", "acme/docs"], s.ctx)).toBe(0);
		expect(Object.keys(readState(s.stateFile).sessions)).toEqual(["acme/wiki"]);
		expect(s.list()).not.toContain("acme/docs");
		expect(s.list()).toContain("acme/wiki");
		expect(existsSync(join(s.home, ".agent-gh", "bin", "gh"))).toBe(true);
		expect(await run(["logout", "--repo", "acme/docs"], s.ctx)).toBe(1);
	});

	it("cleans up locally even when the broker is down, and says what it couldn't do", async () => {
		const s = setup();
		const before = s.list();
		expect(await s.login()).toBe(0);
		s.ctx.fetch = async () => {
			throw new TypeError("fetch failed");
		};
		expect(await run(["logout"], s.ctx)).toBe(1);
		expect(s.ctx.out.stderr).toMatch(
			/couldn't end the session for acme\/docs at the broker \(it ends on its own at 2026-11-28T20:00:\d\dZ\): Can't reach/,
		);
		expect(s.list()).toBe(before);
		expect(existsSync(s.stateFile)).toBe(false);
	});
});

describe("git-credential", () => {
	it("stops git with quit=1 when the sessions file can't be trusted", async () => {
		const s = setup();
		expect(await s.login()).toBe(0);
		chmodSync(s.stateFile, 0o644);
		const ctx = testContext(s.env, {
			stdin: "protocol=https\nhost=github.com\npath=acme/docs.git\n\n",
		});
		expect(await run(["git-credential", "get"], ctx)).toBe(0);
		expect(ctx.out.stdout).toBe("quit=1\n");
		expect(ctx.out.stderr).toContain("can be read by other users");
	});

	it("says nothing for hosts and repos it doesn't serve, and ignores store", async () => {
		const s = setup();
		expect(await s.login()).toBe(0);
		for (const stdin of [
			"protocol=https\nhost=gitlab.com\npath=acme/docs.git\n\n",
			"protocol=https\nhost=github.com\n\n",
			"protocol=https\nhost=github.com\npath=acme/other.git\n\n",
		]) {
			const ctx = testContext(s.env, { stdin, fetch: s.broker.fetch });
			expect(await run(["git-credential", "get"], ctx)).toBe(0);
			expect(ctx.out.stdout, stdin).toBe("");
		}
		const store = testContext(s.env, {
			stdin: "protocol=https\nhost=github.com\npath=acme/docs.git\npassword=x\n\n",
		});
		expect(await run(["git-credential", "store"], store)).toBe(0);
		expect(s.broker.mints).toBe(0);
		expect(await run(["git-credential", "frob"], store)).toBe(2);
	});
});

describe("status", () => {
	it("lists sessions without calling the broker", async () => {
		const s = setup();
		expect(await s.login()).toBe(0);
		await run(["token", "--repo", "acme/docs"], s.ctx);
		s.broker.calls = [];
		s.ctx.out.stdout = "";
		expect(await run(["status"], s.ctx)).toBe(0);
		expect(s.ctx.out.stdout).toContain("acme/docs  contributor  approved by octocat");
		expect(s.ctx.out.stdout).toContain("token    cached, expires in 1h 0m");
		expect(s.ctx.out.stdout).toContain("git      uses agent-gh");
		s.ctx.out.stdout = "";
		expect(await run(["status", "--json"], s.ctx)).toBe(0);
		const parsed = JSON.parse(s.ctx.out.stdout);
		expect(parsed.sessions[0]).toMatchObject({
			repo: "acme/docs",
			git_configured: true,
			session_active: true,
		});
		expect(s.ctx.out.stdout).not.toContain("ghs_");
		expect(s.ctx.out.stdout).not.toContain("agh_");
		expect(s.broker.calls).toEqual([]);
	});
});
