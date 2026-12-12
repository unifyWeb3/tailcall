// Tailcall web page. No dependencies. Two data paths:
// - The track record: Call and Agent accounts read straight from a Solana devnet RPC and decoded
//   here with the layout of programs/tailcall/src/lib.rs (same as packages/chain/src/program.ts).
// - The check: GET /api/check on this deployment, which calls CoinGecko with a server-only key
//   (apps/web/src/check.ts). The browser never sees the key and never calls CoinGecko itself.
"use strict";

const PROGRAM_ID = "3E23jTQeZ413qSB6K8nnGfFYDPiii7bN2H6ekQTgcfKB";
const DEFAULT_RPC = "https://api.devnet.solana.com";
const REPO_RAW = "https://raw.githubusercontent.com/unifyWeb3/tailcall";
const KNOWN_AGENTS = {
  EgMTkUVsPFc8H73Hhxiu3JGBoK1xdExNv1jzKu8gMACD: "Production agent",
  "5wzEzpDFarqpnxT1mUGh6aapPJumzUJ2dJNQJQ4aC18w": "Rehearsal agent (demo key)",
};
// sha256("account:<Name>")[0..8], Anchor's account discriminators.
const DISC = { Call: [62, 231, 169, 58, 154, 150, 83, 196], Agent: [47, 166, 112, 147, 155, 197, 86, 7] };
const RULES = { 1: { name: "LP_HOLD_1H", yes: "LPs held", no: "LPs pulled" }, 2: { name: "NO_CRASH_1H", yes: "no crash", no: "crashed" } };
const STATUS = ["Committed", "Revealed", "Resolved", "Unresolvable"];
const REASON = { 1: "GONE", 2: "API", 3: "INVALID", 4: "NO_DATA" };

// ---------- encoding helpers ----------
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58(bytes) {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) + BigInt(b);
  let out = "";
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; out = "1" + out; }
  return out;
}
function hex(bytes) { return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(""); }
function fromBase64(s) {
  const bin = atob(s);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}

class Reader {
  constructor(bytes) { this.b = bytes; this.v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength); this.o = 0; }
  take(n) { if (this.o + n > this.b.length) throw new Error("account data too short"); const s = this.b.subarray(this.o, this.o + n); this.o += n; return s; }
  u8() { return this.take(1)[0]; }
  u16() { const x = this.v.getUint16(this.o, true); this.take(2); return x; }
  u32() { const x = this.v.getUint32(this.o, true); this.take(4); return x; }
  u64() { const x = this.v.getBigUint64(this.o, true); this.take(8); return x; }
  i64() { const x = this.v.getBigInt64(this.o, true); this.take(8); return Number(x); }
  u128() { const lo = this.u64(); const hi = this.u64(); return (hi << 64n) + lo; }
  addr() { return base58(this.take(32)); }
  str() { return new TextDecoder().decode(this.take(this.u32())); }
}
function checkDisc(bytes, name) {
  const d = DISC[name];
  for (let i = 0; i < 8; i++) if (bytes[i] !== d[i]) throw new Error(`not a ${name} account`);
  const r = new Reader(bytes); r.take(8); return r;
}
function decodeAgent(bytes) {
  const r = checkDisc(bytes, "Agent");
  return { authority: r.addr(), resolver: r.addr(), name: r.str(), callsCommitted: r.u64(), callsRevealed: r.u64(), callsResolved: r.u64(), callsUnresolvable: r.u64(), brierSumE8: r.u128(), wins: r.u64(), lastCommitSlot: r.u64() };
}
function decodeCall(bytes) {
  const r = checkDisc(bytes, "Call");
  const c = { agent: r.addr(), callId: r.u64() };
  c.commitment = hex(r.take(32)); c.evidenceRoot = hex(r.take(32)); // evidence root: zeros (D5)
  c.evidenceCount = r.u16(); c.ruleId = r.u8(); c.t0 = r.i64(); c.horizonTs = r.i64();
  c.committedTs = r.i64(); c.committedSlot = r.u64();
  c.status = STATUS[r.u8()];
  if (c.status === undefined) throw new Error("unknown call status");
  c.pBps = r.u16();
  c.outcome = r.u8() === 1 ? r.u8() === 1 : null; // Option<bool>: 1 byte if None, 2 if Some
  c.resolutionHash = hex(r.take(32)); // zeros (D5)
  c.reasonCode = r.u8(); c.revealedTs = r.i64(); c.finalTs = r.i64(); c.bump = r.u8();
  return c;
}

