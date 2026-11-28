import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { removeRepos } from "../src/registry.ts";
import { completeSignIn, loadWebSession, startSignIn } from "../src/web/session.ts";
import { allRows, resetDb } from "./db.ts";
import {
	ACME,
	formPost,
	type Harness,
	makeHarness,
	ORIGIN,
	poll,
	register,
	startLogin,
} from "./harness.ts";

/**
 * The whole device login as a human sees it: the agent asks for a code, the
 * approver signs in with GitHub on the approval page, reviews the request
 * and approves or denies it, and the agent's poll gets a session or an error.
 */

let h: Harness;

beforeEach(async () => {
	await resetDb();
	h = await makeHarness();
	await register(ACME, h.nowS());
});

/** A browser with a cookie jar, talking to the broker. */
class Browser {
	readonly cookies = new Map<string, string>();
	constructor(readonly harness: Harness) {}

	async get(path: string, init: RequestInit = {}) {
		return this.send(path, { ...init, method: "GET" });
	}

	async post(fields: Record<string, string>, headers: Record<string, string> = {}) {
		return this.send("/device", formPost(fields, { origin: ORIGIN, ...headers }));
	}

	async send(path: string, init: RequestInit) {
		const headers = new Headers(init.headers);
		if (this.cookies.size > 0) {
			headers.set(
				"cookie",
				[...this.cookies].map(([name, value]) => `${name}=${value}`).join("; "),
			);
		}
		const res = await this.harness.request(path, { ...init, headers, redirect: "manual" });
		for (const line of res.headers.getSetCookie()) {
			const [pair = ""] = line.split(";");
			const eq = pair.indexOf("=");
			const name = pair.slice(0, eq);
			const value = pair.slice(eq + 1);
			if (value === "" || /max-age=0/i.test(line)) this.cookies.delete(name);
			else this.cookies.set(name, value);
		}
		return res;
	}

	/** Signs in at GitHub as `login`, starting from the page's sign-in link. */
	async signIn(login: string, userCode?: string) {
		const start = await this.get(
			userCode ? `/device/login?user_code=${userCode}` : "/device/login",
		);
		expect(start.status).toBe(302);
		const callback = this.harness.github.authorize(start.headers.get("location") ?? "", login);
		expect(callback.origin).toBe(ORIGIN);
		const back = await this.get(callback.pathname + callback.search);
		expect(back.status).toBe(303);
		return back;
	}

	async csrf(): Promise<string> {
		const page = await (await this.get("/device")).text();
		const match = page.match(/name="csrf" value="([^"]+)"/);
		if (!match?.[1]) throw new Error("no CSRF token on the page");
		return match[1];
	}

	async decide(userCode: string, decision: "review" | "approve" | "deny") {
		return this.post({ csrf: await this.csrf(), user_code: userCode, decision });
	}
}

async function sessions() {
	return allRows<{ id: string; approver_login: string }>("SELECT id, approver_login FROM sessions");
}

