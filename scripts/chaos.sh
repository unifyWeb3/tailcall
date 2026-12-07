#!/usr/bin/env bash
# Chaos test of the live worker (build prompt section 9; D78). Local validator only.
#
#   scripts/chaos.sh [trials per failpoint per mode, default 10]
#
# For each mode (--once, --daemon) and each failpoint (after_store, after_sign, after_send,
# after_confirm), each trial:
#   1. new agent and resolver keys for the trial, funded by a local airdrop (never printed);
#   2. runs the worker with FAILPOINT set: it must die by SIGKILL at that point (exit 137);
#   3. runs it again without FAILPOINT: --once must exit 0; the daemon runs until the checks
#      hold (at most 90 s), then gets SIGTERM and must exit 0 within 12 s;
#   4. checks: exactly one Call account per intended call (2 per trial), calls_committed equal,
#      every account matching a local record, no record or outbox row left in a sending state,
#      and exactly one successful commit transaction per call.
# Calls are synthetic (sha256 pool labels, constant p = 5000; no Coingecko data, no LLM).
# Before any trial it checks that the program on the validator is byte-identical to
# target/deploy/tailcall.so, the binary that passed the program tests.
set -euo pipefail

TRIALS="${1:-10}"
RPC="${CHAOS_RPC:-http://127.0.0.1:8899}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${CHAOS_OUT:-$HOME/.cache/tailcall-tmp/chaos-$(date -u +%Y%m%dT%H%M%SZ)}"
PROGRAM_ID=3E23jTQeZ413qSB6K8nnGfFYDPiii7bN2H6ekQTgcfKB
RUN_ID="$(date -u +%s)"

case "$RPC" in
  http://127.0.0.1:*|http://localhost:*) ;;
  *) echo "chaos.sh: local validator only (CHAOS_RPC=$RPC)" >&2; exit 2 ;;
esac
mkdir -p "$OUT"
cd "$ROOT"

solana cluster-version --url "$RPC" >/dev/null || { echo "chaos.sh: no validator at $RPC" >&2; exit 2; }
solana program dump "$PROGRAM_ID" "$OUT/deployed.so" --url "$RPC" >/dev/null
TESTED="$(sha256sum target/deploy/tailcall.so | cut -d' ' -f1)"
DEPLOYED="$(sha256sum "$OUT/deployed.so" | cut -d' ' -f1)"
[ "$TESTED" = "$DEPLOYED" ] || { echo "chaos.sh: deployed program $DEPLOYED differs from the tested build $TESTED" >&2; exit 2; }
STARTED="$(date -u +%FT%TZ)"
echo "chaos.sh: $STARTED rpc $RPC; program sha256 $DEPLOYED (equals target/deploy/tailcall.so); $TRIALS trials per failpoint per mode; output $OUT"

worker() { node --import tsx apps/worker/src/main.ts --live "$@"; }
trial_tool() { node --import tsx apps/worker/src/cli/chaos-trial.ts "$@"; }

pass=0; fail=0
: > "$OUT/results.jsonl"
for mode in once daemon; do
  for fp in after_store after_sign after_send after_confirm; do
    for i in $(seq 1 "$TRIALS"); do
      T="$OUT/$mode-$fp-$i"
      mkdir -p "$T"
      export SOLANA_RPC_URL="$RPC" AGENT_KEYPAIR_PATH="$T/agent.json" RESOLVER_KEYPAIR_PATH="$T/resolver.json" \
        TICK_STATE_DIR="$T/state" LIVE_DATA_DIR="$T/scratch" LIVE_SOURCE=synthetic SYNTHETIC_CALLS=2 \
        CHAOS_LABEL="$RUN_ID-$mode-$fp-$i" LOG_LEVEL=warn WORKER_TICK_SECONDS=30
      trial_tool keys "$T"
      started=$(date -u +%s)

      # 1. Crash run.
      set +e
      if [ "$mode" = once ]; then
        FAILPOINT="$fp" worker --once >"$T/run1.log" 2>&1; code1=$?
      else
        FAILPOINT="$fp" timeout 120 node --import tsx apps/worker/src/main.ts --live --daemon >"$T/run1.log" 2>&1; code1=$?
      fi
      set -e

      # 2. Recovery run.
      code2=0; stopcode=0
      if [ "$mode" = once ]; then
        set +e; worker --once >"$T/run2.log" 2>&1; code2=$?; set -e
      else
        node --import tsx apps/worker/src/main.ts --live --daemon >"$T/run2.log" 2>&1 &
        pid=$!
        for _ in $(seq 1 45); do
          if trial_tool check "$T" 2 >/dev/null 2>&1; then break; fi
          sleep 2
        done
        kill -TERM "$pid"
        set +e
        timeout 12 tail --pid="$pid" -f /dev/null; [ $? -eq 0 ] || stopcode=124
        wait "$pid"; code2=$?
        set -e
      fi

      # 3. Checks.
      set +e; result="$(trial_tool check "$T" 2)"; ccode=$?; set -e
      ok=true
      [ "$code1" -eq 137 ] || ok=false
      [ "$code2" -eq 0 ] || ok=false
      [ "$stopcode" -eq 0 ] || ok=false
      [ "$ccode" -eq 0 ] || ok=false
      secs=$(( $(date -u +%s) - started ))
      line="{\"mode\":\"$mode\",\"failpoint\":\"$fp\",\"trial\":$i,\"ok\":$ok,\"crash_exit\":$code1,\"recovery_exit\":$code2,\"sigterm_within_12s\":$([ "$stopcode" -eq 0 ] && echo true || echo false),\"secs\":$secs,\"check\":$result}"
      echo "$line" >> "$OUT/results.jsonl"
      if $ok; then pass=$((pass + 1)); else fail=$((fail + 1)); echo "FAIL $line" >&2; fi
      printf '%s %-13s %2s %s\n' "$mode" "$fp" "$i" "$($ok && echo ok || echo FAIL)"
    done
  done
done

echo "chaos.sh: $(date -u +%FT%TZ) passed $pass, failed $fail (results: $OUT/results.jsonl)"
node -e '
const rows = require("fs").readFileSync(process.argv[1], "utf8").trim().split("\n").map(JSON.parse);
const t = {};
for (const r of rows) { const k = r.mode + " " + r.failpoint; t[k] ??= [0, 0]; t[k][0] += r.ok ? 1 : 0; t[k][1]++; }
for (const [k, [p, n]] of Object.entries(t)) console.log(k.padEnd(22), `${p}/${n}`);
' "$OUT/results.jsonl" | tee "$OUT/summary.txt"
# The C3 summary in the format results.json reads (copy it to ledger/chaos.json to publish it).
node -e '
const [file, sha, started, ended, rev] = process.argv.slice(1);
const rows = require("fs").readFileSync(file, "utf8").trim().split("\n").map(JSON.parse);
const cells = {};
for (const r of rows) { const k = r.mode + " " + r.failpoint; cells[k] ??= [0, 0]; cells[k][0] += r.ok ? 1 : 0; cells[k][1]++; }
console.log(JSON.stringify({ cells, program_sha256: sha, runs: [`${started} to ${ended}, scripts/chaos.sh on commit ${rev}, local validator`] }, null, 2));
' "$OUT/results.jsonl" "$DEPLOYED" "$STARTED" "$(date -u +%FT%TZ)" "$(git rev-parse --short HEAD)$(git diff --quiet HEAD || echo '+dirty')" > "$OUT/chaos.json"
[ "$fail" -eq 0 ]
