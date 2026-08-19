export type DomainErrorCode =
  | "UNKNOWN_SKU"
  | "INSUFFICIENT_STOCK"
  | "INVALID_STATUS_TRANSITION"
  | "RESERVATION_NOT_HELD";

export class DomainError extends Error {
  readonly code: DomainErrorCode;
  readonly meta: Record<string, unknown>;

  constructor(code: DomainErrorCode, meta: Record<string, unknown> = {}) {
    super(code);
    this.name = "DomainError";
    this.code = code;
    this.meta = meta;
  }
}

export type Result<T, E = DomainError> =
  | { ok: true; value: T }
  | { ok: false; error: E };

export function ok<T>(value: T): Result<T, never> {
  return { ok: true, value };
}

export function err<E>(error: E): Result<never, E> {
  return { ok: false, error };
}