describe("device login, end to end", () => {
	it("works: code, sign-in, review, approve, poll", async () => {
		const agent = await startLogin(
			h,
			{ repo: "acme/docs", role: "contributor", machine: "build-box-3" },
			{ "cf-connecting-ip": "198.51.100.23" },
		);
		const browser = new Browser(h);

		// The link the agent printed shows the code and a sign-in button.
		const link = new URL(agent.verification_uri_complete);
		const landing = await browser.get(link.pathname + link.search);
		expect(landing.status).toBe(200);
		const landingHtml = await landing.text();
		expect(landingHtml).toContain(agent.user_code);
		expect(landingHtml).toContain(`href="/device/login?user_code=${agent.user_code}"`);
		expect(landingHtml).toContain("Only approve a code that your own agent printed");

		// Sign-in goes to GitHub with state and PKCE, and comes back to the code.
		const start = await browser.get(`/device/login?user_code=${agent.user_code}`);
		const authorize = new URL(start.headers.get("location") ?? "");
		expect(authorize.origin + authorize.pathname).toBe("https://github.com/login/oauth/authorize");
		expect(authorize.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/device/callback`);
		expect(authorize.searchParams.get("state")).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
		const callback = h.github.authorize(authorize.toString(), "octocat");
		const back = await browser.get(callback.pathname + callback.search);
		expect(back.status).toBe(303);
		expect(back.headers.get("location")).toBe(`/device?user_code=${agent.user_code}`);

		// Signed in: the code form, filled in.
		const form = await (await browser.get(back.headers.get("location") ?? "")).text();
		expect(form).toContain(`name="user_code" value="${agent.user_code}"`);
		expect(form).toContain("Signed in to GitHub as <strong>octocat</strong>");

		// Review shows what the agent asked for.
		const review = await browser.decide(agent.user_code.toLowerCase().replace("-", ""), "review");
		expect(review.status).toBe(200);
		const reviewHtml = await review.text();
		for (const shown of [
			agent.user_code,
			"acme/docs",
			"contributor",
			"contents write",
			"build-box-3",
			"198.51.100.23",
			"2026-11-28 12:00 UTC",
		]) {
			expect(reviewHtml).toContain(shown);
		}
		expect(reviewHtml).toContain('name="decision" value="approve"');
		expect(reviewHtml).toContain('name="decision" value="deny"');

		// Not approved until Approve is pressed.
		expect((await poll(h, agent.device_code)).body.error).toBe("authorization_pending");

		const approved = await browser.decide(agent.user_code, "approve");
		expect(approved.status).toBe(200);
		expect(await approved.text()).toContain("Approved");

		h.advance(5);
		const { status, body } = await poll(h, agent.device_code);
		expect(status).toBe(200);
		expect(body).toMatchObject({ repo: "acme/docs", role: "contributor", approver: "octocat" });
		expect(await sessions()).toEqual([{ id: body.session_id, approver_login: "octocat" }]);

		// No GitHub token outlived its one use.
		expect(h.github.liveUserTokens.size).toBe(0);
		expect(h.github.liveTokens.size).toBe(0);

		expect(await allRows("SELECT event, actor FROM audit ORDER BY id")).toEqual([
			{ event: "login.approved", actor: "octocat" },
			{ event: "session.created", actor: "octocat" },
		]);
	});

	it("sets a host-only, HttpOnly, Secure, SameSite=Lax cookie that lasts 15 minutes", async () => {
		const browser = new Browser(h);
		const start = await browser.get("/device/login");
		const [cookie = ""] = start.headers.getSetCookie();
		expect(cookie).toMatch(/^__Host-agh_web=[A-Za-z0-9_-]{43};/);
		expect(cookie).toMatch(/; Max-Age=900/);
		expect(cookie).toMatch(/; Path=\//);
		expect(cookie).toMatch(/; HttpOnly/);
		expect(cookie).toMatch(/; Secure/);
		expect(cookie).toMatch(/; SameSite=Lax/);
		expect(cookie).not.toMatch(/Domain=/i);
		// Only the hash is stored.
		const value = cookie.split(";")[0]?.split("=")[1] ?? "";
		expect(JSON.stringify(await allRows("SELECT * FROM web_sessions"))).not.toContain(value);
	});

	it("sends no-store, CSP and anti-framing headers on the page", async () => {
		const res = await new Browser(h).get("/device");
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
		expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
		expect(res.headers.get("x-frame-options")).toBe("DENY");
		expect(res.headers.get("referrer-policy")).toBe("no-referrer");
	});

	it("shows the country Cloudflare saw", async () => {
		const agent = await h.request("/device/code", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ repo: "acme/docs", role: "read" }),
			cf: { country: "DE" },
		} as RequestInit);
		const { user_code } = (await agent.json()) as { user_code: string };
		const browser = new Browser(h);
		await browser.signIn("octocat");
		expect(await (await browser.decide(user_code, "review")).text()).toContain("Germany (DE)");
	});

	it("escapes what the agent sent", async () => {
		const agent = await startLogin(h, {
			repo: "acme/docs",
			role: "read",
			machine: `<script>alert("x")</script>`,
		});
		const browser = new Browser(h);
		await browser.signIn("octocat");
		const page = await (await browser.decide(agent.user_code, "review")).text();
		expect(page).not.toContain("<script>");
		expect(page).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
	});
});

describe("approval refusals", () => {
	it("refuses a wrong code, and the real one stays pending", async () => {
		const agent = await startLogin(h);
		const browser = new Browser(h);
		await browser.signIn("octocat");
		for (const wrong of ["BBBB-BBBB", "not a code", ""]) {
			const res = await browser.decide(wrong, "approve");
			expect(res.status).toBe(404);
			expect(await res.text()).toContain("No pending login matches that code");
		}
		expect((await poll(h, agent.device_code)).body.error).toBe("authorization_pending");
		expect(await sessions()).toEqual([]);
	});

	it("refuses an expired code", async () => {
		const agent = await startLogin(h);
		const browser = new Browser(h);
		await browser.signIn("octocat");
		h.advance(600);
		// Sign in again: the first web session is near its end too.
		await browser.signIn("octocat");
		expect((await browser.decide(agent.user_code, "approve")).status).toBe(404);
		expect((await poll(h, agent.device_code)).body.error).toBe("expired_token");
		expect(await sessions()).toEqual([]);
	});

	it("refuses a code that was already used", async () => {
		const agent = await startLogin(h);
		const browser = new Browser(h);
		await browser.signIn("octocat");
		expect((await browser.decide(agent.user_code, "approve")).status).toBe(200);
		expect((await poll(h, agent.device_code)).status).toBe(200);

		expect((await browser.decide(agent.user_code, "approve")).status).toBe(404);
		expect((await browser.decide(agent.user_code, "deny")).status).toBe(404);
		expect((await poll(h, agent.device_code)).body.error).toBe("invalid_grant");
		expect(await sessions()).toHaveLength(1);
	});

	it("refuses a second decision on a code from a stale review page", async () => {
		const agent = await startLogin(h);
		const browser = new Browser(h);
		await browser.signIn("octocat");
		const csrf = await browser.csrf();
		await browser.post({ csrf, user_code: agent.user_code, decision: "deny" });
		const late = await browser.post({ csrf, user_code: agent.user_code, decision: "approve" });
		expect(late.status).toBe(404);
		expect((await poll(h, agent.device_code)).body.error).toBe("access_denied");
	});

	it.each([
		["reader-ray", "contributor", "read"],
		["writer-wu", "maintainer", "write"],
		["outsider-oz", "read", "none"],
	])("refuses %s approving a %s login (has %s)", async (login, role, has) => {
		const agent = await startLogin(h, { repo: "acme/docs", role });
		const browser = new Browser(h);
		await browser.signIn(login);
		for (const decision of ["review", "approve", "deny"] as const) {
			const res = await browser.decide(agent.user_code, decision);
			expect(res.status).toBe(403);
			expect(await res.text()).toContain(`${login} has ${has}`);
		}
		expect((await poll(h, agent.device_code)).body.error).toBe("authorization_pending");
		expect(await sessions()).toEqual([]);
		const audit = await allRows<{ event: string; actor: string }>("SELECT event, actor FROM audit");
		expect(audit).toHaveLength(3);
		expect(audit.every((a) => a.event === "login.forbidden" && a.actor === login)).toBe(true);
	});

	it.each([
		["writer-wu", "contributor"],
		["reader-ray", "read"],
	])("lets %s approve a %s login", async (login, role) => {
		const agent = await startLogin(h, { repo: "acme/docs", role });
		const browser = new Browser(h);
		await browser.signIn(login);
		expect((await browser.decide(agent.user_code, "approve")).status).toBe(200);
		expect((await poll(h, agent.device_code)).body).toMatchObject({ approver: login, role });
	});

	it("checks the permission again when Approve is pressed", async () => {
		const agent = await startLogin(h);
		const browser = new Browser(h);
		await browser.signIn("writer-wu");
		expect((await browser.decide(agent.user_code, "review")).status).toBe(200);
		// writer-wu loses write access while the review page is open.
		const docs = h.installations[0]?.repos[0];
		if (docs?.collaborators) docs.collaborators["writer-wu"] = "read";
		expect((await browser.decide(agent.user_code, "approve")).status).toBe(403);
		expect(await sessions()).toEqual([]);
	});

	it("refuses once the App lost the repo", async () => {
		const agent = await startLogin(h);
		await env.DB.batch([removeRepos(env.DB, 1, [10])]);
		const browser = new Browser(h);
		await browser.signIn("octocat");
		const res = await browser.decide(agent.user_code, "approve");
		expect(res.status).toBe(409);
		expect(await res.text()).toContain("no longer has access to acme/docs");
		expect(await sessions()).toEqual([]);
	});

	it("approves nothing when GitHub can't answer the permission check", async () => {
		const agent = await startLogin(h);
		const browser = new Browser(h);
		await browser.signIn("octocat");
		const csrf = await browser.csrf();
		h.github.respondWith(() => new Response("upstream down", { status: 502 }));
		const res = await browser.post({ csrf, user_code: agent.user_code, decision: "approve" });
		expect(res.status).toBe(502);
		expect(await res.text()).toContain("Nothing was approved");
		expect((await allRows("SELECT status FROM device_codes"))[0]).toEqual({ status: "pending" });
	});

	it("denies on Deny, and the agent gets access_denied", async () => {
		const agent = await startLogin(h);
		const browser = new Browser(h);
		await browser.signIn("octocat");
		const res = await browser.decide(agent.user_code, "deny");
		expect(res.status).toBe(200);
		expect(await res.text()).toContain("Denied");
		expect((await poll(h, agent.device_code)).body.error).toBe("access_denied");
		expect(await sessions()).toEqual([]);
	});
});

describe("approval page safeguards", () => {
	it("needs the CSRF token", async () => {
		const agent = await startLogin(h);
		const browser = new Browser(h);
		await browser.signIn("octocat");
		for (const csrf of ["", "x".repeat(43), (await browser.csrf()).slice(1)]) {
			const res = await browser.post({ csrf, user_code: agent.user_code, decision: "approve" });
			expect(res.status).toBe(403);
		}
		const res = await browser.post({ user_code: agent.user_code, decision: "approve" });
		expect(res.status).toBe(403);
		expect((await poll(h, agent.device_code)).body.error).toBe("authorization_pending");
	});

	it("refuses a form posted from another site", async () => {
		const agent = await startLogin(h);
		const browser = new Browser(h);
		await browser.signIn("octocat");
		const csrf = await browser.csrf();
		const res = await browser.post(
			{ csrf, user_code: agent.user_code, decision: "approve" },
			{ origin: "https://evil.test" },
		);
		expect(res.status).toBe(403);
		expect((await poll(h, agent.device_code)).body.error).toBe("authorization_pending");
	});

	it("needs a signed-in session", async () => {
		const agent = await startLogin(h);
		const nobody = new Browser(h);
		expect(
			(await nobody.post({ csrf: "x", user_code: agent.user_code, decision: "approve" })).status,
		).toBe(401);

		// A session that left for GitHub but never came back isn't signed in.
		const halfway = new Browser(h);
		await halfway.get("/device/login");
		expect(
			(await halfway.post({ csrf: "x", user_code: agent.user_code, decision: "approve" })).status,
		).toBe(401);
		expect((await poll(h, agent.device_code)).body.error).toBe("authorization_pending");
	});

	it("ends the approver's session after 15 minutes", async () => {
		const agent = await startLogin(h);
		const browser = new Browser(h);
		await browser.signIn("octocat");
		const csrf = await browser.csrf();
		h.advance(15 * 60);
		const res = await browser.post({ csrf, user_code: agent.user_code, decision: "approve" });
		expect(res.status).toBe(401);
		expect(await sessions()).toEqual([]);
	});

	it("gives the session a new id and CSRF token at sign-in", async () => {
		const browser = new Browser(h);
		await browser.get("/device/login");
		const before = browser.cookies.get("__Host-agh_web");
		const callbackStart = await browser.get("/device/login");
		const callback = h.github.authorize(callbackStart.headers.get("location") ?? "", "octocat");
		const signedOut = browser.cookies.get("__Host-agh_web");
		expect(signedOut).not.toBe(before);
		await browser.get(callback.pathname + callback.search);
		const signedIn = browser.cookies.get("__Host-agh_web");
		expect(signedIn).not.toBe(signedOut);
		// The signed-out cookie is dead.
		const old = new Browser(h);
		old.cookies.set("__Host-agh_web", signedOut ?? "");
		expect(await (await old.get("/device")).text()).toContain("Sign in with GitHub");
		expect(
			await allRows("SELECT github_login FROM web_sessions WHERE github_login IS NOT NULL"),
		).toEqual([{ github_login: "octocat" }]);
	});

	it("refuses a callback whose state this browser didn't start", async () => {
		const victim = new Browser(h);
		const attacker = new Browser(h);
		await victim.get("/device/login");
		const start = await attacker.get("/device/login");
		// The attacker signs in at GitHub and sends the victim the callback link.
		const callback = h.github.authorize(start.headers.get("location") ?? "", "outsider-oz");
		const res = await victim.get(callback.pathname + callback.search);
		expect(res.status).toBe(400);
		expect(await res.text()).toContain("a sign-in this page didn&#39;t start");
		expect(await allRows("SELECT 1 FROM web_sessions WHERE github_login IS NOT NULL")).toEqual([]);
	});

	it("refuses a callback with no sign-in in progress, or used twice", async () => {
		const browser = new Browser(h);
		const start = await browser.get("/device/login");
		const callback = h.github.authorize(start.headers.get("location") ?? "", "octocat");
		const path = callback.pathname + callback.search;
		expect((await new Browser(h).get(path)).status).toBe(400);
		expect((await browser.get(path)).status).toBe(303);
		expect((await browser.get(path)).status).toBe(400);
	});

	it("shows a cancelled sign-in as cancelled", async () => {
		const browser = new Browser(h);
		const start = await browser.get("/device/login");
		const state = new URL(start.headers.get("location") ?? "").searchParams.get("state");
		const res = await browser.get(`/device/callback?error=access_denied&state=${state}`);
		expect(res.status).toBe(400);
		expect(await res.text()).toContain("Sign-in cancelled");
	});

	it("shows a code GitHub refused as a failed sign-in", async () => {
		const browser = new Browser(h);
		const start = await browser.get("/device/login");
		const state = new URL(start.headers.get("location") ?? "").searchParams.get("state");
		const res = await browser.get(`/device/callback?code=fakecode000000000999&state=${state}`);
		expect(res.status).toBe(400);
		expect(await res.text()).toContain("Sign-in failed");
	});

	it("ignores a user code in the link that can't be one", async () => {
		const browser = new Browser(h);
		const page = await (await browser.get("/device?user_code=%3Cb%3E")).text();
		expect(page).toContain('href="/device/login"');
		expect(page).not.toContain("<b>");
	});
	it("signs in a sign-in session only once, even when two callbacks race", async () => {
		const now = h.nowS();
		const started = await startSignIn(env.DB, null, now);
		const session = await loadWebSession(env.DB, started.cookieValue, now);
		expect(session).not.toBeNull();
		if (!session) return;
		const user = { id: 1, login: "octocat" };
		const [first, second] = await Promise.all([
			completeSignIn(env.DB, session, user, now),
			completeSignIn(env.DB, session, user, now),
		]);
		expect([first, second].filter((r) => r !== null)).toHaveLength(1);
		expect(await completeSignIn(env.DB, session, user, now)).toBeNull();
		expect(await allRows("SELECT github_login FROM web_sessions")).toEqual([
			{ github_login: "octocat" },
		]);
	});
});

describe("code entry limit: 10 per 60 s per approver", () => {
	it("answers the 11th code with 429, whatever the code", async () => {
		const code = await startLogin(h);
		const browser = new Browser(h);
		await browser.signIn("octocat");
		const csrf = await browser.csrf();
		for (let i = 0; i < 10; i++) {
			const res = await browser.post({ csrf, user_code: "BBBB-BBBB", decision: "review" });
			expect(res.status).toBe(404);
		}
		const githubCallsBefore = h.github.requests.length;

		// Even the right code is refused now.
		const res = await browser.post({ csrf, user_code: code.user_code, decision: "approve" });
		expect(res.status).toBe(429);
		expect(res.headers.get("retry-after")).toBe("60");
		expect(await res.text()).toContain("Too many codes entered");
		expect(h.github.requests.length).toBe(githubCallsBefore);
		expect(await allRows("SELECT status FROM device_codes")).toEqual([{ status: "pending" }]);
		expect(h.limits.codeEntry.calls.every((k) => k === "id:1")).toBe(true);

		// Another approver is counted on their own.
		const other = new Browser(h);
		await other.signIn("writer-wu");
		const ok = await other.decide(code.user_code, "review");
		expect(ok.status).toBe(200);

		// And the window moves on.
		h.advance(60);
		const later = await browser.post({ csrf, user_code: code.user_code, decision: "review" });
		expect(later.status).not.toBe(429);
	});

	it("doesn't count requests that fail the CSRF check", async () => {
		const browser = new Browser(h);
		await browser.signIn("octocat");
		for (let i = 0; i < 12; i++) {
			const res = await browser.post({ csrf: "wrong", user_code: "BBBB-BBBB", decision: "review" });
			expect(res.status).toBe(403);
		}
		expect(h.limits.codeEntry.calls).toEqual([]);
	});
});
