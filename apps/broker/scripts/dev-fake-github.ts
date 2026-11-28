/**
 * A local fake GitHub for trying device login with `wrangler dev`, no real
 * GitHub App needed. It serves the same fake the tests use: App JWT checks,
 * one installation with one repo, token minting, the collaborator permission
 * endpoint and the App's OAuth. Its authorize page signs you in straight away
 * as FAKE_GITHUB_LOGIN (an admin on the repo) and sends you back.
 *
 * Each run makes a new dev-only App key. Run from apps/broker:
 *
 *   pnpm dev:fake-github --write-dev-vars   # writes .dev.vars to match, then serves
 *   pnpm dev                                # in another terminal
 *
 * Options (environment): FAKE_GITHUB_PORT (8788), FAKE_GITHUB_REPO
 * (acme/docs), FAKE_GITHUB_LOGIN (octocat).
 *
 * Runs on Node 22.18+ with built-in TypeScript type stripping.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { ROLES } from "@agent-gh/shared";
import { FakeGitHub } from "../test/fake-github.ts";
import { generateTestKeyPair } from "../test/keys.ts";

const PORT = Number(process.env.FAKE_GITHUB_PORT ?? "8788");
const REPO = process.env.FAKE_GITHUB_REPO ?? "acme/docs";
const LOGIN = process.env.FAKE_GITHUB_LOGIN ?? "octocat";
const CLIENT_ID = "Iv23liDEVCLIENT0001";
const CLIENT_SECRET = "dev-only-client-secret";
const WEBHOOK_SECRET = "dev-only-webhook-secret";
const MARKER = "# Written by scripts/dev-fake-github.ts; safe to delete.";

const keys = await generateTestKeyPair();
const fake = new FakeGitHub({
	clientId: CLIENT_ID,
	clientSecret: CLIENT_SECRET,
	publicKey: keys.publicKey,
	users: [{ id: 1, login: LOGIN }],
	installations: [
		{
			id: 1,
			permissions: ROLES.maintainer,
			account: { login: REPO.split("/")[0] ?? "acme", type: "Organization" },
			repos: [{ id: 10, fullName: REPO, collaborators: { [LOGIN]: "admin" } }],
		},
	],
});

const base = `http://localhost:${PORT}`;
const devVars = [
	MARKER,
	`GH_WEBHOOK_SECRET=${WEBHOOK_SECRET}`,
	`GH_APP_CLIENT_ID=${CLIENT_ID}`,
	`GH_APP_CLIENT_SECRET=${CLIENT_SECRET}`,
	`GH_APP_KEY="${keys.pkcs8Pem.replace(/\n/g, "\\n")}"`,
	`GITHUB_URL=${base}`,
	`GITHUB_API_URL=${base}`,
	"",
].join("\n");

if (process.argv.includes("--write-dev-vars")) {
	const path = ".dev.vars";
	if (existsSync(path) && !readFileSync(path, "utf8").startsWith(MARKER)) {
		console.error(`${path} exists and wasn't written by this script; not touching it.`);
		process.exit(1);
	}
	writeFileSync(path, devVars, { mode: 0o600 });
	console.log(`Wrote ${path} for this run's dev-only key. Restart \`pnpm dev\` to pick it up.`);
} else {
	console.log("Put this in apps/broker/.dev.vars (or rerun with --write-dev-vars):\n");
	console.log(devVars);
}

async function toRequest(req: IncomingMessage): Promise<Request> {
	const chunks: Buffer[] = [];
	for await (const chunk of req) chunks.push(chunk as Buffer);
	const headers = new Headers();
	for (const [name, value] of Object.entries(req.headers)) {
		if (typeof value === "string") headers.set(name, value);
	}
	const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
	return new Request(`${base}${req.url ?? "/"}`, {
		method: req.method ?? "GET",
		headers,
		...(body ? { body } : {}),
	});
}

async function handle(req: IncomingMessage, res: ServerResponse) {
	const request = await toRequest(req);
	const url = new URL(request.url);
	let response: Response;
	if (request.method === "GET" && url.pathname === "/login/oauth/authorize") {
		// The approver "signs in" here without a form.
		try {
			const callback = fake.authorize(url.toString(), LOGIN);
			response = new Response(null, { status: 302, headers: { location: callback.toString() } });
		} catch (err) {
			response = new Response(String(err), { status: 400 });
		}
	} else {
		response = await fake.fetch(request);
	}
	console.log(`${request.method} ${url.pathname} -> ${response.status}`);
	res.writeHead(response.status, Object.fromEntries(response.headers));
	res.end(Buffer.from(await response.arrayBuffer()));
}

createServer((req, res) => {
	handle(req, res).catch((err: unknown) => {
		console.error(err);
		res.writeHead(500).end();
	});
}).listen(PORT, () => {
	console.log(`\nFake GitHub on ${base}: repo ${REPO}, signed in as ${LOGIN} (admin).`);
});
