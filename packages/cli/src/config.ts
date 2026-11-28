import { existsSync, readFileSync } from "node:fs";
import { DEFAULT_GITHUB_API } from "./constants.ts";
import { CliError } from "./errors.ts";

/**
 * ~/.config/agent-gh/config.toml. The CLI reads a small subset of TOML:
 * comments, blank lines and `key = "string"` (or 'string') lines.
 *
 *   broker = "https://agent-gh.example.com"   # your own broker
 *   github_api = "https://api.github.com"     # where tokens are revoked
 */
export interface Config {
	broker?: string;
	github_api?: string;
}

const KEYS = ["broker", "github_api"] as const;

function unquote(raw: string, file: string, line: number): string {
	const basic = /^"((?:[^"\\\p{Cc}]|\\["\\])*)"$/u.exec(raw);
	if (basic) return (basic[1] ?? "").replace(/\\(["\\])/g, "$1");
	const literal = /^'([^'\p{Cc}]*)'$/u.exec(raw);
	if (literal) return literal[1] ?? "";
	throw new CliError(`${file}:${line}: expected a quoted string`);
}

export function parseConfig(text: string, file = "config.toml"): Config {
	const config: Config = {};
	const lines = text.split(/\r?\n/);
	for (const [i, rawLine] of lines.entries()) {
		const line = rawLine.trim();
		if (line === "" || line.startsWith("#")) continue;
		const match = /^([A-Za-z0-9_-]+)\s*=\s*(.*?)\s*(?:#[^"']*)?$/.exec(line);
		if (!match) throw new CliError(`${file}:${i + 1}: expected key = "value"`);
		const key = match[1] ?? "";
		if (!(KEYS as readonly string[]).includes(key)) {
			throw new CliError(`${file}:${i + 1}: unknown key "${key}" (known: ${KEYS.join(", ")})`);
		}
		if (Object.hasOwn(config, key)) throw new CliError(`${file}:${i + 1}: "${key}" is set twice`);
		config[key as (typeof KEYS)[number]] = unquote(match[2] ?? "", file, i + 1);
	}
	return config;
}

export function readConfig(file: string): Config {
	if (!existsSync(file)) return {};
	return parseConfig(readFileSync(file, "utf8"), file);
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * A broker or API base URL, checked and without a trailing slash. Only
 * https, or http to this machine (for local development), since session
 * tokens and GitHub tokens travel over it.
 */
export function baseUrl(value: string, what: string): string {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new CliError(`${what} "${value}" isn't a URL.`);
	}
	const local = url.protocol === "http:" && LOOPBACK.has(url.hostname);
	if (url.protocol !== "https:" && !local) {
		throw new CliError(`${what} must use https (plain http only to localhost): ${value}`);
	}
	if (url.username || url.password || url.search || url.hash) {
		throw new CliError(`${what} can't carry a user, password, query or fragment: ${value}`);
	}
	return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/**
 * The broker to log in at: --broker, then AGENT_GH_BROKER, then config.toml.
 * There is no hosted default yet; it comes with the first deploy.
 */
export function resolveBroker(
	flag: string | undefined,
	env: Readonly<Record<string, string | undefined>>,
	config: Config,
	configFile: string,
): string {
	const value = flag ?? env.AGENT_GH_BROKER ?? config.broker;
	if (!value) {
		throw new CliError(
			`No broker set. Pass --broker URL, set AGENT_GH_BROKER, or put broker = "URL" in ${configFile}.`,
		);
	}
	return baseUrl(value, "The broker URL");
}

export function resolveGitHubApi(config: Config): string {
	return baseUrl(config.github_api ?? DEFAULT_GITHUB_API, "github_api");
}
