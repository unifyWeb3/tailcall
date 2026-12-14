// The sealed-record summary behind the MCP tool get_record. The RPC read itself is exercised live;
// these pin the counting and the skill formula against synthetic Call accounts.
import type { CallAccount } from "@tailcall/chain";
import { describe, expect, it } from "vitest";
import { summarise } from "../src/record.js";

const AGENT = "11111111111111111111111111111111" as unknown as CallAccount["agent"];
const EMPTY = new Uint8Array(32);

const call = (over: Partial<CallAccount>): CallAccount => ({
  agent: AGENT,
  callId: 0n,
  commitment: EMPTY,
  evidenceRoot: EMPTY,
  evidenceCount: 0,
  ruleId: 1, // the program's id for LP_HOLD_1H
  t0: 0n,
  horizonTs: 0n,
  committedTs: 0n,
  committedSlot: 0n,
  status: "Committed",
  pBps: 5000,
  outcome: null,
  resolutionEvidenceHash: EMPTY,
  reasonCode: 0,
  revealedTs: 0n,
  finalTs: 0n,
  ...over,
});

describe("sealed record summary", () => {
  it("counts statuses and scores the resolved calls against the running base rate", () => {
    const calls = [
      call({}),
      call({ callId: 1n }),
      call({ callId: 2n, status: "Revealed" }),
      call({ callId: 3n, status: "Resolved", pBps: 7000, outcome: true, finalTs: 150n, t0: 100n }),
      call({ callId: 4n, status: "Resolved", pBps: 4000, outcome: false, finalTs: 250n, t0: 200n }),
      call({ callId: 5n, status: "Unresolvable" }),
    ];
    const s = summarise(calls, true, new Date("2026-12-14T00:00:00.000Z"));

    expect(s.sealed).toBe(6);
    expect(s.revealed).toBe(4); // Revealed + Resolved + Unresolvable
    expect(s.resolved).toBe(2);
    expect(s.unresolvable).toBe(1);
    expect(s.pending).toBe(3); // two Committed + one Revealed
    expect(s.right).toBe(2);
    expect(s.wrong).toBe(0);
    expect(s.skill.resolved).toBe(2);
    expect(s.skill.meanBrier).toBe(0.125);
    expect(s.skill.bss).toBe(0.8);
    expect(s.byRule["LP_HOLD_1H"]).toEqual({ resolved: 2, yes: 1, meanPct: 55 });
    expect(s.byRule["NO_CRASH_1H"]).toEqual({ resolved: 0, yes: 0, meanPct: null });
    expect(s.programId).toBe("3E23jTQeZ413qSB6K8nnGfFYDPiii7bN2H6ekQTgcfKB");
    expect(s.network).toBe("solana-devnet");
    expect(s.upgradeAuthorityRevoked).toBe(true);
  });

  it("does not count a 50/50 call as right or wrong, and passes an unknown authority through", () => {
    const s = summarise(
      [call({ status: "Resolved", pBps: 5000, outcome: true, finalTs: 10n, t0: 5n })],
      null,
      new Date("2026-12-14T01:02:03.000Z"),
    );
    expect(s.right).toBe(0);
    expect(s.wrong).toBe(0);
    expect(s.skill.resolved).toBe(1);
    expect(s.skill.bss).toBe(0);
    expect(s.upgradeAuthorityRevoked).toBeNull();
    expect(s.asOf).toBe("2026-12-14T01:02:03.000Z");
  });
});
