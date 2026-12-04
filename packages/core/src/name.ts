// Single source for the product name and every hash domain tag, so a rename is one edit
// and a domain tag can never drift between the program, the worker and the verifier.
export const PROJECT_NAME = "tailcall";

export const DOMAIN = {
  commit: `${PROJECT_NAME}/v1/commit`,
  callId: `${PROJECT_NAME}/v1/call-id`,
} as const;

/** HKDF `info` labels for the sub-keys derived from LEDGER_KEY (docs/HASHING.md section 7). */
export const KEY_LABEL = {
  salt: `${PROJECT_NAME}/v1/key/salt`,
  encryption: `${PROJECT_NAME}/v1/key/encryption`,
  cacheName: `${PROJECT_NAME}/v1/key/cache-name`,
} as const;

/** HMAC message for the LEDGER_KEY fingerprint stored in ledger/key-fingerprint.json. */
export const KEY_ID_LABEL = `${PROJECT_NAME}/keyid/v1`;
