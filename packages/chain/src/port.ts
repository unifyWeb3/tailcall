// The worker's view of the chain: read accounts and chain time, and sign, send and track one
// transaction in separate steps, so the outbox can persist the signed transaction before it is
// sent and recover it after a crash (build prompt section 9). `KitChain` is the RPC implementation;
// tests use an in-memory fake with the same interface.
import {
  appendTransactionMessageInstruction, assertIsTransactionWithBlockhashLifetime, createSolanaRpc, createTransactionMessage,
  getBase64EncodedWireTransaction, getSignatureFromTransaction, pipe, setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash, signTransactionMessageWithSigners,
  type Address, type Base58EncodedBytes, type Base64EncodedWireTransaction, type Instruction, type Signature, type TransactionSigner,
} from "@solana/kit";
import { PROGRAM_ID, programErrorOf, type ProgramErrorName } from "./program.js";

export interface SignedTx {
  readonly sig: string;
  /** base64 wire transaction: resending it can never create a second, different transaction. */
  readonly wire: string;
  /** The transaction cannot land once the block height passes this. */
  readonly lastValidBlockHeight: bigint;
}

export type TxStatus = { readonly state: "none" | "processing" } | { readonly state: "confirmed" } | { readonly state: "failed"; readonly error: string };

/** A send the cluster refused before execution (preflight), with the program error if any. */
export class SendRefusedError extends Error {
  override name = "SendRefusedError";
  constructor(
    message: string,
    readonly programError: ProgramErrorName | undefined,
    readonly accountInUse: boolean,
  ) {
    super(message);
  }
}

export interface ChainPort {
  /** The cluster's genesis hash: the worker checks it names the intended cluster. */
  genesisHash(signal?: AbortSignal): Promise<string>;
  /** Chain time (unix seconds) of the latest confirmed slot. */
  chainTime(signal?: AbortSignal): Promise<bigint>;
  blockHeight(signal?: AbortSignal): Promise<bigint>;
  account(a: Address, signal?: AbortSignal): Promise<Uint8Array | null>;
  /** Every Call account of one agent (program accounts whose `agent` field is `agentPda`). */
  agentCallAccounts(agentPda: Address, signal?: AbortSignal): Promise<Uint8Array[]>;
  sign(feePayer: TransactionSigner, ix: Instruction, signal?: AbortSignal): Promise<SignedTx>;
  /** Throws SendRefusedError on a preflight refusal; other errors are transport errors. */
  send(wire: string, signal?: AbortSignal): Promise<void>;
  status(sig: string, signal?: AbortSignal): Promise<TxStatus>;
}

const json = (e: unknown): string => {
  try {
    return JSON.stringify(e, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
  } catch {
    return "";
  }
};

/** Text of an RPC error, its cause and context (logs), for matching program errors. */
export function errorText(e: unknown): string {
  const c = (e as { cause?: unknown } | null)?.cause;
  return `${String(e)} ${json(e)} ${c ? `${String(c)} ${json(c)}` : ""}`;
}

export class KitChain implements ChainPort {
  private readonly rpc: ReturnType<typeof createSolanaRpc>;
  constructor(url: string) {
    this.rpc = createSolanaRpc(url);
  }

  async genesisHash(signal?: AbortSignal): Promise<string> {
    return this.rpc.getGenesisHash().send(signal ? { abortSignal: signal } : {});
  }

  async chainTime(signal?: AbortSignal): Promise<bigint> {
    const opt = signal ? { abortSignal: signal } : {};
    const slot = await this.rpc.getSlot({ commitment: "confirmed" }).send(opt);
    return BigInt(await this.rpc.getBlockTime(slot).send(opt));
  }

  async blockHeight(signal?: AbortSignal): Promise<bigint> {
    return this.rpc.getBlockHeight({ commitment: "confirmed" }).send(signal ? { abortSignal: signal } : {});
  }

  async account(a: Address, signal?: AbortSignal): Promise<Uint8Array | null> {
    const { value } = await this.rpc.getAccountInfo(a, { encoding: "base64", commitment: "confirmed" }).send(signal ? { abortSignal: signal } : {});
    return value ? Uint8Array.from(Buffer.from(value.data[0], "base64")) : null;
  }

  async agentCallAccounts(agentPda: Address, signal?: AbortSignal): Promise<Uint8Array[]> {
    // The Call layout starts with the 8-byte discriminator, then `agent` (docs/HASHING.md section 10).
    const r = await this.rpc
      .getProgramAccounts(PROGRAM_ID, { encoding: "base64", commitment: "confirmed", filters: [{ memcmp: { offset: 8n, bytes: agentPda as string as Base58EncodedBytes, encoding: "base58" } }] })
      .send(signal ? { abortSignal: signal } : {});
    return r.map((a) => Uint8Array.from(Buffer.from(a.account.data[0], "base64")));
  }

  async sign(feePayer: TransactionSigner, ix: Instruction, signal?: AbortSignal): Promise<SignedTx> {
    const { value: bh } = await this.rpc.getLatestBlockhash({ commitment: "confirmed" }).send(signal ? { abortSignal: signal } : {});
    const msg = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(feePayer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(bh, m),
      (m) => appendTransactionMessageInstruction(ix, m),
    );
    const tx = await signTransactionMessageWithSigners(msg);
    assertIsTransactionWithBlockhashLifetime(tx);
    return { sig: getSignatureFromTransaction(tx), wire: getBase64EncodedWireTransaction(tx), lastValidBlockHeight: bh.lastValidBlockHeight };
  }

  async send(wire: string, signal?: AbortSignal): Promise<void> {
    try {
      await this.rpc
        .sendTransaction(wire as Base64EncodedWireTransaction, { encoding: "base64", preflightCommitment: "confirmed", maxRetries: 0n })
        .send(signal ? { abortSignal: signal } : {});
    } catch (e) {
      const text = errorText(e);
      // A preflight refusal names the simulation failure; everything else is transport.
      if (/simulation failed|SendTransactionPreflightFailure|custom program error|"Custom"|already in use|AlreadyProcessed|already been processed/i.test(text)) {
        if (/AlreadyProcessed|already been processed/i.test(text)) return; // the same signature is already in: not a refusal
        throw new SendRefusedError("preflight refused the transaction", programErrorOf(text), /already in use/.test(text));
      }
      throw e;
    }
  }

  async status(sig: string, signal?: AbortSignal): Promise<TxStatus> {
    const { value } = await this.rpc.getSignatureStatuses([sig as Signature], { searchTransactionHistory: true }).send(signal ? { abortSignal: signal } : {});
    const s = value[0];
    if (!s) return { state: "none" };
    if (s.err) return { state: "failed", error: json(s.err) };
    return s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized" ? { state: "confirmed" } : { state: "processing" };
  }
}
