// Evidence Merkle tree. Domain separation (0x00 leaf, 0x01 node) so a leaf can never be
// passed off as an inner node. An odd node is promoted unchanged to the next level instead
// of being paired with itself: duplicating the last leaf would let two different leaf lists
// share a root (the CVE-2012-2459 pattern). The leaf count is committed on chain as well.
import { sha256 } from "./hash.js";

const LEAF = new Uint8Array([0x00]);
const NODE = new Uint8Array([0x01]);

export class MerkleError extends Error {
  override name = "MerkleError";
}

export function leafHash(recordBytes: Uint8Array): Uint8Array {
  return sha256(LEAF, recordBytes);
}

export function nodeHash(left: Uint8Array, right: Uint8Array): Uint8Array {
  return sha256(NODE, left, right);
}

function nextLevel(level: Uint8Array[]): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let i = 0; i < level.length; i += 2) {
    const l = level[i]!;
    const r = level[i + 1];
    out.push(r === undefined ? l : nodeHash(l, r));
  }
  return out;
}

export function merkleRoot(leaves: readonly Uint8Array[]): Uint8Array {
  if (leaves.length === 0) throw new MerkleError("empty evidence set has no root");
  let level = [...leaves];
  while (level.length > 1) level = nextLevel(level);
  return level[0]!;
}

export interface ProofStep {
  readonly side: "left" | "right";
  readonly hash: Uint8Array;
}

/** Sibling path from leaf `index` to the root. Promoted levels contribute no step. */
export function merkleProof(leaves: readonly Uint8Array[], index: number): ProofStep[] {
  if (!Number.isInteger(index) || index < 0 || index >= leaves.length) throw new MerkleError(`leaf index ${index} out of range`);
  const steps: ProofStep[] = [];
  let level = [...leaves];
  let i = index;
  while (level.length > 1) {
    const isRight = i % 2 === 1;
    const sib = isRight ? level[i - 1] : level[i + 1];
    if (sib !== undefined) steps.push({ side: isRight ? "left" : "right", hash: sib });
    level = nextLevel(level);
    i = Math.floor(i / 2);
  }
  return steps;
}

export function rootFromProof(leaf: Uint8Array, proof: readonly ProofStep[]): Uint8Array {
  return proof.reduce((acc, s) => (s.side === "left" ? nodeHash(s.hash, acc) : nodeHash(acc, s.hash)), leaf);
}
