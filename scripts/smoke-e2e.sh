#!/usr/bin/env bash
# End-to-end run against a deployed broker and real GitHub. A person approves
# the login in a browser; everything else is checked here:
#
#   1. agent-gh login as contributor (prints the approval link and code)
#   2. git clone and git push a branch, through the agent-gh git helper
#   3. gh pr create, through the gh shim
#   4. pushing a .github/workflows file is refused (contributor has no workflows)
#   5. the PR is closed and its branch deleted
#   6. agent-gh logout, then the old session token gets 401 from POST /token
#
#   AGENT_GH_BROKER=https://agent-gh-broker.example.workers.dev \
#   AGENT_GH_E2E_REPO=owner/scratch-repo \
#   pnpm smoke:e2e
#
# Needs git 2.30+, gh, and a built CLI (pnpm build). Runs in a throwaway HOME,
# so it never touches your own git or agent-gh config. It prints no token.
set -euo pipefail

broker="${AGENT_GH_BROKER:?set AGENT_GH_BROKER to the broker URL}"
repo="${AGENT_GH_E2E_REPO:-saba-ch/agent-gh-sandbox}"
root="$(cd "$(dirname "$0")/.." && pwd)"
cli="$root/packages/cli/dist/bin.js"
[ -f "$cli" ] || { echo "Build the CLI first: pnpm build" >&2; exit 1; }

work="$(mktemp -d)"
export HOME="$work/home"
mkdir -p "$HOME"
unset GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN XDG_CONFIG_HOME
export GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 GH_PROMPT_DISABLED=1
git config --global user.name "agent-gh e2e"
git config --global user.email "agent-gh-e2e@users.noreply.github.com"

run_id="${GITHUB_RUN_ID:-local-$(date +%s)}"
branch="agent-gh-e2e/$run_id"
bad_branch="agent-gh-e2e/$run_id-workflow"
pr_url=""

agh() { node "$cli" "$@"; }
step() { printf '\n== %s\n' "$*"; }
fail() { printf '\nFAILED: %s\n' "$*" >&2; exit 1; }

cleanup() {
	set +e
	if [ -n "$pr_url" ]; then gh pr close "$pr_url" --delete-branch > /dev/null 2>&1; fi
	agh logout > /dev/null 2>&1
	rm -rf "$work"
}
trap cleanup EXIT

step "Login to $repo as contributor at $broker"
agh login --broker "$broker" --repo "$repo" --role contributor --machine "agent-gh e2e $run_id"
export PATH="$HOME/.agent-gh/bin:$PATH"
agh status

session_token="$(node -e '
	const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
	const v = Object.values(s.sessions)[0];
	process.stdout.write(v ? v.session_token : "");
' "$HOME/.config/agent-gh/sessions.json")"
[ -n "$session_token" ] || fail "no session saved after login"
if [ -n "${GITHUB_ACTIONS:-}" ]; then echo "::add-mask::$session_token"; fi

step "git clone and push $branch"
git clone --quiet "https://github.com/$repo.git" "$work/repo"
cd "$work/repo"
git switch --quiet -c "$branch"
echo "agent-gh e2e run $run_id at $(date -u +%FT%TZ)" > "agent-gh-e2e-$run_id.txt"
git add .
git commit --quiet -m "agent-gh e2e run $run_id"
git push --quiet -u origin "$branch"

step "gh pr create"
default_branch="$(gh repo view "$repo" --json defaultBranchRef --jq .defaultBranchRef.name)"
pr_url="$(gh pr create --repo "$repo" --head "$branch" --base "$default_branch" --fill)"
echo "$pr_url"

step "Pushing a workflow file must be refused"
git switch --quiet -c "$bad_branch" "origin/$default_branch"
mkdir -p .github/workflows
printf 'on: workflow_dispatch\njobs: {}\n' > ".github/workflows/agent-gh-e2e-$run_id.yml"
git add .
git commit --quiet -m "agent-gh e2e: workflow file (must be refused)"
if push_out="$(git push --quiet origin "$bad_branch" 2>&1)"; then
	git push --quiet origin --delete "$bad_branch" || true
	fail "GitHub accepted a workflow file from a contributor token"
fi
echo "$push_out" | grep -qi "workflow" || fail "push failed for another reason: $push_out"
echo "Refused, as it should be."

step "Close the PR and delete its branch"
gh pr close "$pr_url" --delete-branch
pr_url=""

step "Logout, then the old session must be refused"
agh logout
status="$(curl -sS -o "$work/token.json" -w '%{http_code}' -X POST \
	-H "Authorization: Bearer $session_token" "$broker/token")"
[ "$status" = 401 ] || fail "POST /token after logout answered $status, not 401"
grep -q '"session_revoked"' "$work/token.json" || fail "POST /token after logout: $(cat "$work/token.json")"
echo "401 session_revoked, as it should be."

step "All checks passed"
