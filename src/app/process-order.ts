import type { Clock } from "../domain/clock.js";
import type { Result } from "../domain/errors.js";
import { transitionOrder, type Order } from "../domain/order.js";
import {
  confirmReservation,
  releaseReservation,
  RESERVATION_TTL_MS,
  type Reservation,
} from "../domain/reservation.js";
import { releaseReserved } from "../domain/stock.js";
import type { ErpFailure, ErpInvoice } from "../erp/fake-erp-client.js";
import type { DeadLetterQueue, QueueEnvelope } from "../queue/index.js";
import type { Stores } from "../store/index.js";

export const MAX_ATTEMPTS = 3;

// Orçamento total de retry DERIVADO do TTL da reserva, e abaixo dele (metade):
// o sweeper nunca pode liberar estoque de pedido ainda em faturamento.
export const RETRY_BUDGET_MS = RESERVATION_TTL_MS / 2;

// Derivação: as re-entregas fazem backoff exponencial d + 2d + 4d + ... e a
// soma para MAX_ATTEMPTS - 1 re-entregas é (2^(MAX_ATTEMPTS-1) - 1) * d, que
// deve caber no orçamento inteiro. O Math.max protege o denominador: com
// MAX_ATTEMPTS = 1 não há re-entrega e a divisão daria zero.
const BACKOFF_BASE_MS = Math.floor(
  RETRY_BUDGET_MS / Math.max(1, 2 ** (MAX_ATTEMPTS - 1) - 1),
);

export function backoffDelayMs(attempt: number): number {
  return BACKOFF_BASE_MS * 2 ** (attempt - 1);
}

export type WorkerLog = {
  info: (fields: Record<string, unknown>, msg: string) => void;
  warn: (fields: Record<string, unknown>, msg: string) => void;
  error: (fields: Record<string, unknown>, msg: string) => void;
};

export type ProcessOrderMetrics = {
  erpCalls: { inc: (labels: { outcome: string }) => void };
  ordersProcessed: { inc: (labels: { result: string }) => void };
};

export type ProcessOrderDeps = {
  stores: Stores;
  clock: Clock;
  erp: { invoice: (order: Order) => Promise<Result<ErpInvoice, ErpFailure>> };
  requeue: (envelope: QueueEnvelope, notBeforeMs: number) => void;
  dlq: DeadLetterQueue;
  log: WorkerLog;
  metrics: ProcessOrderMetrics;
};

export type ProcessOrderResult =
  | { kind: "CONFIRMED"; orderId: string }
  | { kind: "RETRY_SCHEDULED"; attempt: number; nextAttemptAtMs: number }
  | { kind: "FAILED"; reason: string }
  | { kind: "CONFLICT"; reason: string }
  | { kind: "STALE"; reason: string }
  | { kind: "DUPLICATE" };

