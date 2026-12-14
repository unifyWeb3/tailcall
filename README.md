<div align="center">

<img src="docs/brand/tailcall-hero.jpg" alt="Tailcall's check page: paste a Solana pool address and get two one-hour probabilities" width="760" />

# Tailcall

[![MIT](https://img.shields.io/badge/license-MIT-black)](LICENSE)
![tests](https://img.shields.io/badge/tests-passing-2FA46A)
[![verify](https://github.com/unifyWeb3/tailcall/actions/workflows/verify.yml/badge.svg)](https://github.com/unifyWeb3/tailcall/actions/workflows/verify.yml)
![record](https://img.shields.io/badge/sealed%20record-Solana%20devnet-9945FF)
![data](https://img.shields.io/badge/data-CoinGecko%20on--chain%20API-8DC63F)
[![live](https://img.shields.io/badge/live-tailcall.vercel.app-111111)](https://tailcall.vercel.app)

### Will this pool hold for the next hour? **Ask an agent that can't hide its misses.**

Tailcall is for Solana DEX traders and trading agents who, before a buy, need to know whether a new
pool's liquidity and price will hold for the next hour. It reads the pool through the **CoinGecko
on-chain API**, returns two calibrated probabilities, and **seals every forecast in its public
record on Solana before its hour begins**, so the track record can't be edited after the fact.

**[ Live app ↗ ](https://tailcall.vercel.app)** · **[ Demo video ↗ ](#demo-video)** · **[ Sealed record ↗ ](https://tailcall.vercel.app/#record)** · **[ Verify it yourself ↗ ](#verify-it-yourself-in-30-seconds)**

Data provided by [CoinGecko](https://www.coingecko.com) (https://www.coingecko.com/en/api/).
On-chain data provided by [GeckoTerminal](https://www.geckoterminal.com). Tailcall is an
independent project, not affiliated with or endorsed by CoinGecko.

</div>

---

- [For judges](#for-judges)
- [What Tailcall is](#what-tailcall-is)
- [Demo video](#demo-video)
- [Screenshots](#screenshots)
- [How it works](#how-it-works)
- [Use it from an agent](#use-it-from-an-agent)
- [Verify it yourself in 30 seconds](#verify-it-yourself-in-30-seconds)
- [Results](#results)
- [What's real vs simplified](#whats-real-vs-simplified)
- [How the CoinGecko API is used](#how-the-coingecko-api-is-used)
- [How Solana is used](#how-solana-is-used)
- [Repository layout](#repository-layout)
- [Run it locally](#run-it-locally)
- [Data and terms](#data-and-terms)
- [Licence](#licence)

## For judges

| You want to | Do this |
| --- | --- |
| See it work in under a minute | Open <https://tailcall.vercel.app>, pick a sample pool, press Check |
| See the sealed record | <https://tailcall.vercel.app/#record>: every call, read from Solana devnet in your browser |
| Verify a result without trusting us | Open <https://tailcall.vercel.app/verify> and press "A real receipt" (no clone, no Node), or press `Copy guardrail JSON` and run `node scripts/verify-receipt.mjs receipt.json` |
| Re-derive the record from the chain | `git fetch origin tick-state && git worktree add ../tailcall-state origin/tick-state && pnpm verify --ledger ../tailcall-state/ledger --strict` (no key, no funds; the live ledger is on the `tick-state` branch) |
| Use it from a chat | Message [@tailcall_check_bot](https://t.me/tailcall_check_bot) with a pool address, or `/help` |
| Run the tests | `SECRET_SCAN_ALLOW_NO_VALUES=1 pnpm run ci` |
| Call it from an agent | MCP at `https://tailcall.vercel.app/mcp` ([how](#use-it-from-an-agent)), or [`llms.txt`](apps/web/public/llms.txt) |
| Ask for a Jupiter quote | Call `check_trade_price` with `jupiter: true` over MCP, or `GET /api/check?price=1&token=<mint>&jupiter=1`; it derives the USD price from a keyless Jupiter Swap V2 USDC route, then runs the same CoinGecko price check and returns a verifiable receipt. No wallet, no taker, no transaction |
| Watch the 3-minute story | [Demo video](#demo-video) |

Tailcall was built from 4 December 2026 for this hackathon, after the 1 December cut-off; nothing in
this repository predates it.

A three-minute path: check a pool and flip the risk policy; copy the receipt and verify it; open
the sealed record and the program on the explorer; read the shadow record and the calibration
table under [Results](#results).

## What Tailcall is

Most AI trading signals can't be checked: a bad call is quietly forgotten and a good one is
screenshotted. Tailcall answers two narrow questions about a Solana pool and keeps score in public:

- **`LP_HOLD_1H`:** liquidity providers remove less than USD 5,000 in the next hour.
- **`NO_CRASH_1H`:** the lowest price in the next hour stays at or above half of the last complete
  minute's close.

What you can do with it:

- **Check a pool.** Paste a Solana pool address. A server function reads the pool from CoinGecko,
  runs the agent and returns both probabilities. A deterministic verifier checks every number the
  agent cites against the evidence. Two evidence cards show the pool and token values with the
  CoinGecko endpoint and fetch time behind them; a third shows the calibration from raw to sealed
  p.
- **Apply a risk policy.** Pick Conservative (75%), Balanced (60%) or Speculative (45%). Both rules
  must clear the threshold and pass their gates, and the token must clear four security checks
  read from CoinGecko's token info: the mint authority and the freeze authority are revoked,
  the honeypot flag is not set to yes, and the top 10 holders own less than 50% of supply. A
  failed check blocks under every policy, and missing security data blocks too (CoinGecko's
  usual `unknown` honeypot answer does not). A pass links to Jupiter, GeckoTerminal and
  Solscan; a block shows a disabled `Swap guardrail blocked` action. `Copy guardrail JSON` copies a
  receipt another agent can act on (`pool`, `policy`, `decision`, `rules` with `p_bps`, `raw_p_bps`
  and `b1_bps` per rule, `calibrationK`, `checkedAt`, `programId`, `baseToken`, `model`,
  `security` with the four facts and the blocks they trigger, `receiptSha256`). The hash covers the
  pool, both rules' raw and calibrated probabilities, K, the security facts, the model and the
  check time, so anyone can tell whether a receipt was edited after it was issued.
  `pnpm verify:receipt <file>` (or the JSON on stdin) is keyless and recomputes the calibrated p
  from raw, B1 and K, the security blocks, the policy decision, and the hash, refusing with every reason found when
  they do not match. `Share card` downloads a PNG of the same result.
- **Check a trade's price.** An agent about to swap sends the price its quote implies; Tailcall
  compares it with CoinGecko's token price and blocks when the gap is too wide (`check_trade_price`
  over MCP, or `GET /api/check?price=1&token=<mint>&quote_price_usd=<n>`). With `jupiter: true` on
  the MCP tool, or `&jupiter=1` on the HTTP route, Tailcall derives that price from a live Jupiter
  Swap V2 route instead, with USDC on one side and no key or wallet. The receipt is hashed and
  `pnpm verify:receipt` recomputes the gap, the blocks and the decision. If CoinGecko is down or has
  no price, you get an error or a BLOCK, never a pass.
- **Ask why.** `Why this decision` under the verdict lists every reason it blocked, or every check
  it cleared, each with the number, the limit and where it came from. Every result
  also shows how far the pool's own price is from CoinGecko's token price.
- **See the track record.** The page reads every sealed call straight from the Solana program in
  your browser, with wins, losses, pending and unresolvable calls, a raw-account inspector and
  explorer links. No Tailcall server sits between you and the record.

| | |
| --- | --- |
| Program (Solana devnet), upgrade authority **none** | [`3E23jTQeZ413qSB6K8nnGfFYDPiii7bN2H6ekQTgcfKB`](https://explorer.solana.com/address/3E23jTQeZ413qSB6K8nnGfFYDPiii7bN2H6ekQTgcfKB?cluster=devnet) |
| Production agent authority | [`EgMTkUVsPFc8H73Hhxiu3JGBoK1xdExNv1jzKu8gMACD`](https://explorer.solana.com/address/EgMTkUVsPFc8H73Hhxiu3JGBoK1xdExNv1jzKu8gMACD?cluster=devnet) |
| Rehearsal agent authority (demo key, labelled on the page) | [`5wzEzpDFarqpnxT1mUGh6aapPJumzUJ2dJNQJQ4aC18w`](https://explorer.solana.com/address/5wzEzpDFarqpnxT1mUGh6aapPJumzUJ2dJNQJQ4aC18w?cluster=devnet) |
| Live app | <https://tailcall.vercel.app> |
| Sealing worker | [`.github/workflows/tick.yml`](.github/workflows/tick.yml), every 13 minutes; a nudge (`apps/web/src/nudge.ts`) re-dispatches it when GitHub's schedule is late (D90) |
| Decision log | [`docs/DECISIONS.md`](docs/DECISIONS.md) |
| Claims committed before the data | [`docs/CLAIM_LEDGER.md`](docs/CLAIM_LEDGER.md) |

## Demo video

**Length 2:48.** Watch it on [YouTube](https://www.youtube.com/watch?v=VX0W-hwmsb8), or as the
[served MP4](https://tailcall.vercel.app/tailcall-demo.mp4) (same file as
`apps/web/public/tailcall-demo.mp4` in this repo, SHA-256
`7a6232f68a9f007e9b84f0d2b97e8bb07adbffa9612d4b44942014fa62d274d8`; captions:
[`tailcall-demo.srt`](apps/web/public/tailcall-demo.srt)). 1920×1080, 30 fps, H.264 and AAC;
voice at −16 LUFS integrated.

A narrated film of three minutes or less: the problem, a live pool check with the policy bar and
evidence cards, the sealed record and its account inspector, the shadow record and calibration,
and what the agent does not claim.

## Screenshots

| The check | The sealed record | The shadow record |
| --- | --- | --- |
| <img src="docs/brand/tailcall-hero.jpg" alt="The check page: paste a pool address, or try a trending pool" width="260" /> | <img src="docs/brand/track-record.jpg" alt="The sealed record read from Solana, with the revoked upgrade authority" width="260" /> | <img src="docs/brand/shadow-record.jpg" alt="The shadow record: negative skill scores before calibration" width="260" /> |

## How it works

```
  CoinGecko on-chain API        the agent                      Solana devnet
  ──────────────────────        ─────────                      ─────────────
  new and trending pools  ──►   scout (30 min to 24 h old,
                                liquidity and activity filters)
  pool, token info,       ──►   features (40 per pool)
  candles, holders,             analyst (LLM) writes raw p
  trades, LP events             verifier checks every number
                                skeptic can veto
                                p = B1 + 0.1 × (raw − B1)  ──►  commit_call: hash of call + salt
                                                                 (before t0, bound to the agent key)
                                ... the hour passes ...
  candles, LP events      ──►   resolve the outcome        ──►  reveal_call: program re-hashes, refuses a mismatch
                                                           ──►  resolve_call: outcome written, Brier counted
```

1. **Scout.** Every 13 minutes a GitHub Actions worker reads new and trending Solana pools and keeps
   those 30 minutes to 24 hours old that pass liquidity and activity filters.
2. **Gather evidence.** Pool detail, token info and one-minute candles, plus up to four optional
   endpoints chosen by a planner step.
3. **Forecast.** An LLM analyst writes p(YES) for each rule. A deterministic verifier checks every
   number it cites against the evidence, and a skeptic step can veto. An ungrounded forecast is
   dropped, not sealed.
4. **Calibrate.** The raw p is shrunk toward the rule's resolved base rate B1 (see [Results](#results)).
5. **Seal.** The worker commits SHA-256 over the agent's address, the call id, the call bytes and a
   secret salt, before the hour starts (at most 15 minutes ahead).
6. **Reveal and resolve.** After the hour the call is revealed, the program recomputes the hash, and
   the resolver writes the outcome read from CoinGecko liquidity events or candles.
7. **Score.** `pnpm results` turns chain state into Brier scores against the base rates, with a
   bootstrap interval. Anyone can recompute it.

The program has no instruction that closes or edits a call, and its upgrade authority is revoked,
so a miss stays listed.

## Use it from an agent

Tailcall is also an MCP server (Streamable HTTP, no sessions, no key). It wraps our own API; it is
not the CoinGecko MCP server (it works alongside it: an agent can use CoinGecko's own server for
market data and Tailcall's for the guardrail). Four tools:

- `check_pool`: the same check as the page, under a risk policy (`conservative`, `balanced` or
  `speculative`), returning the guardrail receipt with `PASS` or `BLOCK`. It shares the page's rate
  limits (6 checks per IP per 10 minutes). It also returns `why`, the reasons behind the decision.
  Pass `quote_price_usd` and it runs the trade price check on the pool's token too, and
  `combined_decision` is `PASS` only when both pass.
- `check_trade_price`: a price check for an agent trade. Give it the token mint and the USD price
  your swap quote implies; it compares that with CoinGecko's token price and returns `PASS` or
  `BLOCK` in a hashed receipt. Set `jupiter: true` instead of `quote_price_usd` and Tailcall asks
  Jupiter's aggregator for a live USDC route, derives the price from the raw amounts and runs the
  same check; the route is returned as `quote` beside the receipt, not inside it, so the receipt
  still verifies offline. It blocks when the gap is wider than `max_gap_bps` (default 300 = 3%),
  when CoinGecko reports a last trade older than 15 minutes, or when CoinGecko has no price. One
  CoinGecko call and, in Jupiter mode, one quote plus one mint read, no forecast, 30 checks per IP
  per 10 minutes.
- `verify_receipt`: the offline verifier as a tool, for both kinds of receipt. It recomputes each
  calibrated probability, the security blocks, the quote-to-market gap, the decision and the receipt
  hash, and refuses with every reason found.
- `get_record`: the sealed production record, read from Solana devnet: sealed, revealed, resolved,
  unresolvable and pending counts, per-rule results, and the Brier skill score against the base
  rate. Read-only; use it to judge the forecaster before trusting a check. It says the RPC did not
  answer rather than returning a stale record.

```sh
claude mcp add --transport http tailcall https://tailcall.vercel.app/mcp
```

Any MCP client that supports HTTP servers takes the same URL. Or give an agent this line:

> Read https://tailcall.vercel.app/llms.txt and use Tailcall as my Solana pool risk check: before buying a new pool, read `get_record`, then call `check_pool` under balanced, do not buy on BLOCK, keep the receipt, and verify it with `verify_receipt`.

Without a client:

```sh
curl -s https://tailcall.vercel.app/mcp -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

A browser `GET` on `/mcp` returns a short usage page; the protocol itself is JSON-RPC over `POST`,
so use the curl above or an MCP client.

A real session, trimmed (2026-12-14, 02:34 UTC):

```console
$ curl -s https://tailcall.vercel.app/mcp -H 'content-type: application/json' \
    -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"check_pool","arguments":{"pool":"52Kh39tk2Y6vSEg4L74vM67gBuh1ox2jp4MnPhrzcvPW","policy":"balanced"}}}'
{"decision":"BLOCK",
 "policy":{"name":"Balanced","threshold_pct":60},
 "receipt":{"rules":[{"rule":"LP_HOLD_1H","p_pct":54.5},
                     {"rule":"NO_CRASH_1H","p_pct":62.3}],
            "security":{"blocks":["SECURITY_DATA_MISSING"]},
            "receiptSha256":"1f6eb75a584a5f6f83c2df7a8b279d3a7273871840c36006e6eb5e3ae377d60a"}}
$ curl -s https://tailcall.vercel.app/mcp -H 'content-type: application/json' \
    -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_record","arguments":{}}}'
{"sealed":47,"revealed":43,"resolved":28,"unresolvable":13,"pending":6,
 "right":19,"wrong":9,"skill":{"resolved":28,"meanBrier":0.2,"bss":0.23}}
```

An agent that does not speak MCP can read [`llms.txt`](apps/web/public/llms.txt) and call
`GET /api/check?pool=` directly, or `GET /api/check?price=1&token=<mint>&quote_price_usd=<n>` for the
price check. Add `&jupiter=1` instead of `quote_price_usd` for a live Jupiter quote. The code is
`apps/web/src/mcp.ts`, tested in
`apps/web/test/mcp.test.ts` (a receipt from `check_pool` passes `verify_receipt`).

## Check a pool from Telegram

[@tailcall_check_bot](https://t.me/tailcall_check_bot) is the same check in a chat, for people who
do not run an MCP client. Send a pool address, or `/check <pool> [conservative|balanced|speculative]`.
`/record` returns the sealed record read from Solana devnet, and `/help` lists the commands.

A reply carries the verdict, the pool and policy, a market snapshot, both calibrated probabilities,
the first reason, the token-security result and the receipt hash. The snapshot is context from the
same CoinGecko fields the forecast used: price, the last hour's change, 24h volume, liquidity,
holders and top-10 share, then 1h buys and sells and how that hour compares with the day's pace. It
is not a second forecast.

If CoinGecko omits this pool's detail on that attempt, the bot says so and asks you to resend; a
missing forecast is never turned into a PASS or a guessed snapshot. One check per chat every 2
minutes. The bot stores no messages, receipts or chat ids beyond a per-instance cooldown. It is a
human surface over the same check, not a separate model or pipeline.

## Verify it yourself in 30 seconds

Open <https://tailcall.vercel.app/verify> to paste a receipt and verify it in the browser:
no clone, no Node, no upload. The page runs the same `apps/web/public/verify-core.js` as the CLI
below, with WebCrypto's SHA-256. Or, from a terminal (no key, no wallet):

```bash
# The program is immutable: "authority": null in the programdata account
curl -s https://api.devnet.solana.com -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getAccountInfo","params":["3E23jTQeZ413qSB6K8nnGfFYDPiii7bN2H6ekQTgcfKB",{"encoding":"jsonParsed"}]}' | jq -r '.result.value.data.parsed.info.programData' \
  | xargs -I{} curl -s https://api.devnet.solana.com -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getAccountInfo","params":["{}",{"encoding":"jsonParsed"}]}' | jq '.result.value.data.parsed.info.authority'

# Three trending pools the page offers, read live from CoinGecko by the server function
curl -s "https://tailcall.vercel.app/api/check?samples=1" | jq -c '.pools'

# A full check on one pool: both rules, raw and calibrated p, K
curl -s "https://tailcall.vercel.app/api/check?pool=<a Solana pool address>" | jq '{status, calibration_k, rules: [.rules[] | {rule, raw_p_bps, p_bps}]}'
```

The track record needs no command: open <https://tailcall.vercel.app/#record>. Your browser reads
the Call and Agent accounts from the public devnet RPC and decodes them itself. Add
`?rpc=<your devnet RPC>` to the address if the public RPC rate-limits you.

### With a clone

No key and no funds are needed for the first two.

- `pnpm verify [--ledger <dir>] [--agent <authority>]` (the live ledger is the `ledger/` folder of the
  `tick-state` branch; `main` holds none) reads the program's upgrade authority, then
  checks every call record in `<dir>/calls` against its Call account on devnet. It derives the call
  id again, recomputes the commitment from the revealed call bytes and salt, and compares p, the
  rule, the window, `committed_ts ≤ t0`, the status and the outcome. It checks that
  `calls_committed` equals the number of Call accounts. Last, it recomputes `results.json` at that
  file's own `as_of` and compares it byte for byte, along with `results.sha256`.
- `pnpm results` writes `results.json` from chain state: Brier scores against the B0 and B1
  baselines, BSS with a seeded bootstrap interval, `w = n / (n + 20)` and `bss_shrunk` beside it,
  and the claim statuses.
- `pnpm recheck <call_id>` re-derives one outcome with your own Coingecko key and compares it with
  the on-chain outcome. It keeps no payload: a temporary directory under a throwaway key, deleted
  on exit. Without a key it prints `SKIPPED (no key)` and exits 3. `--keyless` covers
  `NO_CRASH_1H` only.

## Results

State at the record's cutoff, 2026-12-14 12:00 UTC. The [live record](https://tailcall.vercel.app/#record) is authoritative, and the MCP tool `get_record` returns the same numbers read from devnet.

| Record | Calls | What it shows |
| --- | --- | --- |
| Production (sealed) | 63 sealed, 41 resolved | Mean Brier 0.176 and BSS +0.19 against the base rate on the 41 resolved calls (LP_HOLD_1H +0.26, NO_CRASH_1H +0.08); 13 unresolvable (CoinGecko data gaps), 9 pending at the cutoff. Forty-one calls is still a small sample: both rules' 95% intervals include zero, so this is above the base rate, not evidence of an edge. Every one stays listed, hit or miss |
| Rehearsal agent (demo key, devnet) | 6 sealed, 5 resolved | The full commit → reveal → resolve path works on chain. Mean Brier 0.388; not part of the record |
| Shadow mode (no chain writes) | 135, from 2026-12-06 to 2026-12-07 | The raw agent was overconfident and scored below the base rate |

The worker seals calls in bursts as new pools are admitted, so the sealed and pending counts move; the resolved score changes more slowly. `get_record` and the page read the current state.

Shadow record, by rule:

| Rule | Resolved with B1 logged (YES) | Brier, agent | Brier, base rate | BSS |
| --- | --- | --- | --- | --- |
| `LP_HOLD_1H` | 52 (27) | 0.415 | 0.246 | **−0.68** |
| `NO_CRASH_1H` | 35 (20) | 0.414 | 0.261 | **−0.59** |

The full shadow record has 56 and 36 resolved calls; four `LP_HOLD_1H` and one `NO_CRASH_1H` resolved before D70 logged B1 (the running base rate), so this table scores the 52 and 35 that have it.

### Calibration

Before sealing, the agent ran in shadow mode on real pools (`ledger/shadow-spread.json`). Its raw
forecasts were overconfident: on `LP_HOLD_1H` the mean raw p was 93% while 52% of pools held. Its
Brier skill score against the running base rate (B1) was negative.

Sealed calls therefore shrink the raw p toward B1 (D70, D81, D85):

```
p = B1 + K × (raw − B1),   K = 0.1
```

B1 is the YES share of the rule's calls already resolved on chain (5000 bps before any). K is set
in `.github/workflows/tick.yml`, before the first production call. Replayed on the shadow record:

| Rule | Shadow calls with B1 | BSS, K = 1 (off) | BSS, K = 0.1 |
|---|---|---|---|
| `LP_HOLD_1H` | 52 | −0.68 | −0.01 |
| `NO_CRASH_1H` | 35 | −0.59 | −0.02 |

Calibration removes the overconfidence. It does not show an edge: on the shadow record every K
above 0 still scores below the base rate. Whether the agent beats B1 is what the sealed record
will show; `results.json` reports it either way, including a negative score. The check page uses
the same formula and the same K, with B1 from the shadow record, and prints the formula with each
answer.

## What's real vs simplified

| Part | Real | Simplified, and why |
| --- | --- | --- |
| Market data | Live CoinGecko on-chain API, Pro key, server-side only | Two rules and a one-hour horizon, so the record fills in days, not months |
| The agent | LLM analyst, deterministic verifier, skeptic veto, calibration, on every check and every sealed call | Calibration removes overconfidence; it does not add skill. The live record (or `get_record`) shows the current score, including when it is at or below the base rate |
| The record | Anchor program on Solana devnet; commit before t0, reveal checked by the program, no edit or close instruction, upgrade authority revoked | Devnet, not mainnet: the record proves timing and integrity, not money at risk |
| Outcomes | Resolved from CoinGecko liquidity events and candles by a separate resolver key | The resolver is ours; `pnpm recheck` lets anyone re-derive an outcome with their own key |
| The check page | Runs the same agent code and the same K as the sealed worker | Its answers are not sealed; only the worker's calls enter the record |
| The worker | GitHub Actions cron, every 13 minutes | Scheduled runs can be delayed by GitHub; a missed tick means fewer calls, never an edited one |

### Where it stops

- Two rules only (`LP_HOLD_1H`, `NO_CRASH_1H`), on a Solana devnet program, for PumpSwap and the venues the scout lists.
- One-hour horizon, Solana only, devnet records.
- Calls are sealed a few minutes before their hour; resolution runs at the horizon plus 10 minutes.
- A call that cannot be resolved within 6 hours is marked unresolvable on chain and stays in the record, unscored; the resolver retries for six hours before giving up.
- The shadow record does not show skill over the base rate.
- As of 2026-12-14 12:00 UTC, the record's own `ledger/results.json` on `tick-state` reads: 63 sealed, 41 resolved, 13 unresolvable (13 `API`, after CoinGecko API failures for their outcome window), 9 pending.
- `LP_HOLD_1H` BSS 0.260, 95% interval -0.082 to 0.478 (23 resolved).
- `NO_CRASH_1H` BSS 0.085, 95% interval -0.053 to 0.141 (18 resolved).
- On 14 Dec, between about 04:00 and 09:30 UTC, the GitHub tick skipped its credit reading after a devnet rate limit and refused to resolve; 10 calls waited and were resolved at 09:30 once fixed (commit c306ff3).
- The check page's answer is not sealed and not part of the record.
- Tailcall does not name a motive for any address and does not give trading advice. Use it as one input.
- Not financial advice.

## How the CoinGecko API is used

One Pro API key, read only on the server (the GitHub Actions worker and the Vercel function). The
client refuses any endpoint outside this list before sending (`packages/data/src/client.ts`):

| Endpoint | Used for |
|---|---|
| `/onchain/networks/solana/new_pools`, `/trending_pools` | the worker's scout; the page's three sample pools |
| `/onchain/networks/solana/pools/{address}` | reserve, quote-side and base-side liquidity, locked liquidity, buyers plus sellers, price, age, DEX |
| `/onchain/networks/solana/tokens/{address}/info` | mint and freeze authority, honeypot flag, holder count, top-10 holder share, token score; the authorities, the honeypot flag and the top-10 share also gate the guardrail |
| `/onchain/networks/solana/pools/{address}/ohlcv/minute` | 1-minute and 5-minute candles: lows against the last close, candle gaps, the crash outcome |
| `/onchain/simple/networks/solana/token_price/{addresses}` | CoinGecko's token price, total reserve and 24h volume: the reference for the trade price check, and the cross-check of the pool's own price on every result |
| `/onchain/networks/solana/tokens/{address}/top_holders` | top-10 and largest-holder shares |
| `/onchain/networks/solana/pools/{address}/trades` | buys and sells in the last hour, in count and USD |
| `/onchain/networks/solana/pools/{address}/liquidity_events` | liquidity adds and removes in the last hour, and the LP outcome |
| `/key` | our own credit usage; the agent stops when under 20% of the monthly credit is left |

The endpoint list, with the features taken from each, is in `packages/agent/src/endpoints.ts` and
`packages/agent/src/featurizer.ts`. A planner step picks up to four of the optional endpoints per
pool. Raw answers are kept encrypted for 24 hours at most (see Data and terms below). The check
page keeps nothing: each check runs on a temporary store that is deleted when the answer is sent.

## How Solana is used

An Anchor program on devnet (`programs/tailcall/src/lib.rs`) holds Tailcall's record.

- **Program ID:** `3E23jTQeZ413qSB6K8nnGfFYDPiii7bN2H6ekQTgcfKB`
- **Agent account (PDA):** seeds `["agent", authority]`. Holds the name, the resolver key, and the
  counts of calls committed, revealed, resolved and unresolvable, the Brier sum and the YES count.
- **Call account (PDA):** seeds `["call", agent PDA, call_id as u64 little-endian]`. Holds the
  commitment, rule, t0, horizon, commit time and slot, status, p (after reveal), outcome and
  reason code. The layout is decoded in the browser in `apps/web/public/app.js`.
- **Instructions:** `init_agent`, `commit_call` (only before t0, at most 15 minutes ahead),
  `reveal_call` (the program recomputes the hash and refuses a mismatch), `resolve_call` and
  `mark_unresolvable` (resolver key only). There is no instruction that closes or edits a call.
- **Commitment:** SHA-256 over the agent's address, the call id, the call bytes and a secret salt
  (docs/HASHING.md), so a commitment can't be copied by another agent.
- **Upgrade authority: none.** Revoked on 2026-12-12 with `solana program set-upgrade-authority
  --final`, before the first production call (D77). The program's code can no longer change, and
  the live worker refuses to start on a program that is still upgradeable. The page reads this
  status from chain on every load, and `pnpm verify --strict` fails if it ever changes.
- **Production agent:** authority `EgMTkUVsPFc8H73Hhxiu3JGBoK1xdExNv1jzKu8gMACD`. A separate
  rehearsal agent (`5wzEzpDFarqpnxT1mUGh6aapPJumzUJ2dJNQJQ4aC18w`) is labelled as such on the page.

## Repository layout

| Path | What is in it |
| --- | --- |
| `programs/tailcall/` | the Anchor program: `init_agent`, `commit_call`, `reveal_call`, `resolve_call`, `mark_unresolvable`, and its tests |
| `packages/core/` | rules, call bytes and commitments (JCS, SHA-256, Merkle), outcome resolution, Brier scoring and `results.json` |
| `packages/data/` | the CoinGecko client (endpoint allow-list, rate limiter, credit guard), the encrypted evidence store and the 24-hour purge |
| `packages/agent/` | planner, featurizer, LLM analyst, verifier, skeptic, gates and calibration |
| `packages/chain/` | the devnet program client, sealing, the upgrade-authority check, `verify` and `results` |
| `apps/worker/` | scout, shadow mode, the live sealing worker, resolver, `recheck` |
| `apps/web/` | the check page and the receipt verifier (`public/`, including `verify.html` and `verify-core.js`) and its server function (`src/`, bundled to `api/check.mjs`) |
| `ledger/` | on `main`, the key fingerprint and shadow record; the live worker commits the sealed-call ledger to `tick-state` |
| `docs/` | decisions, claim ledger, hashing spec, terms, samples |
| `.github/workflows/` | CI, and `tick.yml`, the sealing worker |

## Run it locally

| Tool | Version |
| --- | --- |
| Node | 22 or later |
| pnpm | 10 (`corepack enable`) |
| Rust + Anchor | only to rebuild the program (`rust-toolchain.toml`, `Anchor.toml`) |

```sh
git clone https://github.com/unifyWeb3/tailcall && cd tailcall
pnpm install
cp .env.example .env          # placeholders only; .env is git-ignored
SECRET_SCAN_ALLOW_NO_VALUES=1 pnpm run ci   # secret scan, no-any check, typecheck, tests; no network
git fetch origin tick-state && git worktree add ../tailcall-state origin/tick-state
pnpm verify --ledger ../tailcall-state/ledger --strict   # every sealed call against devnet; no key, no funds
```

`.env.example` has empty values for both API keys and a safe default for `CALIBRATION_K`, so the
test suite and `pnpm verify` run with the copied file as it is. The sealed call records live on the
`tick-state` branch (the worker commits them there, never to `main`), which is why `verify` takes
`--ledger` for the worktree above. The secret scan checks your real
keys when `.env` holds them and refuses to run with none, so a fresh clone sets
`SECRET_SCAN_ALLOW_NO_VALUES=1` (pattern checks still run).

### Run the check page

```sh
pnpm web:build                # bundles apps/web/src into apps/web/api/check.mjs
pnpm web:dev                  # http://localhost:3000, reads .env; no Vercel account needed
```

The live check needs `COINGECKO_API_KEY`; with `LLM_BASE_URL`, `LLM_API_KEY` and `LLM_MODELS` it
also writes a forecast, and without them it returns the evidence only. If port 3000 is busy, run
`PORT=4173 pnpm web:dev`.

### Deploy the page

Vercel, project root `apps/web` (Framework Preset: Other). `apps/web/vercel.json` turns off install
and build, serves `public/` and runs the committed bundle `api/check.mjs` (up to 180 s). Set these
as server-side environment variables:

| Variable | Needed for | Value |
| --- | --- | --- |
| `COINGECKO_API_KEY` | every check | your CoinGecko Pro key (secret) |
| `LLM_BASE_URL` | a forecast | an OpenAI-compatible base URL |
| `LLM_API_KEY` | a forecast | that provider's key (secret) |
| `LLM_MODELS` | a forecast | comma-separated fallback chain |
| `CALIBRATION_K` | explicit calibration | `0.1` (the check route defaults to it) |

They are never sent to the browser. Run `pnpm web:build` and commit the bundle after changing
anything under `packages/` or `apps/web/src/`.

### Run the sealing worker

The `tick` environment in GitHub holds the secrets `COINGECKO_API_KEY`, `LLM_API_KEY`,
`LEDGER_KEY`, `AGENT_SECRET_KEY` and `RESOLVER_SECRET_KEY`, and the variables `LLM_BASE_URL` and
`LLM_MODELS`. The workflow runs `worker --once` every 13 minutes on `main` and commits ledger state
to the `tick-state` branch when it changes. Locally: `pnpm worker --once`.

## Data and terms

This section states what Tailcall stores, shows and publishes, so the Coingecko team can judge
the grey areas quickly. Terms basis: docs/TERMS.md (API Terms of 5 Sept 2025 and the team's input
of 2026-12-05). One Coingecko key, used only for this project and read only on the server (the
GitHub Actions worker and the Vercel function).

### What we fetch

Only Solana on-chain endpoints under `/onchain/networks/solana/` (pool lists, pool detail,
token info, top holders, trades, OHLCV, liquidity events), the simple token-price endpoint
(`/onchain/simple/networks/solana/token_price/{addresses}`), and `/key` for our own credit usage.
The client refuses any other endpoint before sending.

### What we store, where, and for how long

| Item | Contains Coingecko data | Where | Kept |
|---|---|---|---|
| Raw API responses | yes | `data/evidence/`, gzip + AES-256-GCM, file names are HMACs | purged after 24 h (`pnpm purge`; every worker tick also purges) |
| Cards (features, claims, token name and symbol) | yes, derived | local SQLite `data/tailcall.db`, table `cards` | content nulled after 24 h; status row kept |
| LLM prompts and answers | yes, derived (feature values) | SQLite `llm_log` | content nulled after 24 h; latency and error kept |
| Watchlist (scouted pool addresses, creation times) | yes | SQLite `watchlist` | deleted after 24 h |
| LP event keys (for de-duplication) | yes | SQLite `lp_events_seen` | deleted after 24 h |
| Shadow calls: pool address, rule, times, our p, outcome | our output, plus an outcome resolved from Coingecko data | SQLite `shadow_calls` | kept |
| Aggregates: base rates, void codes, per-DEX add/remove counts, scout funnel counts (pools checked and why they did not qualify; no pool id), credits used | counts derived from Coingecko data | SQLite | kept |

The check page (`apps/web`) keeps the same items for one request only, in a temporary directory
under a random key that is deleted when the answer is sent.

The probe shadow (constant forecaster, D67) keeps the same items in `data/probe/`, and the live
worker in `data/live/` (`data/rehearsal/` for the devnet rehearsal), all under the same purge. Data reports (`pnpm data:report`, aggregates only) go to `data/reports/`. Nothing in `data/`
is committed to git.

### What we show

- Cards and the check page show Coingecko values only as displayed values next to
  "Data provided by CoinGecko". The check page fetches them fresh for each request, caches nothing,
  and its evidence cards name the endpoint and fetch time behind each value. Stored evidence is
  kept for 24 h at most; after that the value is no longer available to show.
- Token names and symbols are shown as plain text after stripping control characters, and are
  never sent to a model.

### What we publish

| Where | What | Coingecko data |
|---|---|---|
| git (this repository) | code, docs, synthetic sample cards (`docs/samples/`, made-up numbers) | none |
| `ledger/` (git; `main` and `tick-state`) | on `main`: our key fingerprint and shadow analyst outputs (`shadow-spread.json`: rule, times, the model, the raw p, the base rate B1 and the p after calibration, the runs' p, spread, outcome; no pool or token); on `tick-state`: the live sealed calls, resolution parameters (endpoint template, pool address, window) and outcomes | no payloads, no values, no hashes of them; outcomes are resolved from Coingecko data |
| Solana devnet | a commitment over our own call bytes; evidence-hash fields written as zeros (`PUBLISH_EVIDENCE_HASHES=false`) | none |
| Paid API (M6, planned, not deployed) | our own call and outcome only: ids, rule, pool address, times, our p and gate bits after payment, commitment, status, outcome, attribution field and header | never a Coingecko field; never proxies a request to Coingecko (`packages/core/src/paidApi.ts`, tested) |

The paid API is not built; only its response contract exists.

### Grey areas for the team to rule on

1. **Hashes of responses.** May we publish SHA-256 hashes or a Merkle root of API responses
   (not the responses) to prove what the agent saw? Asked; not answered. Default: off.
2. **Sending derived values to an LLM provider.** Feature values computed from Coingecko data
   (for example reserve in USD, candle ratios) are sent to a third-party LLM endpoint to write the
   forecast. Raw payloads are not sent. Token names are not sent.
3. **Outcomes and pool addresses in public.** Our published outcomes (YES/NO per call) are
   resolved from Coingecko candle and liquidity-event data, and the pool address of each call is
   public. No Coingecko value is published with them.
4. **Aggregates.** Outcome base rates and per-DEX add/remove event counts are published in the
   docs as counts.

Until the team rules, the stricter reading applies.

## Licence

Our code is under the MIT licence (LICENSE). The licence does not cover CoinGecko data or the
CoinGecko and GeckoTerminal names and logos, which belong to their owners and are used under the
CoinGecko API terms (docs/TERMS.md).
