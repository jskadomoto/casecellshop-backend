import { DomainError, err, ok, type Result } from "./errors.js";

export type OrderStatus = "PENDING" | "PROCESSING" | "CONFIRMED" | "FAILED";

export type OrderLine = { sku: string; qty: number; unitPriceCents: number };

export type Order = {
  id: string;
  customerId: string;
  lines: OrderLine[];
  status: OrderStatus;
  totalCents: number;
  attempts: number;
  failureReason?: string;
  createdAtMs: number;
  updatedAtMs: number;
};

export const ALLOWED_TRANSITIONS: Readonly<
  Record<OrderStatus, readonly OrderStatus[]>
> = {
  PENDING: ["PROCESSING"],
  PROCESSING: ["CONFIRMED", "FAILED"],
  CONFIRMED: [],
  FAILED: [],
};

export function createOrder(
  input: { id: string; customerId: string; lines: OrderLine[] },
  nowMs: number,
): Order {
  return {
    id: input.id,
    customerId: input.customerId,
    lines: input.lines,
    status: "PENDING",
    totalCents: input.lines.reduce(
      (sum, l) => sum + l.qty * l.unitPriceCents,
      0,
    ),
    attempts: 0,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
  };
}

export function transitionOrder(
  order: Order,
  to: OrderStatus,
  nowMs: number,
  failureReason?: string,
): Result<Order> {
  if (!ALLOWED_TRANSITIONS[order.status].includes(to)) {
    return err(
      new DomainError("INVALID_STATUS_TRANSITION", {
        from: order.status,
        to,
        orderId: order.id,
      }),
    );
  }
  return ok({
    ...order,
    status: to,
    updatedAtMs: nowMs,
    ...(failureReason === undefined ? {} : { failureReason }),
  });
}
