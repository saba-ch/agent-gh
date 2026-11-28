import { describe, expect, it } from "vitest";
import { run, VERSION } from "../src/cli.ts";

function capture(argv: string[]) {
	let stdout = "";
	let stderr = "";
	const code = run(argv, {
		stdout: (t) => {
			stdout += t;
		},
		stderr: (t) => {
			stderr += t;
		},
	});
	return { code, stdout, stderr };
}

describe("agent-gh CLI", () => {
	it("prints its version", () => {
		expect(capture(["--version"])).toEqual({ code: 0, stdout: `${VERSION}\n`, stderr: "" });
	});

	it("prints usage with no arguments or --help", () => {
		for (const argv of [[], ["--help"], ["-h"]]) {
			const out = capture(argv);
			expect(out.code).toBe(0);
			expect(out.stdout).toContain("Usage:");
		}
	});

	it("rejects unknown commands and flags with exit code 2", () => {
		const cmd = capture(["frobnicate"]);
		expect(cmd.code).toBe(2);
		expect(cmd.stderr).toContain('unknown command "frobnicate"');

		const flag = capture(["--nope"]);
		expect(flag.code).toBe(2);
		expect(flag.stderr).toContain("--nope");
	});
});
