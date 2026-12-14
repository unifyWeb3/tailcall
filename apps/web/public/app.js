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
const stat = (v, k, sub = "") => `<div class="stat"><div class="stat-v">${v}</div><div class="stat-k">${esc(k)}${sub ? ` · ${esc(sub)}` : ""}</div></div>`;
const fx = (x, d = 3) => (x === null || x === undefined || Number.isNaN(x) ? "n/a" : Number(x).toFixed(d));
const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

// ---------- theme and motion ----------
function applyTheme(theme) {
  const root = document.documentElement;
  const btn = $("theme-toggle");
  root.dataset.theme = theme;
  if (btn) {
    btn.setAttribute("aria-pressed", String(theme === "dark"));
    btn.setAttribute("aria-label", theme === "dark" ? "Switch to light theme" : "Switch to dark theme");
  }
}

function initTheme() {
  const saved = (() => { try { return localStorage.getItem("tailcall-theme"); } catch { return null; } })();
  const systemDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  applyTheme(saved === "dark" || saved === "light" ? saved : (systemDark ? "dark" : "light"));
  $("theme-toggle")?.addEventListener("click", () => {
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    applyTheme(next);
    try { localStorage.setItem("tailcall-theme", next); } catch { /* private mode */ }
    drawShadow(SHADOW_ROWS);
  });
}

function initReveal() {
  if (reducedMotion() || !("IntersectionObserver" in window)) return;
  const targets = document.querySelectorAll(".section-head, .hero-inner, .panel-head, .result-head");
  const io = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      entry.target.classList.add("in-view");
      io.unobserve(entry.target);
    }
  }, { rootMargin: "0px 0px -8% 0px", threshold: 0.08 });
  for (const el of targets) { el.classList.add("reveal"); io.observe(el); }
}

// ---------- sealed calls ----------
async function loadUpgradeAuthority() {
  try {
    const prog = await rpc("getAccountInfo", [PROGRAM_ID, { encoding: "jsonParsed" }]);
    const pd = prog?.value?.data?.parsed?.info?.programData;
    if (!pd) return;
    const info = await rpc("getAccountInfo", [pd, { encoding: "jsonParsed" }]);
    const auth = info?.value?.data?.parsed?.info?.authority;
    const el = $("authority");
    if (auth) {
      el.className = "note panel-note";
      el.innerHTML = `The program is still upgradeable (authority ${link(auth)}). Production calls are sealed only after the authority is revoked, so nobody, including us, can change the rules under a sealed call.`;
    } else {
      el.className = "note note-ok panel-note";
      el.innerHTML = `The program's upgrade authority is revoked: its code can no longer change.`;
    }
  } catch { /* optional */ }
}

const PRODUCTION = "EgMTkUVsPFc8H73Hhxiu3JGBoK1xdExNv1jzKu8gMACD";
let CALLS = new Map();
let AGENTS = new Map();
let SHADOW_ROWS = [];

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
  $("counters").innerHTML = stat(`<span class="good">${right}</span>`, "Right side of 50%") +
    stat(`<span class="bad">${wrong}</span>`, "Wrong side") +
    stat(String(pending), "Pending") +
    stat(String(unres), "Unresolvable", "kept in the record");
}

function callStatus(c) {
  if (c.status === "Unresolvable") return `<span class="tag tag-warn">Unresolvable</span>`;
  return `<span class="tag">${esc(c.status)}</span>`;
}

