# Public readiness checklist (repository flip, 2026-12-09)

Ruling (research/human-answers.md, "Deployment ruling 2026-12-05"; D64): option B. The repository
goes public on 2026-12-09, before the first sealed call, after the full-history secrets sweep and
this checklist pass. The full pipeline (analysis, sealing, reveal, resolve) then runs on GitHub
Actions ticks; the laptop daemon is for shadow mode and local development only.

How to use: run every item on the commit to be flipped, tick it, and record the date, commit and
evidence (command output summary) next to it. Any unticked item blocks the flip. Never paste a key
or a CoinGecko-sourced value into this file.

Baseline check 2026-12-05 (commit `f53f536`; see "Evidence so far"): items marked ✔ passed
then and must be re-run at flip time.

## 1. Secrets

- [ ] `pnpm run ci` passes (secret scan of the tree, exact values of every key plus patterns).
- [ ] `node scripts/secret-scan.mjs --history` passes: every commit on every branch.
      ✔ 2026-12-05: OK.
- [ ] `.env`, `*.keypair.json`, `keys/` never appear in history:
      `git log --all --format= --name-only | grep -E '(^|/)\.env$|keypair|^keys/'` prints nothing.
- [ ] No key in any Actions run log, artifact or cache from the private period. Existing runs
      (`gh run list --limit 100`): 1 run so far (ci, workflow_dispatch, 2026-12-04, failed). Review
      its log, then delete every private-period run whose log you have not read
      (`gh run delete <id>`): run logs become public with the repository. The human deletes the
      Dec 4 run (ruling 2026-12-05).
- [ ] No secret in issue, pull request or commit comments, releases, wiki or Pages (none exist
      as of 2026-12-05; re-check).
- [ ] Commit author and committer emails are GitHub noreply addresses.
      ✔ 2026-12-05: 1 distinct address, noreply.

## 2. No CoinGecko-sourced value in tracked files or history

Terms-safe mode (docs/TERMS.md): no raw payload, value, hash or Merkle root of CoinGecko data in
git. Synthetic fixtures (made-up numbers, `Synth…`/`Synthetic…` addresses) are fine.

- [ ] Untracked and absent from all history: `research/` (including research/evidence),
      `_refs/`, saved documentation pages, `data/` (raw payloads, SQLite, reports),
      `COINGECKO-PROMPT-*.md`, `long-tail-ai-agents-coingecko-research.md`, `*:Zone.Identifier`.
      Check: `git log --all --format= --name-only | sort -u | grep -E '^(research|_refs|data)/|COINGECKO-PROMPT|long-tail|Zone\.Identifier'`
      prints nothing. ✔ 2026-12-05: nothing; every path ever committed is in the current tree.
- [ ] `.gitignore` still lists all of the above. ✔ 2026-12-05.
- [ ] No pool or token address other than synthetic ones in tracked files:
      `git grep -nE '\b[1-9A-HJ-NP-Za-km-z]{32,44}\b' -- . ':!pnpm-lock.yaml'` shows only
      synthetic addresses, test vectors and hashes. ✔ 2026-12-05.
- [ ] No market value (price, reserve, volume, holders) from a live response in docs or ledger/.
      Test vectors in docs/HASHING.md and scripts/hash-vectors.ts are synthetic (M0, before any
      live call). ✔ 2026-12-05: docs hold rule constants and counts only.
- [ ] `docs/samples/` holds only synthetic-fixture outputs (`data_label: SYNTHETIC FIXTURE`).
- [ ] `ledger/` holds only our own outputs (key fingerprint, shadow spread record, later calls and
      outcomes); no pool name, token text or CoinGecko value. Decide whether
      `ledger/shadow-spread.json` is committed (it is regenerated every tick).
- [ ] The same three checks over history: `git log --all -p | grep -cE '<pattern>'` for the
      address pattern and for `reserve_in_usd"\s*:\s*"[0-9]` returns only synthetic hits.

## 3. README

