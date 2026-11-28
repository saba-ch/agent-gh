import { env } from "cloudflare:workers";

/** The test Worker env with some values replaced (vars are typed as literals). */
export function testEnv(overrides: { [K in keyof Env]?: unknown }): Env {
	return { ...env, ...overrides } as unknown as Env;
}
