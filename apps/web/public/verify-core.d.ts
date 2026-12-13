export declare const PROGRAM_ID: string;

export interface VerifyOptions {
  /** Current time in epoch milliseconds. Defaults to Date.now(). */
  now?: number;
}

export interface VerifyReport {
  kind: "pool_check" | "price_check" | "unknown";
  failures: string[];
  warnings: string[];
}

/**
 * Recompute a Tailcall guardrail receipt or trade price receipt from its own fields.
 * `sha256Hex` takes a string and returns (a promise of) lowercase hex.
 */
export declare function verifyReceipt(
  receipt: unknown,
  sha256Hex: (text: string) => string | Promise<string>,
  options?: VerifyOptions,
): Promise<VerifyReport>;
