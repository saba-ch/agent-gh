import { GITHUB_HOST } from "./constants.ts";
import { isRepoFullName } from "./repo.ts";

/**
 * The git credential helper protocol (gitcredentials(7), git-credential(1)):
 * key=value lines, ended by a blank line or end of input.
 */

/** Parses what git sends a helper. Later repeats of a key and array keys (key[]) are ignored. */
export function parseCredential(text: string): Record<string, string> {
	const fields: Record<string, string> = {};
	for (const line of text.split("\n")) {
		if (line === "") break;
		const eq = line.indexOf("=");
		if (eq <= 0) continue;
		const key = line.slice(0, eq);
		if (key.endsWith("[]") || Object.hasOwn(fields, key)) continue;
		fields[key] = line.slice(eq + 1);
	}
	return fields;
}

/** Prints fields for git. Refuses a key or value that would break the protocol. */
export function formatCredential(fields: Readonly<Record<string, string>>): string {
	let out = "";
	for (const [key, value] of Object.entries(fields)) {
		if (!/^[a-z_]+$/.test(key) || /[\n\0]/.test(value)) {
			throw new Error(`can't print credential field ${JSON.stringify(key)}`);
		}
		out += `${key}=${value}\n`;
	}
	return out;
}

/**
 * The repo a credential request is for: https to github.com with a path of
 * owner/name, owner/name.git or longer (git-lfs adds /info/lfs). Null for
 * anything else, so the helper stays out of requests it doesn't serve.
 */
export function repoFromCredential(fields: Readonly<Record<string, string>>): string | null {
	if (fields.protocol !== "https" || fields.host?.toLowerCase() !== GITHUB_HOST) return null;
	const segments = (fields.path ?? "").split("/").filter(Boolean);
	const owner = segments[0];
	const name = segments[1]?.replace(/\.git$/, "");
	if (!owner || !name) return null;
	const repo = `${owner}/${name}`;
	return isRepoFullName(repo) ? repo : null;
}
