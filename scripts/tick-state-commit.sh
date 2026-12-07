#!/usr/bin/env bash
# Commits the worker's state directory to the tick-state branch and pushes it (D65, D78).
#
#   scripts/tick-state-commit.sh <state checkout> [branch, default tick-state]
#
# The state checkout is a clone of the state branch (the tick workflow checks it out into
# state/). Only these files may be committed, so nothing else (data/, evidence, logs, a lock)
# can reach git:
#   README.md, .gitignore, llm-breakers.json        (breaker state, no secrets; D69)
#   live/<hmac>.call.enc                             (AES-256-GCM sealed-call records; D78)
#   ledger/calls/<call_id>.json                      (our own revealed call records)
#   ledger/results.json, ledger/results.sha256       (scores recomputed from chain state; M5)
# Refuses main and master. Pushes with the remote already configured in the checkout; the
# workflow passes its token only in this step's environment.
set -euo pipefail
STATE="${1:?state checkout}"
BRANCH="${2:-tick-state}"
case "$BRANCH" in main|master) echo "tick-state-commit: refusing to commit state to $BRANCH" >&2; exit 2 ;; esac
cd "$STATE"
current="$(git rev-parse --abbrev-ref HEAD)"
[ "$current" = "$BRANCH" ] || { echo "tick-state-commit: checkout is on $current, expected $BRANCH" >&2; exit 2; }
bad="$(git ls-files --others --modified --exclude-standard | grep -Ev '^(README\.md|\.gitignore|llm-breakers\.json|live/[0-9a-f]{64}\.call\.enc|ledger/calls/[0-9]{1,20}\.json|ledger/results\.json|ledger/results\.sha256)$' || true)"
if [ -n "$bad" ]; then
  echo "tick-state-commit: refusing files outside the allowlist:" >&2
  echo "$bad" | sed 's/^/  /' >&2
  exit 2
fi
git add -A
if git diff --cached --quiet; then echo "tick-state-commit: no change"; exit 0; fi
git -c user.name="tailcall-tick" -c user.email="tailcall-tick@users.noreply.github.com" \
  commit -q -m "tick state $(date -u +%FT%TZ)${GITHUB_RUN_ID:+ run $GITHUB_RUN_ID}"
git push -q origin "HEAD:refs/heads/$BRANCH"
echo "tick-state-commit: pushed $(git rev-parse --short HEAD) to $BRANCH"
