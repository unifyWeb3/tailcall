// Typed failures. Messages never contain a secret: callers pass endpoint templates, never URLs
// with credentials, and keys travel only in headers.

export class DataError extends Error {
  override name = "DataError";
}

export class HttpStatusError extends DataError {
  override name = "HttpStatusError";
  constructor(
    readonly status: number,
    readonly endpoint: string,
  ) {
    super(`HTTP ${status} from ${endpoint}`);
  }
}

export class TransportError extends DataError {
  override name = "TransportError";
  constructor(
    readonly endpoint: string,
    readonly kind: "timeout" | "aborted" | "network",
  ) {
    super(`${kind} calling ${endpoint}`);
  }
}

export class CircuitOpenError extends DataError {
  override name = "CircuitOpenError";
}

export class BudgetExceededError extends DataError {
  override name = "BudgetExceededError";
}

/** Projected monthly credit headroom is below the floor: the agent abstains and waits. */
export class CreditHeadroomError extends DataError {
  override name = "CreditHeadroomError";
}

export class ProviderDisabledError extends DataError {
  override name = "ProviderDisabledError";
}

export class ReplayMissError extends DataError {
  override name = "ReplayMissError";
}

/** An endpoint outside the allowlist: Solana on-chain endpoints and /key only (README, Data and terms). */
export class EndpointNotAllowedError extends DataError {
  override name = "EndpointNotAllowedError";
}

export class SecretInRequestError extends DataError {
  override name = "SecretInRequestError";
}

export class EvidenceIntegrityError extends DataError {
  override name = "EvidenceIntegrityError";
}
