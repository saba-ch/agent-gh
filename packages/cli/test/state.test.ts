import { chmodSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	emptyState,
	readState,
	type StoredSession,
	updateState,
	writeState,
} from "../src/state.ts";
import { tempHome } from "./helpers.ts";

let cleanup: () => void = () => {};
afterEach(() => cleanup());

function file() {
	const t = tempHome();
	cleanup = t.cleanup;
	return join(t.home, ".config", "agent-gh", "sessions.json");
}

const session: StoredSession = {
	repo: "acme/docs",
	role: "contributor",
	broker: "https://b.example",
	github_api: "https://api.github.com",
	session_token: `agh_${"a".repeat(43)}`,
	session_id: "s1",
	approver: "octocat",
	expires_at: "2026-11-28T20:00:00Z",
	created_at: "2026-11-28T12:00:00Z",
	git: [],
	tokens: [],
};

describe("the sessions file", () => {
	it("is empty when missing, and written with mode 0600 in a 0700 dir", () => {
		const f = file();
		expect(readState(f)).toEqual(emptyState());
		writeState(f, { version: 1, sessions: { "acme/docs": session } });
		expect(statSync(f).mode & 0o777).toBe(0o600);
		expect(statSync(join(f, "..")).mode & 0o777).toBe(0o700);
		expect(readState(f).sessions["acme/docs"]).toEqual(session);
		// No temp files are left behind.
		expect(readdirSync(join(f, "..")).filter((n) => n.endsWith(".tmp"))).toEqual([]);
	});

	it("refuses a file other users can read", () => {
		const f = file();
		writeState(f, { version: 1, sessions: { "acme/docs": session } });
		chmodSync(f, 0o644);
		expect(() => readState(f)).toThrow(/can be read by other users/);
		chmodSync(f, 0o640);
		expect(() => readState(f)).toThrow(/can be read by other users/);
	});

	it("refuses a damaged file", () => {
		const f = file();
		writeState(f, { version: 1, sessions: { "acme/docs": session } });
		writeFileSync(f, "{not json", { mode: 0o600 });
		expect(() => readState(f)).toThrow(/damaged/);
		writeFileSync(f, JSON.stringify({ version: 2, sessions: {} }), { mode: 0o600 });
		expect(() => readState(f)).toThrow(/damaged/);
		writeFileSync(f, JSON.stringify({ version: 1, sessions: { x: { repo: "x" } } }), {
			mode: 0o600,
		});
		expect(() => readState(f)).toThrow(/damaged/);
	});

	it("deletes the file when the last session goes", () => {
		const f = file();
		writeState(f, { version: 1, sessions: { "acme/docs": session } });
		updateState(f, (s) => {
			delete s.sessions["acme/docs"];
		});
		expect(existsSync(f)).toBe(false);
	});

	it("rereads before each update, so concurrent writers don't lose sessions", () => {
		const f = file();
		writeState(f, { version: 1, sessions: { "acme/docs": session } });
		updateState(f, (s) => {
			s.sessions["acme/other"] = { ...session, repo: "acme/other" };
		});
		updateState(f, (s) => {
			const current = s.sessions["acme/docs"];
			if (current) current.tokens = [{ value: "ghs_1", expires_at: "2026-11-28T13:00:00Z" }];
		});
		const state = JSON.parse(readFileSync(f, "utf8"));
		expect(Object.keys(state.sessions).sort()).toEqual(["acme/docs", "acme/other"]);
	});
});
