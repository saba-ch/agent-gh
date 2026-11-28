import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findRealGh, installShim, removeShim, SHIM_MARKER, shimFirstOnPath } from "../src/shim.ts";
import { tempHome } from "./helpers.ts";

let cleanup: () => void = () => {};
afterEach(() => cleanup());

function setup() {
	const t = tempHome();
	cleanup = t.cleanup;
	const binDir = join(t.home, ".agent-gh", "bin");
	const shim = join(binDir, "gh");
	const realDir = join(t.home, "real");
	mkdirSync(realDir);
	const realGh = join(realDir, "gh");
	writeFileSync(realGh, "#!/bin/sh\necho real\n");
	chmodSync(realGh, 0o755);
	return { ...t, binDir, shim, realDir, realGh };
}

describe("the gh shim", () => {
	it("is a sh script that hands gh a token and refuses to run without one", () => {
		const s = setup();
		installShim(s.shim, ["/usr/bin/false"]);
		const text = readFileSync(s.shim, "utf8");
		expect(text.startsWith("#!/bin/sh\n")).toBe(true);
		expect(text).toContain(SHIM_MARKER);
		expect(spawnSync("sh", ["-n", s.shim]).status).toBe(0);
		// The stand-in agent-gh fails, so the shim must stop before exec'ing gh.
		const r = spawnSync(s.shim, ["pr", "list"], {
			encoding: "utf8",
			env: { ...s.env, PATH: `${s.binDir}:${s.realDir}:/usr/bin:/bin` },
		});
		expect(r.status).toBe(1);
		expect(r.stdout).not.toContain("real");
	});

	it("finds the real gh by skipping itself on PATH", () => {
		const s = setup();
		installShim(s.shim, ["/usr/bin/false"]);
		expect(findRealGh(`${s.binDir}:${s.realDir}`, s.shim)).toBe(s.realGh);
		// A symlink to the shim, and a copy of it elsewhere, are skipped too.
		const linkDir = join(s.home, "link");
		mkdirSync(linkDir);
		symlinkSync(s.shim, join(linkDir, "gh"));
		const copyDir = join(s.home, "copy");
		mkdirSync(copyDir);
		writeFileSync(join(copyDir, "gh"), readFileSync(s.shim), { mode: 0o755 });
		expect(findRealGh(`${linkDir}:${copyDir}:${s.binDir}:${s.realDir}`, s.shim)).toBe(s.realGh);
		expect(() => findRealGh(`${s.binDir}`, s.shim)).toThrow(/gh isn't installed/);
		// Never a gh in the current directory (an empty PATH entry, or ".").
		const cwd = process.cwd();
		process.chdir(s.realDir);
		try {
			expect(() => findRealGh(`:${s.binDir}`, s.shim)).toThrow(/gh isn't installed/);
			expect(() => findRealGh(`.:${s.binDir}`, s.shim)).toThrow(/gh isn't installed/);
		} finally {
			process.chdir(cwd);
		}
	});

	it("knows whether it comes first on PATH", () => {
		const s = setup();
		installShim(s.shim, ["/usr/bin/false"]);
		expect(shimFirstOnPath(`${s.binDir}:${s.realDir}`, s.shim)).toBe(true);
		expect(shimFirstOnPath(`${s.realDir}:${s.binDir}`, s.shim)).toBe(false);
		expect(shimFirstOnPath(`${s.realDir}`, s.shim)).toBe(false);
	});

	it("never replaces or removes a gh it didn't write", () => {
		const s = setup();
		mkdirSync(s.binDir, { recursive: true });
		writeFileSync(s.shim, "#!/bin/sh\necho mine\n", { mode: 0o755 });
		expect(() => installShim(s.shim, ["/x"])).toThrow(/didn't write it/);
		removeShim(s.shim);
		expect(readFileSync(s.shim, "utf8")).toContain("mine");
	});

	it("removes itself and the empty dirs it made", () => {
		const s = setup();
		installShim(s.shim, ["/x"]);
		installShim(s.shim, ["/y"]); // a second login rewrites it
		expect(readFileSync(s.shim, "utf8")).toContain("/y which-gh");
		removeShim(s.shim);
		expect(existsSync(join(s.home, ".agent-gh"))).toBe(false);
	});
});
