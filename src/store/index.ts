import type { Order } from "../domain/order.js";
import type { Reservation } from "../domain/reservation.js";
import type { StockLevel } from "../domain/stock.js";

export type IdempotencyRecord = {
  key: string;
  customerId: string;
  payloadHash: string;
  orderId: string;
  status: Order["status"];
  createdAtMs: number;
};

export type OutboxEvent = {
  eventId: string;
  type: string;
  orderId: string;
  correlationId: string;
  occurredAtMs: number;
  publishedAtMs?: number;
};

export type Stores = {
  stock: {
    get: (sku: string) => StockLevel | undefined;
    put: (level: StockLevel) => void;
    all: () => StockLevel[];
  };
  orders: {
    get: (id: string) => Order | undefined;
    put: (order: Order) => void;
  };
  reservations: {
    getByOrder: (orderId: string) => Reservation | undefined;
    put: (reservation: Reservation) => void;
    heldExpiringBefore: (nowMs: number) => Reservation[];
  };
  idempotency: {
    get: (key: string, customerId: string) => IdempotencyRecord | undefined;
    put: (record: IdempotencyRecord) => void;
  };
  outbox: {
    append: (event: OutboxEvent) => void;
    unpublished: (limit: number) => OutboxEvent[];
    markPublished: (eventId: string, nowMs: number) => void;
  };
};

const SEED_NAMES = [
  "Capa Silicone",
  "Capa Transparente",
  "Capa Anti-impacto",
  "Capa Couro",
  "Capa Magnética",
  "Capa Flip",
  "Capa Slim",
  "Capa Camuflada",
  "Capa Glitter",
  "Capa Carbono",
];

export function seedStock(): StockLevel[] {
  return Array.from({ length: 20 }, (_, i) => ({
    sku: `CAP-${String(i + 1).padStart(4, "0")}`,
    name: `${SEED_NAMES[i % SEED_NAMES.length]} ${i + 1}`,
    unitPriceCents: 2990 + i * 500,
    onHand: (i % 5) + 3,
    safetyStock: i % 3 === 0 ? 1 : 0,
    reserved: 0,
  }));
}

export function createStores(initialStock: StockLevel[] = seedStock()): Stores {
  const stock = new Map(initialStock.map((s) => [s.sku, s]));
  const orders = new Map<string, Order>();
  const reservations = new Map<string, Reservation>();
  const idempotency = new Map<string, IdempotencyRecord>();
  const outbox: OutboxEvent[] = [];

  const idemKey = (key: string, customerId: string): string =>
    `${customerId}::${key}`;

  return {
    stock: {
      get: (sku) => stock.get(sku),
      put: (level) => void stock.set(level.sku, level),
      all: () => [...stock.values()],
    },
    orders: {
      get: (id) => orders.get(id),
      put: (order) => void orders.set(order.id, order),
    },
    reservations: {
      getByOrder: (orderId) => reservations.get(orderId),
      put: (reservation) =>
        void reservations.set(reservation.orderId, reservation),
      heldExpiringBefore: (nowMs) =>
        [...reservations.values()].filter(
          (r) => r.status === "HELD" && r.expiresAtMs <= nowMs,
        ),
    },
    idempotency: {
      get: (key, customerId) => idempotency.get(idemKey(key, customerId)),
      put: (record) =>
        void idempotency.set(idemKey(record.key, record.customerId), record),
    },
    outbox: {
      append: (event) => void outbox.push(event),
      unpublished: (limit) =>
        outbox.filter((e) => e.publishedAtMs === undefined).slice(0, limit),
      markPublished: (eventId, nowMs) => {
        const event = outbox.find((e) => e.eventId === eventId);
        if (event !== undefined) event.publishedAtMs = nowMs;
      },
    },
  };
}