- [ ] Top: "Powered by CoinGecko" with a link (D61), and the not-affiliated notice.
- [ ] "Data and terms" (present since 2026-12-05): re-read against what the code stores, shows
      and publishes at flip time.
- [ ] "Lineage" (build prompt section 13): the three earlier repos plus the Precall and Hindsight
      ideas, with links, stated as patterns only; anything ported from memory of those designs is
      named here. ✔ Draft 2026-12-05; open: the Hindsight line (marked TODO in the README).
- [ ] "How CoinGecko is used", "How Solana is used", "Limitations", setup with `.env.example`,
      and the run modes. Honest about how the worker runs (Actions ticks; no claimed uptime).
- [ ] docs/ATTRIBUTION_AUDIT.md re-run for every surface that exists at flip time.
- [ ] Every claim in the README points to code or a test that does it (D72). At the flip, list
      each README claim with its file in docs/README_CLAIMS_AUDIT.md and resolve every open row
      (add the test, or reword the claim as a plan). Draft list 2026-12-06: 0 open rows; `pnpm recheck` is planned and stays out of the README until built.

## 4. Licence

- [ ] `LICENSE`: MIT (ruling 2026-12-05). It covers our code only, not CoinGecko data or brand;
      the README says so. ✔ 2026-12-05 (copyright holder "unifyWeb3": change it if you prefer).

## 5. No copied code

- [ ] No file or code copied from `_refs/` or any earlier project (build prompt directive 2):
      long-line overlap check of tracked source against `_refs/` finds no verbatim match.
      ✔ 2026-12-05: 0 of 1,696 tracked lines of 60+ characters found in 270 reference files.
- [ ] First commit 2026-12-04 (`676e7f1`), within the hackathon window (from Dec 1).

## 6. Workflows (rules for M4, D65)

- [ ] CI workflow: `on: pull_request` and `workflow_dispatch` only; never `pull_request_target`;
      top-level `permissions: contents: read`. ✔ `.github/workflows/ci.yml` has these today.
- [ ] Tick workflow: `on: schedule` and `workflow_dispatch` only; no `push` or `pull_request`
      trigger; job-level minimal `permissions` (`contents: write` only on the job that pushes
      state, nothing else); `concurrency: { group: tick, cancel-in-progress: false }` so ticks
      never overlap and a running tick is never killed mid-transaction.
- [ ] Every `uses:` is pinned to a full-length commit SHA, with the tag in a comment. Today
      `ci.yml` uses tags (`actions/checkout@v4`, `pnpm/action-setup@v4`, `actions/setup-node@v4`):
      pin them before the flip. ✔ 2026-12-05: pinned to the commits `v4` pointed to (checkout
      v4.4.0, pnpm/action-setup v4.3.0, setup-node v4.4.0); checkout also has
      `persist-credentials: false`.
- [ ] No secret is echoed: secrets reach steps only as `env:` on the step that needs them; no
      `set -x`, no `echo $SECRET`, no secret in `run:` command lines or in `with:` of third-party
      actions; the D63 test (no CoinGecko value in tick output) passes.
- [ ] Tick state commits go to a dedicated branch (for example `tick-state`), never to `main`.
      `main` changes only through reviewed pull requests. 2026-12-06 (M4, D78): `tick.yml` checks
      out `tick-state` into `state/` and commits only through `scripts/tick-state-commit.sh`, which
      refuses `main`/`master` and any file outside its allowlist (tested against a local bare
      repository; nothing pushed). Still to do by hand before the first run: create the orphan
      branch `tick-state` (README.md only); add the `tick` environment secrets `COINGECKO_API_KEY`,
      `LLM_API_KEY`, `LEDGER_KEY`, `AGENT_SECRET_KEY`, `RESOLVER_SECRET_KEY` (keypair JSON arrays)
      and variables `LLM_BASE_URL`, `LLM_MODELS`; revoke the upgrade authority (D77), or the
      worker refuses to start on devnet.