// ---------- RPC ----------
function rpcUrl() {
  const q = new URLSearchParams(location.search).get("rpc");
  if (q && /^https:\/\/[^\s/]+/.test(q)) return q;
  return DEFAULT_RPC;
}
async function rpc(method, params) {
  const res = await fetch(rpcUrl(), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  if (!res.ok) throw new Error(`RPC ${res.status}`);
  const j = await res.json();
  if (j.error) throw new Error(j.error.message || "RPC error");
  return j.result;
}
async function programAccounts(name) {
  const res = await rpc("getProgramAccounts", [PROGRAM_ID, { encoding: "base64", commitment: "confirmed", filters: [{ memcmp: { offset: 0, bytes: base58(DISC[name]) } }] }]);
  return res.map((a) => ({ pubkey: a.pubkey, data: fromBase64(a.account.data[0]) }));
}

// ---------- view helpers ----------
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const short = (a) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const explorer = (a) => `https://explorer.solana.com/address/${a}?cluster=devnet`;
const link = (a) => `<a href="${explorer(a)}" target="_blank" rel="noopener"><code>${short(a)}</code></a>`;
const utc = (ts) => new Date(ts * 1000).toISOString().slice(0, 16).replace("T", " ");
const pct = (bps) => `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 1)}%`;
const card = (k, v, sub = "") => `<div class="card"><div class="k">${esc(k)}</div><div class="v">${v}</div>${sub ? `<div class="sub">${sub}</div>` : ""}</div>`;
const fx = (x, d = 3) => (x === null || x === undefined || Number.isNaN(x) ? "–" : Number(x).toFixed(d));

// ---------- sealed calls ----------
async function loadUpgradeAuthority() {
  try {
    const prog = await rpc("getAccountInfo", [PROGRAM_ID, { encoding: "jsonParsed" }]);
    const pd = prog?.value?.data?.parsed?.info?.programData;
    if (!pd) return;
    const info = await rpc("getAccountInfo", [pd, { encoding: "jsonParsed" }]);
    const auth = info?.value?.data?.parsed?.info?.authority;
    $("authority").innerHTML = auth
      ? `The program is still upgradeable (authority ${link(auth)}). Production calls are sealed only after the authority is revoked, so nobody, including us, can change the rules under a sealed call.`
      : `The program's upgrade authority is revoked: its code can no longer change.`;
  } catch { /* optional */ }
}

const PRODUCTION = "EgMTkUVsPFc8H73Hhxiu3JGBoK1xdExNv1jzKu8gMACD";
let CALLS = new Map();
let AGENTS = new Map();

/**
 * Skill against the running base rate, the way results.json defines it: B1 for a call = YES share
 * of the same rule's calls resolved (final_ts) before its t0, half up, clamped [100, 9900], 5000
 * when none. Only resolved calls are scored here; results.json also scores never-revealed calls.
 */
function liveSkill(calls) {
  const resolved = calls.filter((c) => c.status === "Resolved" && c.outcome !== null).sort((a, b) => a.t0 - b.t0);
  let model = 0, base = 0, n = 0;
  for (const c of resolved) {
    const prior = resolved.filter((x) => x.ruleId === c.ruleId && x.finalTs < c.t0);
    const yes = prior.filter((x) => x.outcome).length;
    const b1 = prior.length ? Math.min(9900, Math.max(100, Math.floor((yes * 10000) / prior.length + 0.5))) : 5000;
    const o = c.outcome ? 1 : 0;
    model += (c.pBps / 10000 - o) ** 2; base += (b1 / 10000 - o) ** 2; n++;
  }
  return { n, brier: n ? model / n : null, bss: n && base > 0 ? 1 - model / base : null };
}

function renderBadge(prodCalls, err) {
  if (err) { $("badge-v").textContent = "devnet unreachable"; $("badge-sub").textContent = "The record loads straight from Solana; try again or add ?rpc= to the address."; return; }
  const s = liveSkill(prodCalls);
  const pending = prodCalls.filter((c) => c.status === "Committed" || c.status === "Revealed").length;
  if (!s.n) {
    $("badge-v").textContent = prodCalls.length ? `${prodCalls.length} sealed, none scored yet` : "no sealed calls yet";
    $("badge-sub").innerHTML = `Skill score appears after the first hour resolves. ${pending} pending. <a href="#record">See the record</a>.`;
    return;
  }
  $("badge-v").innerHTML = `<span class="${s.bss > 0 ? "good" : "bad"}">BSS ${s.bss >= 0 ? "+" : ""}${fx(s.bss, 2)}</span>`;
  $("badge-sub").innerHTML = `Brier skill vs the base rate on ${s.n} resolved sealed call${s.n === 1 ? "" : "s"} (above 0 beats it). Mean Brier ${fx(s.brier)}. ${pending} pending. Computed in your browser from chain.`;
}

function renderCounters(prodCalls) {
  let right = 0, wrong = 0, pending = 0, unres = 0;
  for (const c of prodCalls) {
    if (c.status === "Unresolvable") unres++;
    else if (c.status !== "Resolved" || c.outcome === null) pending++;
    else if (c.pBps === 5000) continue;
    else if ((c.pBps > 5000) === c.outcome) right++; else wrong++;
  }
  $("counters").innerHTML = card("Right side of 50%", `<span class="good">${right}</span>`) + card("Wrong side", `<span class="bad">${wrong}</span>`) +
    card("Pending", String(pending)) + card("Unresolvable", String(unres), "kept in the record");
}

function openInspector(pda) {
  const c = CALLS.get(pda); if (!c) return;
  const rule = RULES[c.ruleId]?.name || `rule ${c.ruleId}`;
  const agent = AGENTS.get(c.agent);
  const rows = [
    ["Account (PDA)", `<a href="${explorer(pda)}" target="_blank" rel="noopener">${esc(pda)}</a>`],
    ["Seeds", `"call", agent PDA, call_id (u64 LE)`],
    ["Agent PDA", `<a href="${explorer(c.agent)}" target="_blank" rel="noopener">${esc(c.agent)}</a>`],
    ["Agent authority", agent ? esc(agent.authority) : "–"],
    ["call_id", String(c.callId)],
    ["rule", `${c.ruleId} (${rule})`],
    ["t0", `${c.t0} (${utc(c.t0)} UTC)`],
    ["horizon_ts", `${c.horizonTs} (${utc(c.horizonTs)} UTC)`],
    ["committed_ts / slot", `${c.committedTs} (${utc(c.committedTs)} UTC) / ${c.committedSlot}`],
    ["sealed ahead of t0", `${c.t0 - c.committedTs} s`],
    ["commitment", esc(c.commitment)],
    ["evidence_root / count", `${esc(c.evidenceRoot)} / ${c.evidenceCount}`],
    ["status", c.status],
    ["p_bps", c.status === "Committed" ? "hidden until reveal" : String(c.pBps)],
    ["outcome", c.outcome === null ? "none" : String(c.outcome)],
    ["reason_code", c.reasonCode ? `${c.reasonCode} (${REASON[c.reasonCode] || "?"})` : "0"],
    ["revealed_ts", c.revealedTs ? `${c.revealedTs} (${utc(c.revealedTs)} UTC)` : "0"],
    ["final_ts", c.finalTs ? `${c.finalTs} (${utc(c.finalTs)} UTC)` : "0"],
    ["resolution_evidence_hash", esc(c.resolutionHash)],
  ];
  $("inspector-title").textContent = `Call #${c.callId} · ${rule}`;
  $("inspector-body").innerHTML = `<dl class="kv">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join("")}</dl>
    <p class="muted small">Decoded in your browser from the raw account bytes. Check it on the
    <a href="${explorer(pda)}" target="_blank" rel="noopener">Solana Explorer (devnet)</a>.</p>`;
  $("inspector").showModal();
}

async function loadLive() {
  $("program-link").href = explorer(PROGRAM_ID);
  if (rpcUrl() !== DEFAULT_RPC) $("rpc-name").textContent = new URL(rpcUrl()).host;
  loadUpgradeAuthority();
  let agents, calls;
  try {
    [agents, calls] = await Promise.all([programAccounts("Agent"), programAccounts("Call")]);
  } catch (e) {
    $("agents").innerHTML = `<p class="bad">Could not read devnet (${esc(e.message)}). The public RPC limits some requests; add <code>?rpc=&lt;your devnet RPC&gt;</code> to the address to use another.</p>`;
    $("calls").querySelector("tbody").innerHTML = "";
    renderBadge([], true);
    return;
  }
  for (const a of agents) { try { AGENTS.set(a.pubkey, decodeAgent(a.data)); } catch { /* skip */ } }
  const decoded = [];
  for (const c of calls) { try { const d = { pda: c.pubkey, ...decodeCall(c.data) }; decoded.push(d); CALLS.set(c.pubkey, d); } catch { /* skip */ } }
  decoded.sort((x, y) => y.committedTs - x.committedTs);
  const prodPda = [...AGENTS.entries()].find(([, a]) => a.authority === PRODUCTION)?.[0];
  const prodCalls = decoded.filter((c) => c.agent === prodPda);
  renderBadge(prodCalls, false);
  renderCounters(prodCalls);

  const agentCards = [...AGENTS.entries()]
    .sort(([, a], [, b]) => (b.authority === PRODUCTION) - (a.authority === PRODUCTION))
    .map(([pda, a]) => {
      const resolved = Number(a.callsResolved);
      const meanBrier = resolved > 0 ? Number(a.brierSumE8) / 1e8 / resolved : null;
      const label = KNOWN_AGENTS[a.authority] || "Other agent";
      return card(label, `${a.callsCommitted} sealed`,
        `${a.callsRevealed} revealed · ${a.callsResolved} resolved · ${a.callsUnresolvable} unresolvable<br>` +
        `mean Brier ${meanBrier === null ? "– (none resolved yet)" : fx(meanBrier)} · account ${link(pda)}`);
    });
  $("agents").innerHTML = agentCards.length ? agentCards.join("") : `<p class="muted">No agent account on chain yet.</p>`;

  const rows = decoded.map((c) => {
    const rule = RULES[c.ruleId] || { name: `rule ${c.ruleId}`, yes: "YES", no: "NO" };
    const agent = AGENTS.get(c.agent);
    const who = agent ? (KNOWN_AGENTS[agent.authority] || short(agent.authority)) : short(c.agent);
    const hidden = c.status === "Committed";
    const p = hidden ? `<span class="muted">sealed</span>` : pct(c.pBps);
    let outcome = `<span class="muted">pending</span>`;
    if (c.outcome !== null) outcome = `<span class="pill ${c.outcome ? "yes" : "no"}">${c.outcome ? rule.yes : rule.no}</span>`;
    else if (c.status === "Unresolvable") outcome = `<span class="pill warn">${REASON[c.reasonCode] || "unresolvable"}</span>`;
    const brier = c.outcome !== null && !hidden ? fx((c.pBps / 10000 - (c.outcome ? 1 : 0)) ** 2) : "–";
    return `<tr data-pda="${esc(c.pda)}" tabindex="0"><td>#${c.callId}</td><td>${esc(who)}</td><td><code>${rule.name}</code></td>` +
      `<td>${utc(c.t0)} → ${utc(c.horizonTs).slice(11)}</td><td>${utc(c.committedTs)}</td><td>${c.status}</td><td class="num">${p}</td><td>${outcome}</td><td class="num">${brier}</td></tr>`;
  });
  const tbody = $("calls").querySelector("tbody");
  tbody.innerHTML = rows.length ? rows.join("") : `<tr><td colspan="9" class="muted">No sealed calls on chain yet.</td></tr>`;
  tbody.onclick = (e) => { const tr = e.target.closest("tr[data-pda]"); if (tr) openInspector(tr.dataset.pda); };
  tbody.onkeydown = (e) => { if (e.key === "Enter") { const tr = e.target.closest("tr[data-pda]"); if (tr) openInspector(tr.dataset.pda); } };
}

// ---------- check a pool ----------
const POOL_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const RULE_TEXT = {
  LP_HOLD_1H: { title: "Liquidity stays", yes: "LPs remove less than USD 5,000 in the next hour" },
  NO_CRASH_1H: { title: "No crash", yes: "price stays above half of its current level for the next hour" },
};

function renderCheck(r) {
  const sec = $("result"); sec.hidden = false;
  const tok = r.token && (r.token.symbol || r.token.name) ? ` · ${esc(r.token.symbol || "")} ${r.token.name ? `(${esc(r.token.name)})` : ""}` : "";
  $("result-title").innerHTML = `<code>${short(r.pool)}</code>${tok}`;
  const statusText = { call: "The agent would make this call.", no_call: "The agent formed a view but its own gates would not seal it.", evidence_only: "Evidence only: no grounded forecast.", abstain: "The agent abstained." }[r.status] || r.status;
  $("result-status").innerHTML = `${esc(statusText)}${r.abstain_reason ? ` <span class="muted">(${esc(r.abstain_reason)})</span>` : ""} · ${esc(r.dex || "")} · ${esc(r.generated_at.slice(11, 19))} UTC${r.model ? ` · model ${esc(r.model)}` : ""}`;
  $("result-rules").innerHTML = r.rules.map((x) => {
    const t = RULE_TEXT[x.rule] || { title: x.rule, yes: "YES" };
    if (x.p_bps === null) {
      return `<div class="card"><div class="k">${esc(t.title)} · ${esc(x.rule)}</div><div class="v big muted">–</div>
        <div class="sub">No forecast for this rule.</div>${x.failures.length ? `<ul class="fails">${x.failures.map((f) => `<li>${esc(f)}</li>`).join("")}</ul>` : ""}</div>`;
    }
    return `<div class="card"><div class="k">${esc(t.title)} · ${esc(x.rule)}</div>
      <div class="v big">${pct(x.p_bps)}</div>
      <div class="sub">chance that ${esc(t.yes)}</div>
      <div class="meter"><span style="width:${x.p_bps / 100}%"></span></div>
      <div class="formula">model said ${pct(x.raw_p_bps)}; shrunk toward ${pct(x.b1_bps)}: ${pct(x.b1_bps)} + ${esc(r.calibration_k)} × (${pct(x.raw_p_bps)} − ${pct(x.b1_bps)}) = ${pct(x.p_bps)}</div>
      <div class="sub">B1 ${pct(x.b1_bps)} is how often this rule came out YES before. ${x.decision === "call" ? "Passes every gate." : x.decision === "no_call" ? "Would not be sealed:" : ""}</div>
      ${x.failures.length ? `<ul class="fails">${x.failures.map((f) => `<li>${esc(f)}</li>`).join("")}</ul>` : ""}</div>`;
  }).join("");
  const n = r.narrative;
  $("result-narrative").innerHTML = n ? `<h3>Why</h3><p>${esc(n.summary)}</p><ul class="claims">${n.claims.map((c) => `<li>${esc(c.text)} <span class="muted small">checked: <code>${esc(c.feature)}</code> = ${esc(c.value)}</span></li>`).join("")}</ul>` : "";
  $("result-features").querySelector("tbody").innerHTML = r.features.map((f) => {
    const src = f.evidence.map((e) => `<code>${esc(e.endpoint)}</code>`).join("<br>") + (f.formula ? `<br><span class="muted small">derived: ${esc(f.formula)}</span>` : "");
    const at = f.evidence.map((e) => esc(e.fetched_at.slice(11, 19))).join("<br>");
    return `<tr><td><code>${esc(f.name)}</code></td><td class="num">${f.value === null ? "–" : esc(f.value)}${f.unit && !["none", "id", "category", "yes/no", "ISO time"].includes(f.unit) ? ` <span class="muted">${esc(f.unit)}</span>` : ""}</td><td>${src}</td><td>${at}</td></tr>`;
  }).join("");
  sec.scrollIntoView({ behavior: "smooth", block: "start" });
}

async function runCheck(pool) {
  const btn = $("check-btn");
  if (!POOL_RE.test(pool)) { showCheckError("That is not a Solana pool address."); return; }
  btn.disabled = true; btn.innerHTML = `<span class="spinner"></span>Checking`;
  $("result").hidden = true;
  const started = Date.now();
  const tick = setInterval(() => { btn.innerHTML = `<span class="spinner"></span>${Math.round((Date.now() - started) / 1000)} s`; }, 1000);
  try {
    const res = await fetch(`api/check?pool=${encodeURIComponent(pool)}`, { cache: "no-store" });
    const body = await res.json().catch(() => ({ ok: false, error: `The server answered ${res.status}.` }));
    if (!body.ok) showCheckError(body.error || `The server answered ${res.status}.`);
    else renderCheck(body);
  } catch {
    showCheckError("The check could not reach the server.");
  } finally {
    clearInterval(tick); btn.disabled = false; btn.textContent = "Check";
  }
}

function showCheckError(msg) {
  const sec = $("result"); sec.hidden = false;
  $("result-title").textContent = "Check failed";
  $("result-status").textContent = msg;
  $("result-rules").innerHTML = ""; $("result-narrative").innerHTML = "";
  $("result-features").querySelector("tbody").innerHTML = "";
}

async function loadSamples() {
  const box = $("samples");
  try {
    const res = await fetch("api/check?samples=1", { cache: "no-store" });
    const body = await res.json();
    if (!body.ok || !body.pools.length) throw new Error("none");
    box.innerHTML = `<span class="muted small">Try a trending pool:</span>` + body.pools.map((p) =>
      `<button type="button" class="chip" data-pool="${esc(p.pool)}">${esc(short(p.pool))} · ${esc(p.dex)} · ${Math.floor(p.age_minutes / 60)}h${String(p.age_minutes % 60).padStart(2, "0")}</button>`).join("");
    box.onclick = (e) => { const b = e.target.closest("button[data-pool]"); if (b) { $("pool").value = b.dataset.pool; runCheck(b.dataset.pool); } };
  } catch { box.innerHTML = `<span class="muted small">Sample pools are unavailable right now; paste any Solana pool address.</span>`; }
}

function initCheck() {
  $("check-form").addEventListener("submit", (e) => { e.preventDefault(); runCheck($("pool").value.trim()); });
  const q = new URLSearchParams(location.search).get("pool");
  if (q && POOL_RE.test(q)) { $("pool").value = q; runCheck(q); }
  loadSamples();
}

// ---------- published results (tick-state branch) ----------
async function loadResults() {
  try {
    const res = await fetch(`${REPO_RAW}/tick-state/ledger/results.json`, { cache: "no-store" });
    if (!res.ok) return;
    const r = await res.json();
    const per = Array.isArray(r.rules) ? r.rules : Object.values(r.rules || r.per_rule || {});
    if (!per.length) return;
    $("results-body").innerHTML = per.map((x) => card(RULES[x.rule_id]?.name || `rule ${x.rule_id}`,
      x.bss === null || x.bss === undefined ? "not evaluable yet" : `BSS ${fx(x.bss)}`,
      `${x.sealed} sealed · ${x.resolved} resolved · ${x.unresolvable} unresolvable<br>shrunk BSS ${fx(x.bss_shrunk)} (w = ${fx(x.w, 2)})`)).join("") +
      (r.as_of ? card("As of", `<span style="font-size:1rem">${esc(String(r.as_of))}</span>`) : "");
    $("results").hidden = false;
  } catch { /* the section stays hidden until results exist */ }
}

// ---------- shadow record ----------
async function fetchFirst(urls) {
  for (const u of urls) {
    try { const r = await fetch(u, { cache: "no-store" }); if (r.ok) return await r.json(); } catch { /* next */ }
  }
  throw new Error("not found");
}
function brier(rows, key) { return rows.reduce((s, x) => s + (x[key] / 10000 - x.outcome) ** 2, 0) / rows.length; }

async function loadShadow() {
  let data;
  try { data = await fetchFirst(["data/shadow-spread.json", `${REPO_RAW}/main/ledger/shadow-spread.json`]); }
  catch { $("shadow-summary").innerHTML = `<p class="muted">Shadow ledger not available.</p>`; return; }
  const calls = data.calls || [];
  const out = [];
  for (const [id, rule] of Object.entries(RULES)) {
    const all = calls.filter((c) => c.rule === rule.name);
    const res = all.filter((c) => c.status === "RESOLVED" && (c.outcome === 0 || c.outcome === 1));
    const unres = all.filter((c) => c.status === "UNRESOLVABLE").length;
    const withB1 = res.filter((c) => typeof c.b1_bps === "number");
    const bsModel = withB1.length ? brier(withB1, "p_bps") : null;
    const bsB1 = withB1.length ? brier(withB1, "b1_bps") : null;
    const bss = bsModel !== null && bsB1 > 0 ? 1 - bsModel / bsB1 : null;
    const yes = res.filter((c) => c.outcome === 1).length;
    out.push(card(rule.name, bss === null ? "–" : `<span class="${bss > 0 ? "good" : "bad"}">BSS ${fx(bss, 2)}</span>`,
      `${res.length} resolved (${yes} YES) · ${unres} unresolvable<br>Brier ${fx(bsModel)} vs base rate ${fx(bsB1)} on ${withB1.length} calls with B1`));
    void id;
  }
  const first = Math.min(...calls.map((c) => c.decided_at)), last = Math.max(...calls.map((c) => c.decided_at));
  out.push(card("Window", `${calls.length} calls`, `${utc(first).slice(0, 10)} to ${utc(last).slice(0, 10)}, shadow mode`));
  $("shadow-summary").innerHTML = out.join("");
  drawShadow(calls.filter((c) => c.status === "RESOLVED"));
}

function drawShadow(rows) {
  const cv = $("shadow-chart"); const g = cv.getContext("2d");
  const css = getComputedStyle(document.documentElement);
  const col = (n) => css.getPropertyValue(n).trim();
  const W = cv.width, H = cv.height, L = 60, R = 20, T = 20, B = 40;
  g.clearRect(0, 0, W, H);
  g.strokeStyle = col("--line"); g.fillStyle = col("--muted"); g.font = "12px system-ui";
  for (let i = 0; i <= 10; i += 2) {
    const x = L + (W - L - R) * i / 10;
    g.beginPath(); g.moveTo(x, T); g.lineTo(x, H - B); g.stroke();
    g.fillText(`${i * 10}%`, x - 10, H - B + 16);
  }
  g.fillText("forecast p(YES)", W / 2 - 40, H - 6);
  const yYes = T + (H - T - B) * 0.25, yNo = T + (H - T - B) * 0.75;
  g.fillText("YES", 14, yYes + 4); g.fillText("NO", 18, yNo + 4);
  let seed = 7; const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648) - 0.5;
  for (const c of rows) {
    const x = L + (W - L - R) * (c.p_bps / 10000);
    const y = (c.outcome === 1 ? yYes : yNo) + rnd() * 50;
    g.fillStyle = c.rule === "LP_HOLD_1H" ? col("--accent") : col("--warn");
    g.globalAlpha = 0.8; g.beginPath(); g.arc(x, y, 4, 0, Math.PI * 2); g.fill(); g.globalAlpha = 1;
  }
  g.fillStyle = col("--accent"); g.fillRect(W - 210, 8, 10, 10); g.fillStyle = col("--muted"); g.fillText("LP_HOLD_1H", W - 195, 17);
  g.fillStyle = col("--warn"); g.fillRect(W - 110, 8, 10, 10); g.fillStyle = col("--muted"); g.fillText("NO_CRASH_1H", W - 95, 17);
}

if (typeof window !== "undefined" && typeof document !== "undefined") {
  initCheck(); loadLive(); loadResults(); loadShadow();
}
if (typeof module !== "undefined") module.exports = { base58, decodeAgent, decodeCall, liveSkill, DISC };
