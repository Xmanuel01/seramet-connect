#!/usr/bin/env bash
set -euo pipefail
repo=Xmanuel01/seramet-connect
pr=277
sha=0f97b9705d27efc8e9d2c6ef1351c158f807ab7b
cd "$(git rev-parse --show-toplevel)"
test "$(gh api user --jq .login)" = Xmanuel01 || { echo "Authenticate as Xmanuel01 first."; exit 1; }
test "$(gh pr view "$pr" -R "$repo" --json headRefOid --jq .headRefOid)" = "$sha" || { echo "PR head changed. Do not proceed."; exit 1; }
gh pr checks "$pr" -R "$repo" || true
# The missing owner status is expected; the trusted verifier below enforces all actual checks.
echo "Production approval for PR #$pr, exact commit $sha"
echo "This records owner approval, runs the existing approval verifier, then merges into main."
read -r -p "Type APPROVE to authorize this exact production release: " answer </dev/tty
test "$answer" = APPROVE || { echo "Cancelled."; exit 1; }
expiry=$(date -u -d '+1 hour' +%Y-%m-%dT%H:%M:%SZ)
nonce=$(node -e "console.log(require('crypto').randomUUID())")
body=$(printf 'SERAMET_SOLO_RELEASE_APPROVAL_V1\n{"commit":"%s","pull_request":277,"scope":"production-promotion","expires_at":"%s","nonce":"%s"}' "$sha" "$expiry" "$nonce")
id=$(gh api "repos/$repo/issues/$pr/comments" -f "body=$body" --jq .id)
verifier=$(mktemp --suffix=.mjs)
trap 'rm -f "$verifier"' EXIT
git show origin/main:scripts/solo-release-approval.mjs > "$verifier"
node "$verifier" --pr "$pr" --comment-id "$id" --sha "$sha" --scope production-promotion --publish-production-status
gh pr merge "$pr" -R "$repo" --merge --match-head-commit "$sha"
echo "Merge succeeded. Check Cloudflare for the production deployment result."
