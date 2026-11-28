import { describe, expect, it } from "vitest";
import { baseUrl, parseConfig, resolveBroker, resolveGitHubApi } from "../src/config.ts";

describe("config.toml", () => {
	it("reads string keys, comments and blank lines", () => {
		const text = `# agent-gh\n\nbroker = "https://b.example/"  # mine\ngithub_api = 'https://ghe.example/api/v3'\n`;
		expect(parseConfig(text)).toEqual({
			broker: "https://b.example/",
			github_api: "https://ghe.example/api/v3",
		});
		expect(parseConfig(`broker = "a\\"b"`)).toEqual({ broker: 'a"b' });
	});

	it("names the line of anything it can't read", () => {
		expect(() => parseConfig("[broker]\n")).toThrow(/:1: expected key/);
		expect(() => parseConfig("\nbroker = https://b\n")).toThrow(/:2: expected a quoted string/);
		expect(() => parseConfig('brokr = "x"')).toThrow(/unknown key "brokr"/);
		expect(() => parseConfig('broker = "a"\nbroker = "b"')).toThrow(/set twice/);
	});

	it("allows https, and plain http only to this machine", () => {
		expect(baseUrl("https://b.example/", "x")).toBe("https://b.example");
		expect(baseUrl("https://b.example/agent-gh/", "x")).toBe("https://b.example/agent-gh");
		expect(baseUrl("http://localhost:8787", "x")).toBe("http://localhost:8787");
		expect(baseUrl("http://127.0.0.1:8787", "x")).toBe("http://127.0.0.1:8787");
		expect(() => baseUrl("http://b.example", "x")).toThrow(/https/);
		expect(() => baseUrl("http://localhost.evil.example", "x")).toThrow(/https/);
		expect(() => baseUrl("https://u:p@b.example", "x")).toThrow(/user, password/);
		expect(() => baseUrl("https://b.example/?x=1", "x")).toThrow(/query/);
		expect(() => baseUrl("not a url", "x")).toThrow(/isn't a URL/);
	});

	it("takes the broker from the flag, then AGENT_GH_BROKER, then the file", () => {
		const config = { broker: "https://file.example" };
		expect(
			resolveBroker(
				"https://flag.example",
				{ AGENT_GH_BROKER: "https://env.example" },
				config,
				"c",
			),
		).toBe("https://flag.example");
		expect(resolveBroker(undefined, { AGENT_GH_BROKER: "https://env.example" }, config, "c")).toBe(
			"https://env.example",
		);
		expect(resolveBroker(undefined, {}, config, "c")).toBe("https://file.example");
		expect(() => resolveBroker(undefined, {}, {}, "c")).toThrow(/No broker set/);
		expect(resolveGitHubApi({})).toBe("https://api.github.com");
	});
});
