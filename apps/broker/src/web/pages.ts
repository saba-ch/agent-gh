import { permissionsFor, type RoleName } from "@agent-gh/shared";
import { html, raw } from "hono/html";
import type { HtmlEscapedString } from "hono/utils/html";
import type { DeviceCodeRow } from "../device/store.ts";
import type { RepoPermission } from "../github/client.ts";
import { APPROVER_PERMISSION } from "../policy.ts";

/**
 * The approval page's HTML. Every value goes through Hono's `html` tag, which
 * escapes it; only the fixed stylesheet below is marked raw. No scripts.
 */

type Html = HtmlEscapedString | Promise<HtmlEscapedString>;

const STYLE = `
body{font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;background:#f6f8fa;color:#1f2328}
main{max-width:34rem;margin:3rem auto;padding:2rem;background:#fff;border:1px solid #d0d7de;border-radius:12px}
h1{font-size:1.4rem;margin:0 0 1rem}
p{margin:.75rem 0}
.code{font:600 2rem/1.2 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.15em;text-align:center;padding:.75rem;background:#f6f8fa;border-radius:8px;margin:1rem 0}
dl{display:grid;grid-template-columns:auto 1fr;gap:.35rem 1rem;margin:1rem 0}
dt{color:#59636e}dd{margin:0;word-break:break-word}
.warn{background:#fff8c5;border:1px solid #d4a72c66;border-radius:8px;padding:.75rem 1rem}
.err{background:#ffebe9;border:1px solid #ff818266;border-radius:8px;padding:.75rem 1rem}
.ok{background:#dafbe1;border:1px solid #4ac26b66;border-radius:8px;padding:.75rem 1rem}
.row{display:flex;gap:.75rem;margin-top:1.25rem}
button,.button{font:inherit;padding:.55rem 1.1rem;border-radius:6px;border:1px solid #d0d7de;background:#f6f8fa;color:#1f2328;cursor:pointer;text-decoration:none;display:inline-block}
.primary{background:#1f883d;border-color:#1f883d;color:#fff}
.danger{color:#d1242f}
input[type=text]{font:600 1.4rem ui-monospace,monospace;letter-spacing:.1em;text-transform:uppercase;padding:.5rem;width:12rem;border:1px solid #d0d7de;border-radius:6px}
small{color:#59636e}
code{font-family:ui-monospace,monospace}
`;

function layout(title: string, body: Html, signedInAs: string | null = null): Html {
	return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${title} · agent-gh</title>
<style>${raw(STYLE)}</style>
</head>
<body>
<main>
${body}
${signedInAs ? html`<p><small>Signed in to GitHub as <strong>${signedInAs}</strong>.</small></p>` : ""}
</main>
</body>
</html>`;
}

export function signInPage(userCode: string | null): Html {
	const href = userCode
		? `/device/login?user_code=${encodeURIComponent(userCode)}`
		: "/device/login";
	return layout(
		"Approve an agent",
		html`<h1>Approve an agent's access to a repo</h1>
<p>An agent asked for access to a GitHub repo and printed a code. Sign in with GitHub to see what it asked for and to approve or deny it.</p>
${userCode ? html`<div class="code">${userCode}</div>` : ""}
<p class="warn">Only approve a code that your own agent printed. If someone sent you this link or code, don't approve it.</p>
<div class="row"><a class="button primary" href="${href}">Sign in with GitHub</a></div>`,
	);
}

export function enterCodePage(p: {
	login: string;
	csrf: string;
	userCode: string | null;
	error?: string;
}): Html {
	return layout(
		"Enter the code",
		html`<h1>Enter the code your agent printed</h1>
${p.error ? html`<p class="err">${p.error}</p>` : ""}
<form method="post" action="/device">
<input type="hidden" name="csrf" value="${p.csrf}">
<input type="hidden" name="decision" value="review">
<p><input type="text" name="user_code" value="${p.userCode ?? ""}" placeholder="XXXX-XXXX" maxlength="12" autocomplete="off" autocapitalize="characters" spellcheck="false" aria-label="Code" required></p>
<div class="row"><button class="primary" type="submit">Continue</button></div>
</form>`,
		p.login,
	);
}

function roleSummary(role: RoleName): string {
	return Object.entries(permissionsFor(role))
		.filter(([name]) => name !== "metadata")
		.map(([name, level]) => `${name} ${level}`)
		.join(", ");
}

function countryName(code: string | null): string {
	if (!code) return "unknown";
	try {
		const name = new Intl.DisplayNames(["en"], { type: "region" }).of(code);
		return name && name !== code ? `${name} (${code})` : code;
	} catch {
		return code;
	}
}

function utc(seconds: number): string {
	return `${new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

export function reviewPage(p: {
	login: string;
	csrf: string;
	code: DeviceCodeRow;
	permission: RepoPermission;
	now: number;
}): Html {
	const { code } = p;
	const ago = Math.max(0, Math.round((p.now - code.createdAt) / 60));
	const left = Math.max(0, Math.ceil((code.expiresAt - p.now) / 60));
	const decide = (decision: "approve" | "deny", label: string, cls: string) =>
		html`<form method="post" action="/device">
<input type="hidden" name="csrf" value="${p.csrf}">
<input type="hidden" name="user_code" value="${code.userCode}">
<input type="hidden" name="decision" value="${decision}">
<button class="${cls}" type="submit">${label}</button>
</form>`;
	return layout(
		"Approve this login?",
		html`<h1>Approve this agent's access?</h1>
<p>Check that this is the code your agent printed:</p>
<div class="code">${code.userCode}</div>
<dl>
<dt>Repo</dt><dd><strong>${code.repoFullName}</strong></dd>
<dt>Role</dt><dd><strong>${code.role}</strong><br><small>${roleSummary(code.role)}</small></dd>
<dt>Machine</dt><dd>${code.machine ?? "not given"} <small>(as the agent reports it)</small></dd>
<dt>IP</dt><dd>${code.ip ?? "unknown"}</dd>
<dt>Country</dt><dd>${countryName(code.country)}</dd>
<dt>Requested</dt><dd>${utc(code.createdAt)} (${ago} min ago)</dd>
<dt>Code expires</dt><dd>in ${left} min</dd>
</dl>
<p class="warn">Approving lets the agent get 1-hour GitHub tokens for <strong>${code.repoFullName}</strong> as <strong>${code.role}</strong> until the session ends or is revoked. Only approve a code your own agent printed.</p>
<p><small>You have <strong>${p.permission}</strong> access to this repo; a ${code.role} login needs ${APPROVER_PERMISSION[code.role]}.</small></p>
<div class="row">${decide("approve", "Approve", "primary")}${decide("deny", "Deny", "danger")}</div>`,
		p.login,
	);
}

export function messagePage(p: {
	title: string;
	message: string;
	kind: "ok" | "err" | "warn";
	login?: string | null;
	again?: boolean;
}): Html {
	return layout(
		p.title,
		html`<h1>${p.title}</h1>
<p class="${p.kind}">${p.message}</p>
${p.again ? html`<div class="row"><a class="button" href="/device">Enter another code</a></div>` : ""}`,
		p.login ?? null,
	);
}
