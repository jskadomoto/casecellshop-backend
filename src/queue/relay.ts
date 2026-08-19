import type { Stores } from "../store/index.js";
import type { Queue } from "./index.js";

export const RELAY_BATCH_LIMIT = 50;

// O relay separa a gravação da publicação: o evento já está durável no outbox
// quando o checkout responde 202, então nem pedido sem mensagem nem mensagem
// fantasma são possíveis.
export function relayOutbox(stores: Stores, queue: Queue, nowMs: number): number {
  const events = stores.outbox.unpublished(RELAY_BATCH_LIMIT);
  for (const event of events) {
    // Publica ANTES de marcar. Se marcasse primeiro e o publish falhasse, o
    // evento se perderia para sempre. Nesta ordem o pior caso é publicar duas
    // vezes, e o worker deduplica por eventId.
    queue.publish({
      eventId: event.eventId,
      type: event.type,
      orderId: event.orderId,
      correlationId: event.correlationId,
      occurredAtMs: event.occurredAtMs,
      attempt: 1,
    });
    stores.outbox.markPublished(event.eventId, nowMs);
  }
  return events.length;
}
