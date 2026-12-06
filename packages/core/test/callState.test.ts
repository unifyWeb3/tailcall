import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { allowedEvents, CALL_EVENTS, CALL_STATES, IllegalTransitionError, pathTo, TERMINAL_STATES, transition, type CallState, type ChainCallStatus } from "../src/index.js";

const CHAIN: readonly ChainCallStatus[] = ["absent", "Committed", "Revealed", "Resolved", "Unresolvable"];

describe("call state machine (section 9: one function owns transitions)", () => {
  it("property: every event sequence from DRAFT either follows the table or throws, and never leaves the state set", () => {
    fc.assert(
      fc.property(fc.array(fc.constantFrom(...CALL_EVENTS), { maxLength: 40 }), (events) => {
        let s: CallState = "DRAFT";
        for (const e of events) {
          const legal = allowedEvents(s).includes(e);
          if (legal) {
            s = transition(s, e);
            expect(CALL_STATES).toContain(s);
          } else {
            expect(() => transition(s, e)).toThrow(IllegalTransitionError);
          }
        }
      }),
      { numRuns: 2000 },
    );
  });

  it("every state is reachable from DRAFT; terminal states have no way out; nothing leaves REJECTED", () => {
    const seen = new Set<CallState>(["DRAFT"]);
    const queue: CallState[] = ["DRAFT"];
    while (queue.length) {
      const s = queue.shift() as CallState;
      for (const e of allowedEvents(s)) {
        const t = transition(s, e);
        if (!seen.has(t)) { seen.add(t); queue.push(t); }
      }
    }
    expect([...seen].sort()).toEqual([...CALL_STATES].sort());
    for (const t of TERMINAL_STATES) expect(allowedEvents(t)).toEqual([]);
    // No path back: a committed call can never be rejected, a resolved one never reopened.
    expect(() => transition("COMMITTED", "reject")).toThrow(IllegalTransitionError);
    expect(() => transition("REVEALED", "confirm_commit")).toThrow(IllegalTransitionError);
  });

  it("property: reconciling to chain truth uses only legal transitions and lands on the chain's state", () => {
    const target: Record<ChainCallStatus, CallState | null> = { absent: null, Committed: "COMMITTED", Revealed: "REVEALED", Resolved: "RESOLVED", Unresolvable: "UNRESOLVABLE" };
    fc.assert(
      fc.property(fc.constantFrom(...CALL_STATES), fc.constantFrom(...CHAIN), (local, chain) => {
        let path: string[];
        try {
          path = pathTo(local, chain);
        } catch (e) {
          expect(e).toBeInstanceOf(IllegalTransitionError);
          return;
        }
        let s = local;
        for (const e of path) s = transition(s, e as never);
        const t = target[chain];
        if (t === null) expect(s).toBe(local);
        else if (path.length === 0) expect([t, chain === "Committed" ? "REVEAL_DUE" : t, chain === "Revealed" ? "RESOLVE_DUE" : t]).toContain(s);
        else expect(s).toBe(t);
      }),
      { numRuns: 500 },
    );
  });

  it("reconciler cases: crash after signing, lost reveal confirmation, impossible states", () => {
    expect(pathTo("SEALING", "Committed")).toEqual(["confirm_commit"]);
    expect(pathTo("SENT", "Revealed")).toEqual(["confirm_commit", "reveal_due", "confirm_reveal"]);
    expect(pathTo("REVEAL_DUE", "Committed")).toEqual([]);
    expect(pathTo("SENT", "absent")).toEqual([]);
    expect(pathTo("REVEALED", "Unresolvable")).toEqual(["resolve_due", "confirm_unresolvable"]);
    expect(() => pathTo("REVEALED", "Committed")).toThrow("past");
    expect(() => pathTo("COMMITTED", "absent")).toThrow("no account on chain");
    expect(() => pathTo("REJECTED", "Committed")).toThrow("REJECTED");
  });
});
