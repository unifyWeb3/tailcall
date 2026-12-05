# Coingecko API Terms: what Tailcall may do

This is a build constraint, not legal advice. Source: Coingecko API Terms of Service, "Latest
Version: 5 Sept 2025" (https://www.coingecko.com/en/api_terms), read on 2026-12-04. The page
we saved has no clause numbers, so the numbers below are the ones the build prompt cites; the
quotes are verbatim from the page.

## The clauses

| Clause | Quote | What it means for us |
|---|---|---|
| 3.1 Grant of licence | "a limited, non-exclusive, non-assignable, non-transferable and irrevocable license to use the Coingecko API to develop, test, and support any software application, mobile application, website, platform, service or product, as well as to integrate or incorporate the Coingecko API with your Application." | Building Tailcall on the API is the licensed use |
| 4.1.6 Charging and resale | "You are entitled to charge for your services and products that incorporate or integrates our Coingecko API. However, you are not permitted to sell, rent, lease, sub-license, re-distribute or syndicate access to the Coingecko API or part thereof" | The paid endpoint sells our own sealed calls. It never returns raw Coingecko values, payloads or hashes of them |
| 4.3 Attribution | "displaying prominently the message "Powered by Coingecko" in a legible font (an example of a legible font type being "Arial") no smaller than font size 10." It also forbids using the brand "in a manner that may mislead or suggest that your Products ... is endorsed, sponsored" | `packages/core/src/attribution.ts` holds the strings. Every page and every API response that carries Coingecko-derived values shows them. No implied partnership |
| 6.1 Caching and storage | "We do not encourage caching or storage of Data. However, if you must cache or store Data:- You should refresh the cache at least every 24 hours; Strong encryption and other security measures should be applied to stored Data;" and data must be deleted on a user's request or on termination | Raw payloads are cached gzip + AES-256-GCM encrypted for at most 24 hours, then purged. `pnpm purge --all` deletes everything on request |
| 6.2 No derived copies | "Except as expressly permitted hereunder this API Terms, you are not allowed to duplicate, reproduce, copy, store, derive from or translate any Data, API Documentation, or any information expressed by the Data (including but not limited to hashed or transferred data)." | No raw payload, hash or Merkle root of Coingecko data is published anywhere until Coingecko says yes in writing |

## Input from the Coingecko team

Date: 2026-12-05. Source: forwarded by the human (the Coingecko team's wording as relayed; no
written original is held in this repository).

| # | Input | What it means for us |
|---|---|---|
| a | We may charge for products built on the API, but may not sell, sublicense or redistribute access to the API itself | Matches 4.1.6. The paid endpoint sells our own call and outcome only; it never passes a Coingecko field through and never proxies a request to Coingecko (`packages/core/src/paidApi.ts`, tested) |
| b | The hackathon key is for this project only | One key, used only by this repository's worker; never shared, never in a client, never in git (secret scan) |
| c | Show "Powered by CoinGecko" wherever the data appears | Every page, card and API response that carries a Coingecko-sourced value shows the attribution (`docs/ATTRIBUTION_AUDIT.md`; page check in `packages/core/src/attributionCheck.ts`, tested). The team writes "CoinGecko"; our string reads "Powered by Coingecko API" (the API Terms' spelling). The check matches either casing; which spelling to show is the team's call under (d) |
| d | Anything grey is the team's call | Grey areas are listed in the README section "Data and terms" for the team to rule on. Until they rule, the stricter reading applies |

This input does not answer the hash question below, so terms-safe mode stays as it is:
`PUBLISH_EVIDENCE_HASHES=false` and the 24 h purge are unchanged.

## Terms-safe mode (in force)

Until this file records a written yes from Coingecko:

1. Raw payloads live only in the private evidence cache, gzip-compressed and AES-256-GCM encrypted
   with a sub-key of `LEDGER_KEY`, named by HMAC (never a plain hash), and purged after 24 hours.
   On GitHub Actions the cache lives only in the Actions cache, never in git.
2. No raw payload, no hash of one and no Merkle root over Coingecko data is published in git,
   in `ledger/`, on chain or through any API. `PUBLISH_EVIDENCE_HASHES` defaults to false; the
   on-chain evidence fields are written as zeros.
3. The on-chain commitment covers our own call bytes only (docs/HASHING.md section 4).
4. Coingecko values appear in the UI only as displayed values next to the attribution.
5. The public ledger records resolution parameters (endpoint template, pool, window), so anyone
   with their own Coingecko key can re-derive an outcome with `pnpm recheck`.
6. The paid API returns our own calls only: probabilities, gate results, claims in qualitative or
   bucketed form, and the attribution field.
7. One key only. No sharing or resale of it. No webhooks.

The product must work fully in this mode.

## Questions sent to Coingecko

| Date | Question | Answer |
|---|---|---|
| awaiting a written answer | May we publish SHA-256 hashes or a Merkle root of API responses, without the responses themselves, to prove what our agent saw? | none yet |

When an answer arrives in writing, add it here with the date and a link or the quoted text,
and only then consider `PUBLISH_EVIDENCE_HASHES=true`.
