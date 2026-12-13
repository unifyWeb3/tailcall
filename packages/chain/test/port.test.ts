// RPC retry classification and backoff (D88): a public endpoint answering 429 mid-tick
// (2026-12-12/13) retries a few times instead of aborting the worker; anything else fails fast.
import { describe, expect, it } from "vitest";
import { isTransientRpcError, withRpcRetry } from "../src/port.js";

const noSleep = async (): Promise<void> => {};

describe("isTransientRpcError", () => {
  it("matches rate limits and transport failures", () => {
    expect(isTransientRpcError(new Error("SolanaError: HTTP error (429): Too Many Requests"))).toBe(true);
    expect(isTransientRpcError(new Error("fetch failed"))).toBe(true);
    expect(isTransientRpcError(new Error("read ECONNRESET"))).toBe(true);
    expect(isTransientRpcError(new Error("503 Service Unavailable"))).toBe(true);
  });

  it("does not match program refusals or unknown errors", () => {
    expect(isTransientRpcError(new Error("simulation failed: custom program error"))).toBe(false);
    expect(isTransientRpcError(new Error("some other failure"))).toBe(false);
  });
});

describe("withRpcRetry", () => {
  it("returns the value after transient failures, backing off between attempts", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const v = await withRpcRetry(async () => {
      calls++;
      if (calls < 3) throw new Error("HTTP error (429): Too Many Requests");
      return "ok";
    }, undefined, async (ms) => { sleeps.push(ms); });
    expect(v).toBe("ok");
    expect(calls).toBe(3);
    expect(sleeps).toEqual([500, 1000]);
  });

  it("fails immediately on a non-transient error", async () => {
    let calls = 0;
    await expect(withRpcRetry(async () => {
      calls++;
      throw new Error("simulation failed");
    }, undefined, noSleep)).rejects.toThrow("simulation failed");
    expect(calls).toBe(1);
  });

  it("stops after 4 attempts and throws the last transient error", async () => {
    let calls = 0;
    await expect(withRpcRetry(async () => {
      calls++;
      throw new Error("HTTP error (429): Too Many Requests");
    }, undefined, noSleep)).rejects.toThrow("429");
    expect(calls).toBe(4);
  });

  it("does not call the function at all when the signal is already aborted", async () => {
    const c = new AbortController();
    c.abort();
    let calls = 0;
    await expect(withRpcRetry(async () => {
      calls++;
      return 1;
    }, c.signal, noSleep)).rejects.toThrow("aborted");
    expect(calls).toBe(0);
  });
});
