// Sub-keys of LEDGER_KEY (ruling 2026-12-04): one master secret, never used directly.
// HKDF-SHA256 (RFC 5869) with an empty salt and a distinct `info` label per purpose, so the salt
// derivation, the at-rest encryption and the cache file naming never share a key.
import { hkdf } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 as nobleSha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { u64le } from "./commitment.js";
import { utf8 } from "./hash.js";
import { KEY_ID_LABEL, KEY_LABEL } from "./name.js";

export class KeyError extends Error {
  override name = "KeyError";
}

export interface SubKeys {
  readonly salt: Uint8Array;
  readonly encryption: Uint8Array;
  readonly cacheName: Uint8Array;
}

/** Parses LEDGER_KEY (64 lowercase or uppercase hex chars). Fails loudly; never echoes the value. */
export function parseLedgerKey(hex: string | undefined): Uint8Array {
  if (hex === undefined || !/^[0-9a-fA-F]{64}$/.test(hex)) throw new KeyError("LEDGER_KEY must be 64 hex characters (32 bytes)");
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function deriveSubKeys(ledgerKey: Uint8Array): SubKeys {
  if (ledgerKey.length !== 32) throw new KeyError("ledger key must be 32 bytes");
  const derive = (label: string): Uint8Array => hkdf(nobleSha256, ledgerKey, undefined, utf8(label), 32);
  return { salt: derive(KEY_LABEL.salt), encryption: derive(KEY_LABEL.encryption), cacheName: derive(KEY_LABEL.cacheName) };
}

/** salt = HMAC-SHA256(salt_key, call_id as u64 LE). Deterministic, so salts need no storage. */
export function deriveSalt(saltKey: Uint8Array, callId: bigint): Uint8Array {
  return hmac(nobleSha256, saltKey, u64le(callId));
}

/** Private cache file name: HMAC-SHA256(cache_name_key, body bytes), hex. Never a bare hash of the body. */
export function cacheName(cacheNameKey: Uint8Array, body: Uint8Array): string {
  return bytesToHex(hmac(nobleSha256, cacheNameKey, body));
}

/**
 * First 4 bytes of HMAC-SHA256(LEDGER_KEY, "tailcall/keyid/v1"), hex. Published in
 * ledger/key-fingerprint.json so a tick started with a different LEDGER_KEY refuses to run
 * instead of stranding open calls whose salts it cannot rederive. 32 bits say nothing useful
 * about the key.
 */
export function keyFingerprint(ledgerKey: Uint8Array): string {
  if (ledgerKey.length !== 32) throw new KeyError("ledger key must be 32 bytes");
  return bytesToHex(hmac(nobleSha256, ledgerKey, utf8(KEY_ID_LABEL)).slice(0, 4));
}

export function assertKeyFingerprint(ledgerKey: Uint8Array, stored: string): void {
  if (!/^[0-9a-f]{8}$/.test(stored)) throw new KeyError("stored key fingerprint must be 8 lowercase hex chars");
  if (keyFingerprint(ledgerKey) !== stored) {
    throw new KeyError("LEDGER_KEY does not match ledger/key-fingerprint.json; refusing to run (open calls would be stranded)");
  }
}
