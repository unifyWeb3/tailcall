// Seal one call for the chain: canonical bytes, call_id, salt and commitment (docs/HASHING.md
// sections 3-6), from @tailcall/core. The agent key inside call_id and the commitment is the
// agent's signing key (Agent.authority on chain).
import { getAddressEncoder, type Address } from "@solana/kit";
import { canonicalCallBytes, commitment, deriveCallId, deriveSalt, type SealedCall } from "@tailcall/core";

export interface Sealed {
  readonly callId: bigint;
  readonly callBytes: Uint8Array;
  readonly salt: Uint8Array;
  readonly commitment: Uint8Array;
}

export function seal(agentAuthority: Address, call: SealedCall, saltKey: Uint8Array): Sealed {
  const agent = new Uint8Array(getAddressEncoder().encode(agentAuthority));
  const callId = deriveCallId(agent, call.pool, call.ruleId, call.t0);
  const salt = deriveSalt(saltKey, callId);
  return { callId, callBytes: canonicalCallBytes(call), salt, commitment: commitment(agent, callId, call, salt) };
}
