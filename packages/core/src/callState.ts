// The one function that owns a sealed call's state transitions (build prompt section 9;
// engineering standard 3). Illegal transitions throw. Pure: no clock, no I/O.
//
//   DRAFT → VERIFIED → SEALING → SENT → COMMITTED → REVEAL_DUE → REVEALED → RESOLVE_DUE → RESOLVED
//                                                                                      → UNRESOLVABLE
//   DRAFT | VERIFIED | SEALING | SENT → REJECTED   (gates failed, commit missed t0 (D28), program refused)
//
// The reconciler converges local state to chain truth only through these same transitions
// (`pathTo`), so a crash at any point can never produce a state the table does not allow.

export const CALL_STATES = ["DRAFT", "VERIFIED", "SEALING", "SENT", "COMMITTED", "REVEAL_DUE", "REVEALED", "RESOLVE_DUE", "RESOLVED", "UNRESOLVABLE", "REJECTED"] as const;
export type CallState = (typeof CALL_STATES)[number];

export const CALL_EVENTS = ["verify", "seal", "send", "confirm_commit", "reveal_due", "confirm_reveal", "resolve_due", "confirm_resolve", "confirm_unresolvable", "reject"] as const;
export type CallEvent = (typeof CALL_EVENTS)[number];

const TABLE: Readonly<Record<CallState, Partial<Record<CallEvent, CallState>>>> = {
  DRAFT: { verify: "VERIFIED", reject: "REJECTED" },
  VERIFIED: { seal: "SEALING", reject: "REJECTED" },
  // SEALING → COMMITTED: a crash after signing; the reconciler finds the account on chain.
  SEALING: { send: "SENT", confirm_commit: "COMMITTED", reject: "REJECTED" },
  SENT: { confirm_commit: "COMMITTED", reject: "REJECTED" },
  COMMITTED: { reveal_due: "REVEAL_DUE" },
  REVEAL_DUE: { confirm_reveal: "REVEALED" },
  REVEALED: { resolve_due: "RESOLVE_DUE" },
  RESOLVE_DUE: { confirm_resolve: "RESOLVED", confirm_unresolvable: "UNRESOLVABLE" },
  RESOLVED: {},
  UNRESOLVABLE: {},
  REJECTED: {},
};

export const TERMINAL_STATES: readonly CallState[] = ["RESOLVED", "UNRESOLVABLE", "REJECTED"];

export class IllegalTransitionError extends Error {
  override name = "IllegalTransitionError";
}

/** Applies one event; throws on any move the table does not list. */
export function transition(from: CallState, event: CallEvent): CallState {
  const to = TABLE[from][event];
  if (to === undefined) throw new IllegalTransitionError(`illegal transition: ${from} --${event}-->`);
  return to;
}

export function allowedEvents(from: CallState): readonly CallEvent[] {
  return Object.keys(TABLE[from]) as CallEvent[];
}

/** On-chain Call status, as the program stores it (or absent). */
export type ChainCallStatus = "absent" | "Committed" | "Revealed" | "Resolved" | "Unresolvable";

/** The furthest local state that chain status `chain` implies. */
function targetOf(chain: ChainCallStatus): CallState | null {
  switch (chain) {
    case "absent": return null;
    case "Committed": return "COMMITTED";
    case "Revealed": return "REVEALED";
    case "Resolved": return "RESOLVED";
    case "Unresolvable": return "UNRESOLVABLE";
  }
}

// Position along the forward path; UNRESOLVABLE ranks with RESOLVED (both follow RESOLVE_DUE).
const RANK: Readonly<Record<CallState, number>> = {
  DRAFT: 0, VERIFIED: 1, SEALING: 2, SENT: 3, COMMITTED: 4, REVEAL_DUE: 5, REVEALED: 6, RESOLVE_DUE: 7, RESOLVED: 8, UNRESOLVABLE: 8, REJECTED: -1,
};
// The one forward event from each non-terminal state on the way to chain truth.
const FORWARD: Partial<Record<CallState, CallEvent>> = {
  DRAFT: "verify", VERIFIED: "seal", SEALING: "confirm_commit", SENT: "confirm_commit", COMMITTED: "reveal_due", REVEAL_DUE: "confirm_reveal", REVEALED: "resolve_due",
};

/**
 * The events that move `local` to what the chain shows (chain is the source of truth). Returns []
 * when local already agrees, or is ahead only within the same chain status (REVEAL_DUE while the
 * chain says Committed; RESOLVE_DUE while it says Revealed), or no account exists yet for a call
 * that was never confirmed. Throws when they cannot be reconciled: local past the chain (local
 * REVEALED, chain Committed: a reveal was recorded that never landed), local terminal and the chain
 * disagreeing, a REJECTED call with an account, or a confirmed call whose account is missing.
 */
export function pathTo(local: CallState, chain: ChainCallStatus): CallEvent[] {
  const target = targetOf(chain);
  if (target === null) {
    if (RANK[local] >= RANK.COMMITTED) throw new IllegalTransitionError(`local ${local} but no account on chain`);
    return [];
  }
  if (local === target) return [];
  if (local === "REJECTED") throw new IllegalTransitionError(`local REJECTED but the chain shows ${chain}`);
  if (local === "RESOLVED" || local === "UNRESOLVABLE") throw new IllegalTransitionError(`local ${local} but the chain shows ${chain}`);
  if ((chain === "Committed" && local === "REVEAL_DUE") || (chain === "Revealed" && local === "RESOLVE_DUE")) return [];
  if (RANK[local] > RANK[target]) throw new IllegalTransitionError(`local ${local} is past chain ${chain}`);
  const path: CallEvent[] = [];
  let s: CallState = local;
  while (s !== target) {
    const e: CallEvent | undefined = s === "RESOLVE_DUE" ? (target === "UNRESOLVABLE" ? "confirm_unresolvable" : "confirm_resolve") : FORWARD[s];
    if (e === undefined) throw new IllegalTransitionError(`cannot move ${local} to chain ${chain}`);
    path.push(e);
    s = transition(s, e);
  }
  return path;
}
