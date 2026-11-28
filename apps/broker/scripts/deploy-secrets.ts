/**
 * Writes the broker's four Worker secrets to a JSON file for
 * `wrangler deploy --secrets-file`, reading them from the environment. Used
 * by the deploy workflow; prints names only, never a value.
 *
 *   AGH_PRIVATE_KEY     -> GH_APP_KEY            (the App's .pem, as GitHub gave it)
 *   AGH_CLIENT_ID       -> GH_APP_CLIENT_ID
 *   AGH_CLIENT_SECRET   -> GH_APP_CLIENT_SECRET
 *   AGH_WEBHOOK_SECRET  -> GH_WEBHOOK_SECRET
 *
 *   node scripts/deploy-secrets.ts "$RUNNER_TEMP/secrets.json"
 *
 * The file is created with mode 0600 and must be deleted after the deploy.
 * JSON, not dotenv, so a `$` in a value is never expanded.
 */
import { writeFileSync } from "node:fs";

const SECRET_SOURCES = {
	GH_APP_KEY: "AGH_PRIVATE_KEY",
	GH_APP_CLIENT_ID: "AGH_CLIENT_ID",
	GH_APP_CLIENT_SECRET: "AGH_CLIENT_SECRET",
	GH_WEBHOOK_SECRET: "AGH_WEBHOOK_SECRET",
} as const;

function collectSecrets(env: NodeJS.ProcessEnv): Record<string, string> {
	const missing: string[] = [];
	const secrets: Record<string, string> = {};
	for (const [secret, source] of Object.entries(SECRET_SOURCES)) {
		const value = env[source]?.trim();
		if (!value) missing.push(source);
		else secrets[secret] = secret === "GH_APP_KEY" ? `${value}\n` : value;
	}
	if (missing.length > 0) {
		throw new Error(`Missing in the repo's Actions settings: ${missing.join(", ")}`);
	}
	return secrets;
}

const out = process.argv[2];
if (out === undefined) {
	console.error("usage: node scripts/deploy-secrets.ts <out.json>");
	process.exit(2);
}
try {
	const secrets = collectSecrets(process.env);
	writeFileSync(out, JSON.stringify(secrets), { mode: 0o600, flag: "wx" });
	console.log(`Wrote ${Object.keys(secrets).join(", ")} to ${out}`);
} catch (err) {
	console.error((err as Error).message);
	process.exit(1);
}