export function createOrderProcessor(deps: ProcessOrderDeps): {
  handle: (envelope: QueueEnvelope) => Promise<ProcessOrderResult>;
} {
  const { stores, clock, erp, requeue, dlq, log, metrics } = deps;

  // Dedup por evento E tentativa: a fila é ao menos uma vez, então a MESMA
  // entrega pode repetir; o retry agendado (attempt+1) é entrega nova legítima.
  // O Set cresce sem limite (até MAX_ATTEMPTS entradas por pedido, para
  // sempre): em produção isso seria uma tabela com TTL ou um cache com limite;
  // num processo de vida curta como este PoC, o crescimento é irrelevante.
  const seen = new Set<string>();

  function record(result: ProcessOrderResult): ProcessOrderResult {
    metrics.ordersProcessed.inc({ result: result.kind.toLowerCase() });
    return result;
  }

  // Desfecho da reserva nos dois finais: CONFIRMED e RELEASED mexem SÓ em
  // reserved. onHand é do ERP; a próxima sincronização o sobrescreveria e a
  // venda seria contada duas vezes.
  function settleReservation(
    order: Order,
    settle: (reservation: Reservation) => Result<Reservation>,
  ): void {
    const reservation = stores.reservations.getByOrder(order.id);
    /* c8 ignore next -- inalcançável: todo pedido de checkout nasce com reserva na mesma seção síncrona; guarda defensiva */
    if (reservation === undefined) return;
    const settled = settle(reservation);
    /* c8 ignore next -- inalcançável: só assenta a reserva quem venceu a transição do pedido, então ela ainda está HELD; guarda defensiva */
    if (!settled.ok) return;
    stores.reservations.put(settled.value);
    for (const line of settled.value.lines) {
      const level = stores.stock.get(line.sku);
      /* c8 ignore next -- inalcançável: sku reservado existe no estoque; guarda defensiva */
      if (level === undefined) continue;
      stores.stock.put(releaseReserved(level, line.qty));
    }
  }

  function confirmOrder(envelope: QueueEnvelope, orderId: string): ProcessOrderResult {
    const nowMs = clock.nowMs();
    // Relê o pedido: houve um await no faturamento, e outro ator (o sweeper,
    // na fatia futura) pode ter transicionado o pedido nesse meio-tempo.
    const order = stores.orders.get(orderId);
    /* c8 ignore next -- inalcançável: o store de pedidos não tem remoção; guarda defensiva */
    if (order === undefined) return { kind: "CONFLICT", reason: "order vanished mid-flight" };
    const confirmed = transitionOrder(order, "CONFIRMED", nowMs);
    if (!confirmed.ok) {
      log.error(
        {
          orderId,
          eventId: envelope.eventId,
          correlationId: envelope.correlationId,
          code: confirmed.error.code,
          from: order.status,
        },
        "order left PROCESSING mid-flight; skipping stock settle",
      );
      return { kind: "CONFLICT", reason: confirmed.error.code };
    }
    stores.orders.put(confirmed.value);
    settleReservation(confirmed.value, confirmReservation);
    log.info(
      {
        orderId,
        eventId: envelope.eventId,
        correlationId: envelope.correlationId,
        attempts: confirmed.value.attempts,
      },
      "order confirmed",
    );
    return { kind: "CONFIRMED", orderId };
  }

  function failDefinitively(
    envelope: QueueEnvelope,
    orderId: string,
    reason: string,
  ): ProcessOrderResult {
    const nowMs = clock.nowMs();
    const order = stores.orders.get(orderId);
    /* c8 ignore next -- inalcançável: o store de pedidos não tem remoção; guarda defensiva */
    if (order === undefined) return { kind: "CONFLICT", reason: "order vanished mid-flight" };
    const failed = transitionOrder(order, "FAILED", nowMs, reason);
    if (!failed.ok) {
      log.error(
        {
          orderId,
          eventId: envelope.eventId,
          correlationId: envelope.correlationId,
          code: failed.error.code,
          from: order.status,
        },
        "order left PROCESSING mid-flight; skipping compensation",
      );
      return { kind: "CONFLICT", reason: failed.error.code };
    }
    stores.orders.put(failed.value);
    // Falha definitiva compensa: reserva RELEASED e estoque devolvido.
    settleReservation(failed.value, (reservation) => releaseReservation(reservation, reason));
    dlq.push({ envelope, reason, deadAtMs: nowMs });
    log.error(
      {
        orderId,
        eventId: envelope.eventId,
        correlationId: envelope.correlationId,
        attempt: envelope.attempt,
        reason,
      },
      "order failed definitively",
    );
    return { kind: "FAILED", reason };
  }

  async function handle(envelope: QueueEnvelope): Promise<ProcessOrderResult> {
    const dedupKey = `${envelope.eventId}:${envelope.attempt}`;
    if (seen.has(dedupKey)) {
      log.info(
        {
          eventId: envelope.eventId,
          attempt: envelope.attempt,
          correlationId: envelope.correlationId,
        },
        "duplicate delivery ignored",
      );
      return record({ kind: "DUPLICATE" });
    }
    seen.add(dedupKey);

    const nowMs = clock.nowMs();
    const order = stores.orders.get(envelope.orderId);
    if (order === undefined) {
      const reason = `order ${envelope.orderId} not found for event ${envelope.eventId}`;
      dlq.push({ envelope, reason, deadAtMs: nowMs });
      log.error(
        {
          orderId: envelope.orderId,
          eventId: envelope.eventId,
          correlationId: envelope.correlationId,
        },
        "event without order sent to dlq",
      );
      return record({ kind: "FAILED", reason });
    }

    // A primeira entrega reivindica o pedido; entrega stale de pedido que já
    // saiu de PENDING é rejeitada pela tabela de transição do domínio.
    let current = order;
    if (envelope.attempt === 1) {
      const claimed = transitionOrder(order, "PROCESSING", nowMs);
      if (!claimed.ok) {
        log.warn(
          {
            orderId: order.id,
            eventId: envelope.eventId,
            correlationId: envelope.correlationId,
            code: claimed.error.code,
            from: order.status,
          },
          "stale delivery rejected by domain transition table",
        );
        return record({ kind: "STALE", reason: claimed.error.code });
      }
      current = claimed.value;
      stores.orders.put(current);
    }

    // Gasta a tentativa antes de chamar: attempts é do pedido, attempt é da entrega.
    current = { ...current, attempts: current.attempts + 1, updatedAtMs: nowMs };
    stores.orders.put(current);

    const invoiced = await erp.invoice(current);

    if (invoiced.ok) {
      metrics.erpCalls.inc({ outcome: "success" });
      return record(confirmOrder(envelope, current.id));
    }

    if (invoiced.error.kind === "TRANSIENT") {
      metrics.erpCalls.inc({ outcome: "transient_error" });
      if (envelope.attempt < MAX_ATTEMPTS) {
        const nextAttemptAtMs = clock.nowMs() + backoffDelayMs(envelope.attempt);
        requeue({ ...envelope, attempt: envelope.attempt + 1 }, nextAttemptAtMs);
        log.warn(
          {
            orderId: current.id,
            eventId: envelope.eventId,
            correlationId: envelope.correlationId,
            attempt: envelope.attempt,
            nextAttemptAtMs,
          },
          "transient erp failure, retry scheduled",
        );
        return record({
          kind: "RETRY_SCHEDULED",
          attempt: envelope.attempt + 1,
          nextAttemptAtMs,
        });
      }
      return record(
        failDefinitively(
          envelope,
          current.id,
          `retries exhausted after ${MAX_ATTEMPTS} attempts: ${invoiced.error.message}`,
        ),
      );
    }

    metrics.erpCalls.inc({ outcome: "permanent_error" });
    // Erro permanente de validação: direto para FAILED, sem gastar tentativa.
    return record(
      failDefinitively(
        envelope,
        current.id,
        `permanent validation error: ${invoiced.error.message}`,
      ),
    );
  }

  return { handle };
}
