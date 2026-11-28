import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { run } from "../src/cli.ts";
import { readState, updateState } from "../src/state.ts";
import { FakeBroker } from "./fake-broker.ts";
import { json, tempHome, testContext } from "./helpers.ts";

let cleanup: () => void = () => {};
afterEach(() => cleanup());

/** Logs in against the in-memory fake broker and returns the context. */
async function loggedIn() {
	const t = tempHome();
	cleanup = t.cleanup;
	const broker = new FakeBroker();
	const ctx = testContext(t.env, { fetch: broker.fetch });
	broker.now = ctx.now;
	const code = await run(
		["login", "--repo", "acme/docs", "--role", "contributor", "--broker", "https://broker.test"],
		ctx,
	);
	expect(code, ctx.out.stderr).toBe(0);
	const stateFile = join(t.home, ".config", "agent-gh", "sessions.json");
	const token = async () => {
		ctx.out.stdout = "";
		ctx.out.stderr = "";
		const c = await run(["token", "--repo", "acme/docs"], ctx);
		return { code: c, stdout: ctx.out.stdout.trim(), stderr: ctx.out.stderr };
	};
	return { ...t, broker, ctx, stateFile, token };
}

describe("tokens", () => {
	it("caches a token until 10 minutes before it expires", async () => {
		const s = await loggedIn();
		expect((await s.token()).stdout).toBe("ghs_fake1");
		s.ctx.clock.ms += 49 * 60 * 1000;
		expect((await s.token()).stdout).toBe("ghs_fake1");
		s.ctx.clock.ms += 60 * 1000 + 1; // 10 minutes left, minus a moment
		expect((await s.token()).stdout).toBe("ghs_fake2");
		expect(s.broker.mints).toBe(2);
		// Both stay on file until they expire, so logout can revoke both.
		expect(readState(s.stateFile).sessions["acme/docs"]?.tokens.map((t) => t.value)).toEqual([
			"ghs_fake1",
			"ghs_fake2",
		]);
		s.ctx.clock.ms += 15 * 60 * 1000;
		expect((await s.token()).stdout).toBe("ghs_fake2");
		s.ctx.clock.ms += 40 * 60 * 1000;
		await s.token();
		expect(readState(s.stateFile).sessions["acme/docs"]?.tokens.map((t) => t.value)).toEqual([
			"ghs_fake2",
			"ghs_fake3",
		]);
	});

	it("waits out a 429 as long as Retry-After says, once", async () => {
		const s = await loggedIn();
		s.broker.tokenReplies.push(() => json(429, { error: "rate_limited" }, { "retry-after": "7" }));
		expect((await s.token()).stdout).toBe("ghs_fake1");
		expect(s.ctx.sleeps.at(-1)).toBe(7000);

		s.ctx.clock.ms += 3600 * 1000;
		const limited = () =>
			json(
				429,
				{ error: "rate_limited", error_description: "Too many token requests." },
				{ "retry-after": "60" },
			);
		s.broker.tokenReplies.push(limited, limited);
		const out = await s.token();
		expect(out.code).toBe(1);
		expect(out.stderr).toContain("Too many token requests. Try again in 60 s.");
	});

	it("says to log in again when the session can't give tokens any more", async () => {
		for (const [status, error] of [
			[401, "session_revoked"],
			[401, "session_expired"],
			[401, "invalid_token"],
			[403, "repo_not_installed"],
			[403, "role_not_allowed"],
		] as const) {
			const s = await loggedIn();
			s.broker.tokenReplies.push(() =>
				json(status, { error, error_description: `nope: ${error}` }),
			);
			const out = await s.token();
			expect(out.code, error).toBe(1);
			expect(out.stderr, error).toContain(
				`nope: ${error} Run agent-gh login --repo acme/docs --role contributor.`,
			);
			cleanup();
		}
	});

	it("says to try later when the broker or GitHub fails", async () => {
		for (const [status, error] of [
			[403, "installation_suspended"],
			[502, "github_error"],
			[500, "internal"],
		] as const) {
			const s = await loggedIn();
			s.broker.tokenReplies.push(() =>
				json(status, { error, error_description: `later: ${error}` }),
			);
			const out = await s.token();
			expect(out.code, error).toBe(1);
			expect(out.stderr, error).toContain(`later: ${error}`);
			expect(out.stderr, error).not.toContain("login");
			cleanup();
		}
		const s = await loggedIn();
		s.ctx.fetch = async () => {
			throw new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED") });
		};
		const out = await s.token();
		expect(out.stderr).toContain("Can't reach https://broker.test: connect ECONNREFUSED");
	});

	it("refuses a token for another repo or role", async () => {
		const s = await loggedIn();
		s.broker.repo = "acme/other";
		const out = await s.token();
		expect(out.code).toBe(1);
		expect(out.stderr).toContain("not using it");
		expect(readState(s.stateFile).sessions["acme/docs"]?.tokens).toEqual([]);
	});

	it("refuses a malformed token reply", async () => {
		const s = await loggedIn();
		s.broker.tokenReplies.push(() =>
			json(200, {
				token: "ghs_x\nhost=evil",
				expires_at: "2026-11-28T13:00:00Z",
				repo: "acme/docs",
				role: "contributor",
			}),
		);
		const out = await s.token();
		expect(out.code).toBe(1);
		expect(out.stderr).toContain("doesn't understand");
	});

	it("takes back a token minted while a logout ran, instead of handing it out", async () => {
		const s = await loggedIn();
		const base = s.broker.fetch;
		s.ctx.fetch = async (input, init) => {
			const req = new Request(input, init);
			const reply = await base(req);
			if (req.method === "POST" && req.url.endsWith("/token")) {
				updateState(s.stateFile, (state) => {
					delete state.sessions["acme/docs"];
				});
			}
			return reply;
		};
		const out = await s.token();
		expect(out.code).toBe(1);
		expect(out.stdout).toBe("");
		expect(out.stderr).toContain("ended");
		expect(s.broker.liveTokens.size).toBe(0);
	});

	it("doesn't call the broker once the session has run out", async () => {
		const s = await loggedIn();
		s.ctx.clock.ms += 9 * 3600 * 1000;
		const out = await s.token();
		expect(out.stderr).toContain("has ended. Run agent-gh login");
		expect(s.broker.mints).toBe(0);
	});

	it("strips control characters from what the broker says", async () => {
		const s = await loggedIn();
		s.broker.tokenReplies.push(() =>
			json(502, { error: "github_error", error_description: "bad\u001b[2Jthing\nnext" }),
		);
		const out = await s.token();
		expect(out.stderr).toContain("bad [2Jthing next");
		expect(out.stderr).not.toContain("\u001b");
	});
});