- [ ] Remove the stale comment in `ci.yml` ("The repo is private until submission…"). ✔ 2026-12-05.
- [ ] Fork pull requests get no repository secrets: they run the pattern-only secret scan (ruling
      2026-12-05). ✔ 2026-12-05: a `FORK_PR` step sets `SECRET_SCAN_ALLOW_NO_VALUES=1` and passes no
      secret; same-repository PRs and manual runs keep the fail-closed exact-value scan. Checked in
      a clean clone without `.env`: no flag exits 1, fork mode exits 0.
- [ ] Note: scheduled workflows run from the default branch; the tick workflow file lives on
      `main` and checks out the state branch.

## 7. GitHub settings to change by hand at flip time

Names as on GitHub Docs ("Managing GitHub Actions settings for a repository", read 2026-12-05).

Before changing visibility:
- [ ] Settings → Actions → General → Actions permissions: "Allow OWNER, and select non-OWNER,
      actions and reusable workflows", with "Allow actions created by GitHub" and an explicit
      allowlist for anything else (for example `pnpm/action-setup`).
- [ ] Same page: enable "Require actions to be pinned to a full-length commit SHA".
- [ ] Same page → "Approval for running fork pull request workflows from contributors": choose
      "Require approval for all external contributors".
- [ ] Same page → Workflow permissions: the restricted setting (read access for contents and
      packages only); untick "Allow GitHub Actions to create and approve pull requests".
- [ ] Secrets: move the tick's secrets (CoinGecko key, LLM key, `LEDGER_KEY`, agent keypair) into
      an Environment (for example `tick`) whose deployment branches are limited to `main`; the
      tick job uses that environment. Keep only what CI needs as repository secrets.
- [ ] Rulesets: `main`: require a pull request and the `ci` status check, block force pushes and
      deletion. State branch: block force pushes and deletion.
- [ ] Settings → Code security: enable secret scanning and push protection, Dependabot alerts,
      private vulnerability reporting.
- [ ] Settings → General → Features: turn off Wiki (and Projects/Discussions if unused).
- [ ] Review collaborators, deploy keys and webhooks; remove any not needed.
- [ ] Delete private-period Actions runs not reviewed in section 1.

Flip:
- [ ] Settings → General → Danger Zone → Change visibility → Public.

After:
- [ ] Signed out (private window), the repository, README and an Actions run page load, and
      `git clone` works without credentials.
- [ ] Re-run `node scripts/secret-scan.mjs --history` on a fresh clone.
- [ ] Record the flip time and commit in docs/PROGRESS.md.

## Consequences of the flip (for planning)

- GitHub Actions: standard GitHub-hosted runners are free in public repositories (GitHub Docs,
  "About billing for GitHub Actions", read 2026-12-05). The 900-minute projection in PROGRESS
  then applies only to ticks run while the repository is still private.
- Job logs, workflow files and every committed file are public from the flip on; the D63 test and
  section 2 exist for this.

## Submission readiness (moved from the README on 2026-12-12)

State on 2026-12-12, branch `restyle-check-page`.

- [x] `pnpm run ci` passes: secret scan, no-any check, typecheck and the full test suite.
- [x] `pnpm web:build` regenerates `apps/web/api/check.mjs` from `apps/web/src`.
- [x] The page is checked at 1440 px and 390 px, light and dark, with a mocked API and no horizontal
      overflow.
- [x] The policy bar, guardrail actions, evidence cards and clipboard receipt are exercised in a
      headless browser; the receipt carries the seven keys listed under "What it does".
- [x] `CALIBRATION_K=0.1` is set in `.github/workflows/tick.yml`; the check route defaults to the
      same K.
- [x] `.env.example` has empty values for both API keys; no secret is tracked.
- [x] Program upgrade authority revoked on 2026-12-12 (`--final`); the live page shows it as revoked.
- [ ] The `tick` environment's secrets and variables are set before the first scheduled run.
- [x] Live page URL added at the top (https://tailcall.vercel.app).
- [ ] Demo video link added under Demo video.