function openInspector(pda) {
  const c = CALLS.get(pda); if (!c) return;
  const rule = RULES[c.ruleId]?.name || `rule ${c.ruleId}`;
  const agent = AGENTS.get(c.agent);
  const rows = [
    ["Account (PDA)", `<a href="${explorer(pda)}" target="_blank" rel="noopener">${esc(pda)}</a>`],
    ["Seeds", `"call", agent PDA, call_id (u64 LE)`],
    ["Agent PDA", `<a href="${explorer(c.agent)}" target="_blank" rel="noopener">${esc(c.agent)}</a>`],
    ["Agent authority", agent ? esc(agent.authority) : "n/a"],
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
    <p class="fineprint">Decoded in your browser from the raw account bytes. Check it on the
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

  const agentRows = [...AGENTS.entries()]
    .sort(([, a], [, b]) => (b.authority === PRODUCTION) - (a.authority === PRODUCTION))
    .map(([pda, a]) => {
      const resolved = Number(a.callsResolved);
      const meanBrier = resolved > 0 ? Number(a.brierSumE8) / 1e8 / resolved : null;
      const label = KNOWN_AGENTS[a.authority] || "Other agent";
      return `<div class="agent-row"><div class="agent-name">${esc(label)}</div><div class="agent-sealed">${a.callsCommitted} sealed</div>
        <div class="agent-detail">${a.callsRevealed} revealed · ${a.callsResolved} resolved · ${a.callsUnresolvable} unresolvable<br>
        mean Brier ${meanBrier === null ? "n/a (none resolved yet)" : fx(meanBrier)} · account ${link(pda)}</div></div>`;
    });
  $("agents").innerHTML = agentRows.length ? agentRows.join("") : `<p class="fineprint">No agent account on chain yet.</p>`;

  const rows = decoded.map((c) => {
    const rule = RULES[c.ruleId] || { name: `rule ${c.ruleId}`, yes: "YES", no: "NO" };
    const agent = AGENTS.get(c.agent);
    const who = agent ? (KNOWN_AGENTS[agent.authority] || short(agent.authority)) : short(c.agent);
    const hidden = c.status === "Committed";
    const p = hidden ? `<span class="muted">sealed</span>` : pct(c.pBps);
    let outcome = `<span class="muted">pending</span>`;
    if (c.outcome !== null) outcome = `<span class="tag ${c.outcome ? "tag-pos" : "tag-neg"}">${c.outcome ? rule.yes : rule.no}</span>`;
    else if (c.status === "Unresolvable") outcome = `<span class="tag tag-warn">${REASON[c.reasonCode] || "unresolvable"}</span>`;
    const brier = c.outcome !== null && !hidden ? fx((c.pBps / 10000 - (c.outcome ? 1 : 0)) ** 2) : "n/a";
    return `<tr data-pda="${esc(c.pda)}" tabindex="0"><td>#${c.callId}</td><td>${esc(who)}</td><td><code>${rule.name}</code></td>` +
      `<td>${utc(c.t0)} → ${utc(c.horizonTs).slice(11)}</td><td>${utc(c.committedTs)}</td><td>${callStatus(c)}</td><td class="num">${p}</td><td>${outcome}</td><td class="num">${brier}</td></tr>`;
  });
  const tbody = $("calls").querySelector("tbody");
  tbody.innerHTML = rows.length ? rows.join("") : `<tr><td colspan="9" class="fineprint">No sealed calls on chain yet.</td></tr>`;
  tbody.onclick = (e) => { const tr = e.target.closest("tr[data-pda]"); if (tr) openInspector(tr.dataset.pda); };
  tbody.onkeydown = (e) => { if (e.key === "Enter") { const tr = e.target.closest("tr[data-pda]"); if (tr) openInspector(tr.dataset.pda); } };
}

// ---------- check a pool ----------
const POOL_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const RULE_TEXT = {
  LP_HOLD_1H: { title: "Liquidity stays", yes: "LPs remove less than USD 5,000 in the next hour" },
  NO_CRASH_1H: { title: "No crash", yes: "price stays above half of its current level for the next hour" },
};
const POLICIES = {
  conservative: { label: "Conservative", minPct: 75 },
  balanced: { label: "Balanced", minPct: 60 },
  speculative: { label: "Speculative", minPct: 45 },
};
let policyKey = "balanced";
let lastCheck = null;

const policyOf = () => POLICIES[policyKey] || POLICIES.balanced;
const valueOf = (r, name) => r.features.find((f) => f.name === name)?.value ?? null;
function usdValue(v) {
  const n = Number(v);
  if (v === null || v === "" || !Number.isFinite(n)) return "n/a";
  return n.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function pctValue(v) {
  const n = Number(v);
  return v === null || !Number.isFinite(n) ? "n/a" : `${n.toFixed(1)}%`;
}
function ageValue(v) {
  const n = Number(v);
  if (v === null || !Number.isFinite(n)) return "n/a";
  const h = Math.floor(n / 60), m = Math.floor(n % 60);
  return h > 0 ? `${h}h ${String(m).padStart(2, "0")}m` : `${m}m`;
}
function authorityValue(v, revoked) {
  if (v === null || v === "") return "n/a";
  return v === "no" || v === "false" ? revoked : "Active";
}
const authorityActive = (v) => v !== null && v !== "" && v !== "no" && v !== "false";
function evidenceSource(r, names) {
  const seen = new Map();
  for (const f of r.features) {
    if (!names.includes(f.name)) continue;
    for (const e of f.evidence) {
      const prev = seen.get(e.endpoint);
      if (!prev || e.fetched_at > prev) seen.set(e.endpoint, e.fetched_at);
    }
  }
  if (!seen.size) return "No CoinGecko endpoint recorded.";
  return [...seen].map(([endpoint, at]) => `<code>${esc(endpoint)}</code><br>fetched ${esc(at.slice(11, 19))} UTC`).join("<br>");
}
// Token-security blocks come from the server (apps/web/src/security.ts); a response without them is
// treated as missing data, never as a pass.
const SECURITY_REASONS = {
  MINT_AUTHORITY_ACTIVE: "the mint authority is still active",
  FREEZE_AUTHORITY_ACTIVE: "the freeze authority is still active",
  HONEYPOT_FLAGGED: "CoinGecko flags the token as a honeypot",
  TOP10_HOLDERS_AT_LEAST_50_PCT: "the top 10 holders own at least 50% of supply",
  SECURITY_DATA_MISSING: "token security data is unavailable",
};
const securityBlocksOf = (r) => (r.security && Array.isArray(r.security.blocks) ? r.security.blocks : ["SECURITY_DATA_MISSING"]);
function policyEvaluation(r) {
  const policy = policyOf();
  const rows = r.rules.map((x) => {
    const pct = x.p_bps === null ? null : x.p_bps / 100;
    return { rule: x.rule, pct, clears: pct !== null && pct >= policy.minPct, gates: x.decision === "call" };
  });
  const scored = rows.filter((x) => x.pct !== null);
  const security = securityBlocksOf(r);
  const pass = scored.length > 0 && rows.every((x) => x.pct !== null && x.clears && x.gates) && security.length === 0;
  return { policy, rows, security, pass, hasScore: scored.length > 0 };
}
// The server explains every policy (apps/web/src/explain.ts); the page only shows the selected one.
function renderWhy(r) {
  const box = $("policy-why");
  const w = r.why && r.why[policyKey];
  if (!box || !w) { if (box) box.hidden = true; return; }
  const items = (w.reasons.length ? w.reasons : [])
    .map((x) => `<li>${esc(x.text)}<span class="why-source">${esc(x.source)}</span></li>`).join("");
  const cleared = w.cleared.map((x) => `<li>${esc(x)}</li>`).join("");
  $("policy-why-body").innerHTML = `<p class="why-head">${esc(w.headline)}</p>`
    + (items ? `<ul>${items}</ul>` : "")
    + (cleared ? `<p class="why-head">${w.reasons.length ? "Cleared" : "What it checked"}</p><ul>${cleared}</ul>` : "");
  box.hidden = false;
}
function renderPolicy(r) {
  renderWhy(r);
  const ev = policyEvaluation(r);
  $("policy-summary").textContent = `${ev.policy.label} requires both rules to clear ${ev.policy.minPct.toFixed(1)}% and pass their gates.`;
  if (!ev.hasScore) {
    $("policy-verdict").innerHTML = `<span class="verdict-tag idle">NO FORECAST</span><span>No returned probability to compare with this policy.</span>`;
    return;
  }
  const tag = ev.pass ? `<span class="verdict-tag pass">POLICY PASS</span>` : `<span class="verdict-tag block">POLICY BLOCK</span>`;
  const checks = ev.rows.map((x) => {
    const cls = x.pct === null || !x.clears ? "below" : !x.gates ? "gated" : "";
    const compare = x.pct === null ? "no forecast" : `${x.pct.toFixed(1)}% ${x.clears ? "≥" : "<"} ${ev.policy.minPct.toFixed(1)}%`;
    const gate = x.gates ? "" : " · gates blocked";
    return `<span class="${cls}">${esc(x.rule)} ${compare}${gate}</span>`;
  }).join("");
  const sec = ev.security.map((b) => `<span class="below">Security: ${esc(SECURITY_REASONS[b] || b)}</span>`).join("");
  $("policy-verdict").innerHTML = `${tag}<span class="policy-checks">${checks}${sec}</span>`;
}
function guardrailReceipt(r, ev) {
  return {
    pool: r.pool,
    policy: { name: ev.policy.label, threshold_pct: ev.policy.minPct },
    decision: ev.pass ? "PASS" : "BLOCK",
    rules: r.rules.map((x) => ({
      rule: x.rule,
      p_pct: x.p_bps === null ? null : Number((x.p_bps / 100).toFixed(1)),
      threshold_pct: ev.policy.minPct,
      clears_policy: x.p_bps !== null && x.p_bps / 100 >= ev.policy.minPct,
      gates: x.decision,
      failures: x.failures,
      p_bps: x.p_bps,
      raw_p_bps: x.raw_p_bps,
      b1_bps: x.b1_bps,
    })),
    calibrationK: Number(r.calibration_k),
    checkedAt: r.generated_at,
    programId: PROGRAM_ID,
    baseToken: r.base_token,
    model: r.model,
    security: r.security ? { mint_authority: r.security.mint_authority, freeze_authority: r.security.freeze_authority, is_honeypot: r.security.is_honeypot, top10_holders_pct: r.security.top10_holders_pct, blocks: r.security.blocks } : null,
    receiptSha256: r.receipt_hash,
  };
}
function copyReceipt(r, ev, button) {
  const text = JSON.stringify(guardrailReceipt(r, ev), null, 2);
  const done = () => {
    const original = "Copy guardrail JSON";
    button.textContent = "Copied";
    const status = $("copy-status");
    if (status) status.textContent = r.receipt_hash ? `Guardrail JSON copied. Receipt sha256:${r.receipt_hash.slice(0, 10)}…` : "Guardrail JSON copied to the clipboard.";
    setTimeout(() => { if (button.isConnected) button.textContent = original; }, 1600);
  };
  const fail = () => {
    button.textContent = "Copy failed";
    const status = $("copy-status");
    if (status) status.textContent = "The browser refused clipboard access.";
    setTimeout(() => { if (button.isConnected) button.textContent = "Copy guardrail JSON"; }, 1600);
  };
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(done, () => fallbackCopy(text, done, fail));
  } else {
    fallbackCopy(text, done, fail);
  }
}
function shareCardLines(r, ev) {
  const token = (r.token && (r.token.symbol || r.token.name)) || "Solana pool";
  return {
    title: `${token} · ${short(r.pool)}`,
    rows: r.rules.map((x) => [x.rule, x.p_bps === null ? "none" : `${(x.p_bps / 100).toFixed(1)}%`]),
    verdict: ev.pass ? `Policy pass at ${ev.policy.label}` : `Swap guardrail blocked at ${ev.policy.label}`,
    checked: `checked ${String(r.generated_at).slice(0, 16).replace("T", " ")} UTC`,
    hash: r.receipt_hash ? `receipt sha256:${r.receipt_hash.slice(0, 10)}…` : "",
  };
}
function downloadShareCard(r, ev) {
  const lines = shareCardLines(r, ev);
  const c = document.createElement("canvas");
  c.width = 1200;
  c.height = 630;
  const g = c.getContext("2d");
  if (!g) return;
  g.fillStyle = "#fafafa";
  g.fillRect(0, 0, 1200, 630);
  g.strokeStyle = "#e5e5e5";
  g.strokeRect(0.5, 0.5, 1199, 629);
  g.fillStyle = "#111111";
  g.fillRect(64, 52, 34, 34);
  g.font = '600 42px "Space Grotesk", sans-serif';
  g.fillText("Tailcall", 116, 86);
  g.fillStyle = "#333333";
  g.font = '500 36px "Inter", sans-serif';
  g.fillText(lines.title, 64, 176);
  lines.rows.forEach(([rule, pct], i) => {
    const y = 300 + i * 118;
    g.fillStyle = "#6b6b6b";
    g.font = '500 26px "JetBrains Mono", monospace';
    g.fillText(rule, 64, y - 52);
    g.fillStyle = "#111111";
    g.font = '600 84px "Space Grotesk", sans-serif';
    g.fillText(pct, 64, y + 28);
  });
  g.font = '500 34px "Inter", sans-serif';
  g.fillStyle = "#333333";
  g.fillText(lines.verdict, 64, 540);
  g.fillStyle = "#6b6b6b";
  g.font = '400 23px "JetBrains Mono", monospace';
  g.fillText(`tailcall.vercel.app · ${lines.checked}${lines.hash ? ` · ${lines.hash}` : ""}`, 64, 584);
  g.fillText("Data provided by CoinGecko · On-chain data by GeckoTerminal", 64, 612);
  c.toBlob((blob) => {
    if (!blob) return;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `tailcall-${short(r.pool)}.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }, "image/png");
}
function fallbackCopy(text, done, fail) {
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.appendChild(area);
  area.select();
  try { document.execCommand("copy") ? done() : fail(); } catch { fail(); }
  area.remove();
}
function renderActions(r) {
  const ev = policyEvaluation(r);
  const box = $("result-actions");
  const links = [
    r.base_token ? `<a class="btn btn-outline btn-sm" href="https://jup.ag/tokens/${esc(r.base_token)}" target="_blank" rel="noopener">Open pool on Jupiter</a>` : "",
    `<a class="btn btn-outline btn-sm" href="https://www.geckoterminal.com/solana/pools/${esc(r.pool)}" target="_blank" rel="noopener">View on GeckoTerminal</a>`,
    r.base_token ? `<a class="btn btn-outline btn-sm" href="https://solscan.io/token/${esc(r.base_token)}" target="_blank" rel="noopener">View token on Solscan</a>` : "",
  ].join("");
  const blocked = ev.rows.filter((x) => x.pct === null || !x.clears || !x.gates);
  const securityReasons = ev.security.map((b) => SECURITY_REASONS[b] || b);
  const reason = [...blocked.map((x) => {
    if (x.pct === null) return `${x.rule} has no forecast`;
    if (!x.clears) return `${x.rule} at ${x.pct.toFixed(1)}% is below ${ev.policy.minPct.toFixed(1)}%`;
    return `${x.rule} is blocked by gates`;
  }), ...securityReasons].join("; ");
  const text = ev.pass
    ? `<strong>Policy pass at ${ev.policy.label}.</strong> Both returned probabilities clear ${ev.policy.minPct.toFixed(1)}%, passed their gates, and the token has no security block.`
    : `<strong>Swap guardrail blocked.</strong> ${esc((reason || "This result has no actionable forecast").replace(/^./, (c) => c.toUpperCase()))}.`;
  const guard = ev.pass
    ? links
    : `<button type="button" class="btn btn-blocked btn-sm" disabled aria-describedby="policy-verdict">Swap guardrail blocked</button>`;
  box.hidden = false;
  box.innerHTML = `<div class="result-actions-text"><div class="mini-label">Guardrail</div><p>${text}</p></div>
    <div class="result-action-buttons">${guard}<button type="button" class="btn btn-copy btn-sm" data-copy>Copy guardrail JSON</button><button type="button" class="btn btn-outline btn-sm" data-share>Share card</button></div>
    <span id="copy-status" class="sr-only" aria-live="polite"></span>`;
  box.querySelector("[data-copy]").addEventListener("click", (e) => copyReceipt(r, ev, e.currentTarget));
  box.querySelector("[data-share]")?.addEventListener("click", () => downloadShareCard(r, ev));
}
// The pool's own price against CoinGecko's token price (informational; apps/web/src/check.ts).
function marketRow(m) {
  if (!m || m.gap_bps === null) return "n/a";
  return `${(m.gap_bps / 100).toFixed(2)}% apart`;
}
function marketSource(m) {
  if (!m) return "";
  return `<br>${esc(m.endpoint.replace("/onchain/simple/networks/solana", "/onchain/simple/…"))}<br>fetched ${esc(m.fetched_at.slice(11, 19))} UTC`;
}
function renderFeatures(r) {
  const grid = $("result-features").querySelector(".evidence-grid");
  const allAt = r.features.flatMap((f) => f.evidence.map((e) => e.fetched_at)).sort();
  $("evidence-time").textContent = allAt.length ? `${allAt[allAt.length - 1].slice(11, 19)} UTC` : "n/a";
  const reserve = valueOf(r, "reserve_usd");
  const volume = valueOf(r, "volume_h24_usd");
  const ratio = reserve !== null && volume !== null && Number(reserve) > 0
    ? `${(Number(volume) / Number(reserve)).toFixed(2)}×`
    : "n/a";
  const top10 = valueOf(r, "top10_holders_pct");
  const mint = valueOf(r, "mint_authority");
  const freeze = valueOf(r, "freeze_authority");
  const age = valueOf(r, "age_minutes");
  const rows = (items) => items.map(([k, v, cls = ""]) => `<div class="evidence-row"><dt>${esc(k)}</dt><dd class="${cls}">${v}</dd></div>`).join("");
  const calibration = r.rules.map((x) => {
    const raw = x.raw_p_bps === null ? "n/a" : `${(x.raw_p_bps / 100).toFixed(1)}%`;
    const p = x.p_bps === null ? "n/a" : `${(x.p_bps / 100).toFixed(1)}%`;
    return [x.rule, `${raw} → ${p}`];
  });
  const b1 = r.rules.map((x) => `${x.rule === "LP_HOLD_1H" ? "LP" : "NC"} ${(x.b1_bps / 100).toFixed(1)}%`).join(" · ");
  grid.innerHTML = `
    <article class="evidence-card">
      <h4>Liquidity &amp; Pool Depth</h4>
      <dl class="evidence-list">${rows([
        ["Reserve", usdValue(reserve)],
        ["24h volume", usdValue(volume)],
        ["Volume / liquidity", ratio],
        ["Pool vs CoinGecko price", marketRow(r.market), r.market && r.market.gap_bps !== null && r.market.gap_bps >= 300 ? "warn" : ""],
      ])}</dl>
      <div class="evidence-source">${evidenceSource(r, ["reserve_usd", "volume_h24_usd"])}${marketSource(r.market)}</div>
    </article>
    <article class="evidence-card">
      <h4>Token &amp; Holder Hygiene</h4>
      <dl class="evidence-list">${rows([
        ["Top 10 holders", pctValue(top10), Number(top10) >= 15 ? "warn" : ""],
        ["Mint authority", authorityValue(mint, "Revoked"), authorityActive(mint) ? "warn" : ""],
        ["Freeze authority", authorityValue(freeze, "Disabled"), authorityActive(freeze) ? "warn" : ""],
        ["Pool age", ageValue(age)],
      ])}</dl>
      <div class="evidence-source">${evidenceSource(r, ["top10_holders_pct", "mint_authority", "freeze_authority", "age_minutes"])}</div>
    </article>
    <article class="evidence-card">
      <h4>Shrinkage Calibration</h4>
      <dl class="evidence-list">${rows(calibration)}</dl>
      <div class="evidence-source">Raw model score to sealed p. B1 ${esc(b1)}. K = ${esc(r.calibration_k)}.<br>computed ${esc(r.generated_at.slice(11, 19))} UTC</div>
    </article>`;
}

function resultCard(x, r) {
  const t = RULE_TEXT[x.rule] || { title: x.rule, yes: "YES" };
  const head = `<div class="result-card-head"><div><div class="rule-name">${esc(t.title)}</div><div class="rule-code">${esc(x.rule)}</div></div></div>`;
  if (x.p_bps === null) {
    return `<div class="result-card">${head}<div class="result-p muted">none</div>
      <div class="result-caption">No forecast for this rule.</div>${x.failures.length ? `<ul class="fails">${x.failures.map((f) => `<li>${esc(f)}</li>`).join("")}</ul>` : ""}</div>`;
  }
  const decision = x.decision === "call"
    ? `<span class="tag tag-pos">Passes gates</span>`
    : `<span class="tag tag-warn">Blocked by gates</span>`;
  const b1 = pct(x.b1_bps);
  return `<div class="result-card">${head}
    <div class="result-p">${pct(x.p_bps)}</div>
    <div class="result-caption">chance that ${esc(t.yes)}</div>
    <div class="compare">
      <div class="compare-track"><div class="compare-bar" style="width:${x.p_bps / 100}%"></div><div class="compare-tick" style="left:${x.b1_bps / 100}%"></div></div>
      <div class="compare-labels"><span>0%</span><span>B1 ${b1}</span><span>100%</span></div>
    </div>
    <div class="formula">B1 ${b1} + ${esc(r.calibration_k)} × (raw ${pct(x.raw_p_bps)} − B1 ${b1}) = ${pct(x.p_bps)}</div>
    <div class="result-decision"><span class="mini-label">Decision</span>${decision}</div>
    <div class="result-note">B1 is how often this rule came out YES before. ${x.decision === "call" ? "The call passes every gate." : x.decision === "no_call" ? "The call would not be sealed:" : ""}</div>
    ${x.failures.length ? `<ul class="fails">${x.failures.map((f) => `<li>${esc(f)}</li>`).join("")}</ul>` : ""}</div>`;
}

function plainAbstain(reason) {
  if (!reason) return "";
  if (reason.includes("pool detail missing or invalid")) return "CoinGecko did not return this pool's detail on this attempt.";
  if (reason.includes("passed verification")) return "The analyst's answer did not pass the evidence check on this attempt.";
  if (reason.includes("analyst returned no valid answer")) return "The model did not return a usable answer on this attempt.";
  if (reason.startsWith("llm:")) return "No model was available.";
  if (reason.startsWith("credits:")) return "The monthly data budget was too low.";
  if (reason.startsWith("dedupe:")) return "Both rules already have an open call for this pool.";
  if (reason.includes("a pasted pool is never sealed")) return "A pasted pool is not sealed to the public record.";
  if (reason.startsWith("completeness:")) return "The pool's evidence was incomplete.";
  return "";
}

function renderCheck(r) {
  lastCheck = r;
  const sec = $("result"); sec.hidden = false;
  sec.querySelector(".policy-panel").hidden = false;
  $("result-features").hidden = false;
  const tok = r.token && (r.token.symbol || r.token.name) ? ` · ${esc(r.token.symbol || "")} ${r.token.name ? `(${esc(r.token.name)})` : ""}` : "";
  $("result-title").innerHTML = `<code>${short(r.pool)}</code>${tok}`;
  const sealed = r.rules.filter((x) => x.decision === "call").length;
  const callText = sealed === r.rules.length ? "The agent would make this call." : `The agent would seal ${sealed} of ${r.rules.length} calls.`;
  const statusText = { call: callText, no_call: "The agent formed a view but its own gates would not seal it.", evidence_only: "Evidence only: no grounded forecast.", abstain: "The agent abstained." }[r.status] || r.status;
  const plain = plainAbstain(r.abstain_reason);
  const model = r.model ? String(r.model).split("#")[0] : "";
  $("result-status").innerHTML = `${esc(statusText)}${plain ? ` <span class="muted">(${esc(plain)})</span>` : ""} · ${esc(r.dex || "")} · ${esc(r.generated_at.slice(11, 19))} UTC${model ? ` · model ${esc(model)}` : ""}`;
  $("result-rules").innerHTML = r.rules.map((x) => resultCard(x, r)).join("");
  renderPolicy(r);
  renderActions(r);
  const n = r.narrative;
  $("result-narrative").innerHTML = n ? `<div class="narrative-card"><div class="mini-label">Why</div>
    <p class="narrative-summary">${esc(n.summary)}</p>
    ${n.wording === "model" ? `<p class="fineprint">Worded by the model. Every number here was filled in by code from CoinGecko data.</p>` : n.wording === "template" ? `<p class="fineprint">Plain template: the model's wording broke the no-number rule.</p>` : ""}
    <ul class="claims">${n.claims.map((c) => `<li>${esc(c.text)} <span class="fineprint">checked: <code>${esc(c.feature)}</code> = ${esc(c.value)}</span></li>`).join("")}</ul></div>` : "";
  renderFeatures(r);
  sec.scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth", block: "start" });
}

function retryableEvidence(r) {
  const a = r.abstain_reason || "";
  const transient = a.includes("pool detail missing or invalid")
    || a.includes("passed verification")
    || a.includes("analyst returned no valid answer")
    || a.includes("more than one model");
  return (r.status === "evidence_only" || r.status === "abstain") && transient;
}

async function runCheck(pool) {
  const btn = $("check-btn");
  if (!POOL_RE.test(pool)) { showCheckError("That is not a Solana pool address."); return; }
  btn.disabled = true; btn.textContent = "Checking · 0s";
  $("result").hidden = true;
  let phase = "Checking";
  let phaseStarted = Date.now();
  const tick = setInterval(() => { btn.textContent = `${phase} · ${Math.round((Date.now() - phaseStarted) / 1000)}s`; }, 1000);
  try {
    // The evidence check is stochastic. If the first attempt comes up short, try the same pool
    // once more instead of making a first-time visitor read a no-forecast result. A pasted check
    // is never sealed, so this changes no record.
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await fetch(`api/check?pool=${encodeURIComponent(pool)}`, { cache: "no-store" });
      const body = await res.json().catch(() => ({ ok: false, error: `The server answered ${res.status}.` }));
      if (!body.ok) { showCheckError(body.error || `The server answered ${res.status}.`); return; }
      if (attempt === 0 && retryableEvidence(body)) {
        phase = "Retrying";
        phaseStarted = Date.now();
        btn.textContent = `${phase} · 0s`;
        continue;
      }
      renderCheck(body);
      return;
    }
  } catch {
    showCheckError("The check could not reach the server.");
  } finally {
    clearInterval(tick); btn.disabled = false; btn.textContent = "Check";
  }
}

function showCheckError(msg) {
  lastCheck = null;
  const sec = $("result"); sec.hidden = false;
  sec.querySelector(".policy-panel").hidden = true;
  $("result-features").hidden = true;
  $("result-title").textContent = "Check failed";
  $("result-status").textContent = msg;
  $("result-rules").innerHTML = ""; $("result-narrative").innerHTML = "";
  $("result-actions").hidden = true;
  $("policy-verdict").innerHTML = `<span class="verdict-tag idle">NO FORECAST</span><span>No returned probability to compare with this policy.</span>`;
  $("result-features").querySelector(".evidence-grid").innerHTML = "";
  $("evidence-time").textContent = "n/a";
}

async function loadSamples() {
  const box = $("samples");
  try {
    const res = await fetch("api/check?samples=1", { cache: "no-store" });
    const body = await res.json();
    if (!body.ok || !body.pools.length) throw new Error("none");
    box.innerHTML = `<span class="fineprint">Try a trending pool:</span>` + body.pools.map((p) =>
      `<button type="button" class="chip" data-pool="${esc(p.pool)}">${esc(short(p.pool))} · ${esc(p.dex)} · ${Math.floor(p.age_minutes / 60)}h${String(p.age_minutes % 60).padStart(2, "0")}</button>`).join("");
    box.onclick = (e) => { const b = e.target.closest("button[data-pool]"); if (b) { $("pool").value = b.dataset.pool; runCheck(b.dataset.pool); } };
  } catch { box.innerHTML = `<span class="fineprint">Sample pools are unavailable right now; paste any Solana pool address.</span>`; }
}

function initCheck() {
  $("check-form").addEventListener("submit", (e) => { e.preventDefault(); runCheck($("pool").value.trim()); });
  for (const button of document.querySelectorAll(".seg-btn")) {
    button.addEventListener("click", () => {
      if (!POLICIES[button.dataset.policy]) return;
      policyKey = button.dataset.policy;
      for (const b of document.querySelectorAll(".seg-btn")) b.setAttribute("aria-pressed", String(b === button));
      $("policy-summary").textContent = `${policyOf().label} requires both rules to clear ${policyOf().minPct.toFixed(1)}% and pass their gates.`;
      if (lastCheck) { renderPolicy(lastCheck); renderActions(lastCheck); }
    });
  }
  const q = new URLSearchParams(location.search).get("pool");
  if (q && POOL_RE.test(q)) { $("pool").value = q; runCheck(q); }
  loadSamples();
  // Keeps the sealing worker on schedule when GitHub's cron is late: the server dispatches it only
  // if its last run is over 14 minutes old (apps/web/src/nudge.ts). Once per tab session.
  try {
    if (!sessionStorage.getItem("tc-nudge")) {
      sessionStorage.setItem("tc-nudge", "1");
      fetch("/api/check?tick=1", { cache: "no-store" }).catch(() => {});
    }
  } catch { /* storage blocked: skip */ }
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
      (r.as_of ? card("As of", `<span class="as-of">${esc(String(r.as_of))}</span>`) : "");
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
  catch { $("shadow-summary").innerHTML = `<p class="fineprint">Shadow ledger not available.</p>`; return; }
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
    out.push(card(rule.name, bss === null ? "n/a" : `<span class="${bss > 0 ? "good" : "bad"}">BSS ${fx(bss, 2)}</span>`,
      `${res.length} resolved (${yes} YES) · ${unres} unresolvable<br>Brier ${fx(bsModel)} vs base rate ${fx(bsB1)} on ${withB1.length} calls with B1`));
    void id;
  }
  const first = Math.min(...calls.map((c) => c.decided_at)), last = Math.max(...calls.map((c) => c.decided_at));
  out.push(card("Window", `${calls.length} calls`, `${utc(first).slice(0, 10)} to ${utc(last).slice(0, 10)}, shadow mode`));
  $("shadow-summary").innerHTML = out.join("");
  drawShadow(calls.filter((c) => c.status === "RESOLVED"));
}

function drawShadow(rows) {
  SHADOW_ROWS = Array.isArray(rows) ? rows : [];
  const cv = $("shadow-chart");
  if (!cv) return;
  const width = Math.max(320, Math.round(cv.getBoundingClientRect().width || 900));
  const height = Math.max(220, Math.round(Math.min(340, width * 0.34)));
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  cv.width = Math.round(width * dpr);
  cv.height = Math.round(height * dpr);
  cv.style.height = `${height}px`;
  const g = cv.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  const css = getComputedStyle(document.documentElement);
  const col = (n) => css.getPropertyValue(n).trim();
  const W = width, H = height, L = 48, R = 16, T = 30, B = 40;
  g.clearRect(0, 0, W, H);
  g.font = "11px 'JetBrains Mono', ui-monospace, monospace";
  g.strokeStyle = col("--line");
  g.fillStyle = col("--muted");
  for (let i = 0; i <= 10; i += 2) {
    const x = L + (W - L - R) * i / 10;
    g.beginPath(); g.moveTo(x, T); g.lineTo(x, H - B); g.stroke();
    const label = `${i * 10}%`;
    g.fillText(label, x - g.measureText(label).width / 2, H - B + 16);
  }
  const mid = L + (W - L - R) / 2;
  g.fillText("forecast p(YES)", mid - g.measureText("forecast p(YES)").width / 2, H - 6);
  const yYes = T + (H - T - B) * 0.25, yNo = T + (H - T - B) * 0.75;
  g.fillText("YES", 12, yYes + 4);
  g.fillText("NO", 18, yNo + 4);
  if (!SHADOW_ROWS.length) {
    g.fillStyle = col("--muted");
    const msg = "No resolved shadow calls yet.";
    g.fillText(msg, (W - g.measureText(msg).width) / 2, (T + H - B) / 2);
    return;
  }
  let seed = 7; const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648) - 0.5;
  for (const c of SHADOW_ROWS) {
    const x = L + (W - L - R) * (c.p_bps / 10000);
    const y = (c.outcome === 1 ? yYes : yNo) + rnd() * Math.min(46, (H - T - B) * 0.16);
    g.fillStyle = c.rule === "LP_HOLD_1H" ? col("--ink") : col("--warn");
    g.globalAlpha = 0.75; g.beginPath(); g.arc(x, y, 3.5, 0, Math.PI * 2); g.fill(); g.globalAlpha = 1;
  }
  const lx = W - 214;
  g.fillStyle = col("--ink"); g.fillRect(lx, 9, 8, 8);
  g.fillStyle = col("--muted"); g.fillText("LP_HOLD_1H", lx + 14, 17);
  g.fillStyle = col("--warn"); g.fillRect(lx + 108, 9, 8, 8);
  g.fillStyle = col("--muted"); g.fillText("NO_CRASH_1H", lx + 122, 17);
}

if (typeof window !== "undefined" && typeof document !== "undefined") {
  initTheme();
  initReveal();
  initCheck();
  loadLive();
  loadResults();
  loadShadow();
  window.addEventListener("resize", () => drawShadow(SHADOW_ROWS));
}
if (typeof module !== "undefined") module.exports = { base58, decodeAgent, decodeCall, liveSkill, DISC, guardrailReceipt, shareCardLines };
