import { DomainError, err, ok, type Result } from "./errors.js";

export type ReservationStatus = "HELD" | "CONFIRMED" | "RELEASED";

export type ReservationLine = { sku: string; qty: number };

export type Reservation = {
  id: string;
  orderId: string;
  lines: ReservationLine[];
  status: ReservationStatus;
  heldAtMs: number;
  expiresAtMs: number;
  releasedReason?: string;
};

export const RESERVATION_TTL_MS = 15 * 60 * 1000;

export function createReservation(
  input: { id: string; orderId: string; lines: ReservationLine[] },
  nowMs: number,
  ttlMs: number = RESERVATION_TTL_MS,
): Reservation {
  return {
    id: input.id,
    orderId: input.orderId,
    lines: input.lines,
    status: "HELD",
    heldAtMs: nowMs,
    expiresAtMs: nowMs + ttlMs,
  };
}

export function isExpired(reservation: Reservation, nowMs: number): boolean {
  return reservation.status === "HELD" && reservation.expiresAtMs <= nowMs;
}

export function confirmReservation(
  reservation: Reservation,
): Result<Reservation> {
  if (reservation.status !== "HELD") {
    return err(
      new DomainError("RESERVATION_NOT_HELD", { status: reservation.status }),
    );
  }
  return ok({ ...reservation, status: "CONFIRMED" });
}

export function releaseReservation(
  reservation: Reservation,
  reason: string,
): Result<Reservation> {
  if (reservation.status !== "HELD") {
    return err(
      new DomainError("RESERVATION_NOT_HELD", { status: reservation.status }),
    );
  }
  return ok({ ...reservation, status: "RELEASED", releasedReason: reason });
}
