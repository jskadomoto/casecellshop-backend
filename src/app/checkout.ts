import { createHash, randomUUID } from "node:crypto";
import type { Clock } from "../domain/clock.js";
import {
  createOrder,
  type OrderLine,
  type OrderStatus,
} from "../domain/order.js";
import {
  createReservation,
  RESERVATION_TTL_MS,
} from "../domain/reservation.js";
import { sellable, tryReserve } from "../domain/stock.js";
import type { Stores } from "../store/index.js";

export type CheckoutItem = { sku: string; qty: number };

export type CheckoutInput = {
  customerId: string;
  items: CheckoutItem[];
  idempotencyKey: string;
  correlationId: string;
};

export type CheckoutOutcome =
  | { kind: "ACCEPTED"; orderId: string; status: OrderStatus }
  | { kind: "REPLAY"; orderId: string; status: OrderStatus }
  | { kind: "PAYLOAD_MISMATCH" }
  | { kind: "DUPLICATE_SKU"; sku: string }
  | { kind: "UNKNOWN_SKU"; sku: string }
  | { kind: "NO_STOCK"; sku: string; available: number };

export function fingerprint(input: CheckoutInput): string {
  const normalized = [...input.items]
    .map((i) => `${i.sku}:${i.qty}`)
    .sort()
    .join("|");
  return createHash("sha256")
    .update(`${input.customerId}|${normalized}`)
    .digest("hex");
}

export type CheckoutDeps = { stores: Stores; clock: Clock };

export function checkout(
  deps: CheckoutDeps,
  input: CheckoutInput,
): CheckoutOutcome {
  const { stores, clock } = deps;
  const nowMs = clock.nowMs();
  const hash = fingerprint(input);

  const seen = stores.idempotency.get(input.idempotencyKey, input.customerId);
  if (seen !== undefined) {
    return seen.payloadHash === hash
      ? { kind: "REPLAY", orderId: seen.orderId, status: seen.status }
      : { kind: "PAYLOAD_MISMATCH" };
  }

  // Duplicata é payload malformado do cliente, não pedido de soma implícita,
  // e é rejeitada antes de qualquer validação ou mutação. O agregado por sku é
  // o que a validação checa E o que a mutação reserva: os dois loops leem a
  // mesma quantidade, então o all-or-nothing não depende do check de duplicata.
  const qtyBySku = new Map<string, number>();
  for (const item of input.items) {
    if (qtyBySku.has(item.sku)) {
      return { kind: "DUPLICATE_SKU", sku: item.sku };
    }
    qtyBySku.set(item.sku, item.qty);
  }

  const lines: OrderLine[] = [];
  for (const [sku, qty] of qtyBySku) {
    const level = stores.stock.get(sku);
    if (level === undefined) return { kind: "UNKNOWN_SKU", sku };
    if (sellable(level) < qty) {
      return { kind: "NO_STOCK", sku, available: sellable(level) };
    }
    lines.push({ sku, qty, unitPriceCents: level.unitPriceCents });
  }

  for (const line of lines) {
    const level = stores.stock.get(line.sku);
    /* c8 ignore next -- inalcançável: a seção crítica é síncrona e o sku foi resolvido no loop de validação; é o espelho defensivo do WHERE do UPDATE condicional */
    if (level === undefined) return { kind: "UNKNOWN_SKU", sku: line.sku };
    const reserved = tryReserve(level, line.qty);
    /* c8 ignore next 2 -- inalcançável após dedup e agregação: a mutação reserva exatamente o agregado que a validação checou, na mesma seção síncrona; é o espelho defensivo do decremento condicional */
    if (!reserved.ok)
      return { kind: "NO_STOCK", sku: line.sku, available: sellable(level) };
    stores.stock.put(reserved.value);
  }

  const order = createOrder(
    { id: randomUUID(), customerId: input.customerId, lines },
    nowMs,
  );
  stores.orders.put(order);

  stores.reservations.put(
    createReservation(
      {
        id: randomUUID(),
        orderId: order.id,
        lines: lines.map((l) => ({ sku: l.sku, qty: l.qty })),
      },
      nowMs,
      RESERVATION_TTL_MS,
    ),
  );

  stores.outbox.append({
    eventId: randomUUID(),
    type: "order.placed.v1",
    orderId: order.id,
    correlationId: input.correlationId,
    occurredAtMs: nowMs,
  });

  // Só grava a chave no sucesso: falha de negócio não pode queimar a
  // Idempotency-Key e bloquear retry legítimo do cliente por 24h.
  stores.idempotency.put({
    key: input.idempotencyKey,
    customerId: input.customerId,
    payloadHash: hash,
    orderId: order.id,
    status: order.status,
    createdAtMs: nowMs,
  });

  return { kind: "ACCEPTED", orderId: order.id, status: order.status };
}
