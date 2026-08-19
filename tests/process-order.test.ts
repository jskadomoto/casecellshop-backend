import { describe, expect, it, vi } from 'vitest'
import { checkout } from '../src/app/checkout.js'
import {
  backoffDelayMs,
  createOrderProcessor,
  MAX_ATTEMPTS,
  RETRY_BUDGET_MS,
} from '../src/app/process-order.js'
import type { Clock } from '../src/domain/clock.js'
import { transitionOrder } from '../src/domain/order.js'
import { RESERVATION_TTL_MS } from '../src/domain/reservation.js'
import { createFakeErpClient } from '../src/erp/fake-erp-client.js'
import type { ErpConfig } from '../src/erp/fake-erp-client.js'
import { createDlq, createQueue } from '../src/queue/index.js'
import type { QueueEnvelope } from '../src/queue/index.js'
import { relayOutbox } from '../src/queue/relay.js'
import { createStores } from '../src/store/index.js'

const instantSleep = async (): Promise<void> => {}

// Tudo com Clock fake e drain manual: nenhum teste deste arquivo espera timer real.
function setup(erpConfig: Partial<ErpConfig> = {}) {
  let now = 1_000_000
  const clock: Clock = { nowMs: () => now }
  const advance = (ms: number): void => {
    now += ms
  }
  const stores = createStores([
    { sku: 'CASE-W', name: 'Capa Worker', unitPriceCents: 1000, onHand: 5, safetyStock: 0, reserved: 0 },
  ])
  const queue = createQueue()
  const dlq = createDlq()
  const erp = createFakeErpClient(erpConfig, () => 0.5, instantSleep)
  let erpCallCount = 0
  const metrics = {
    erpCalls: { inc: vi.fn() },
    ordersProcessed: { inc: vi.fn() },
  }
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const processor = createOrderProcessor({
    stores,
    clock,
    erp: {
      invoice: (order) => {
        erpCallCount += 1
        return erp.invoice(order)
      },
    },
    requeue: queue.publishDelayed,
    dlq,
    log,
    metrics,
  })
  queue.subscribe(async (env) => {
    await processor.handle(env)
  })

  const outcome = checkout(
    { stores, clock },
    {
      customerId: 'customer-1',
      items: [{ sku: 'CASE-W', qty: 2 }],
      idempotencyKey: 'worker-key-000001',
      correlationId: 'corr-worker-0001',
    },
  )
  if (outcome.kind !== 'ACCEPTED') throw new Error('unreachable')

  const envelope = (): QueueEnvelope => {
    const event = stores.outbox.unpublished(1)[0]
    if (event === undefined) throw new Error('no unpublished event')
    return {
      eventId: event.eventId,
      type: event.type,
      orderId: event.orderId,
      correlationId: event.correlationId,
      occurredAtMs: event.occurredAtMs,
      attempt: 1,
    }
  }

  return {
    advance,
    stores,
    queue,
    dlq,
    metrics,
    log,
    processor,
    orderId: outcome.orderId,
    envelope,
    erpCalls: () => erpCallCount,
    now: () => now,
  }
}

describe('retry budget', () => {
  it('the whole backoff schedule fits under the reservation ttl, derived from it', () => {
    expect(backoffDelayMs(1) + backoffDelayMs(2)).toBeLessThanOrEqual(RETRY_BUDGET_MS)
    expect(RETRY_BUDGET_MS).toBeLessThan(RESERVATION_TTL_MS)
  })
})

describe('worker: transient failure until exhaustion', () => {
  it('fails after exactly 3 attempts, compensates the stock, and parks the event in the dlq', async () => {
    const t = setup({ transientFailureRate: 1 })
    relayOutbox(t.stores, t.queue, t.now())

    expect(await t.queue.drain(t.now())).toBe(1) // tentativa 1: agenda retry
    expect(await t.queue.drain(t.now())).toBe(0) // nada pronto antes do backoff
    expect(t.queue.readyDepth(t.now())).toBe(0)
    expect(t.queue.depth()).toBe(1)

    t.advance(backoffDelayMs(1))
    expect(await t.queue.drain(t.now())).toBe(1) // tentativa 2
    t.advance(backoffDelayMs(2))
    expect(await t.queue.drain(t.now())).toBe(1) // tentativa 3: falha definitiva

    expect(t.erpCalls()).toBe(MAX_ATTEMPTS) // exatamente 3, sem giro infinito
    expect(t.queue.depth()).toBe(0)

    const order = t.stores.orders.get(t.orderId)
    expect(order?.status).toBe('FAILED')
    expect(order?.attempts).toBe(MAX_ATTEMPTS)
    expect(order?.failureReason).toContain('retries exhausted after 3 attempts')

    // Compensação: reserva RELEASED e o estoque de volta ao valor inicial.
    const level = t.stores.stock.get('CASE-W')
    expect(level?.reserved).toBe(0)
    expect(level?.onHand).toBe(5)
    expect(t.stores.reservations.getByOrder(t.orderId)?.status).toBe('RELEASED')

    expect(t.dlq.depth()).toBe(1)
    expect(t.dlq.all()[0]?.reason).toContain('retries exhausted')
    expect(t.dlq.all()[0]?.deadAtMs).toBe(t.now()) // deadAtMs vem do Clock fake

    expect(t.log.error).toHaveBeenCalledWith(
      expect.objectContaining({ correlationId: 'corr-worker-0001' }),
      'order failed definitively',
    )
    expect(t.metrics.erpCalls.inc).toHaveBeenCalledTimes(3)
    expect(t.metrics.erpCalls.inc).toHaveBeenCalledWith({ outcome: 'transient_error' })
  })
})

describe('worker: at-least-once delivery', () => {
  it('the same message delivered twice invoices exactly once', async () => {
    const t = setup()
    const env = t.envelope()

    const first = await t.processor.handle(env)
    expect(first.kind).toBe('CONFIRMED')
    const second = await t.processor.handle(env)
    expect(second.kind).toBe('DUPLICATE')

    expect(t.erpCalls()).toBe(1)
    const order = t.stores.orders.get(t.orderId)
    expect(order?.status).toBe('CONFIRMED')
    expect(order?.attempts).toBe(1)
    // reserved decrementado uma vez só; o clamp de releaseReserved não mascarou
    // uma segunda passada.
    expect(t.stores.stock.get('CASE-W')?.reserved).toBe(0)
    expect(t.metrics.ordersProcessed.inc).toHaveBeenCalledWith({ result: 'duplicate' })
  })
})

describe('worker: permanent validation error', () => {
  it('goes straight to FAILED without consuming the 3 attempts', async () => {
    const t = setup({ permanentFailureRate: 1 })
    const result = await t.processor.handle(t.envelope())
    expect(result.kind).toBe('FAILED')

    const order = t.stores.orders.get(t.orderId)
    expect(order?.status).toBe('FAILED')
    expect(order?.attempts).toBe(1) // uma chamada só, sem retry
    expect(order?.failureReason).toContain('permanent validation error')
    expect(t.queue.depth()).toBe(0) // nada reenfileirado
    expect(t.erpCalls()).toBe(1)

    expect(t.stores.stock.get('CASE-W')?.reserved).toBe(0)
    expect(t.stores.stock.get('CASE-W')?.onHand).toBe(5)
    expect(t.stores.reservations.getByOrder(t.orderId)?.status).toBe('RELEASED')
    expect(t.dlq.depth()).toBe(1)
    expect(t.metrics.erpCalls.inc).toHaveBeenCalledWith({ outcome: 'permanent_error' })
  })
})

describe('worker: success', () => {
  it('confirms the order, decrements reserved and leaves onHand INTACT', async () => {
    const t = setup()
    const result = await t.processor.handle(t.envelope())
    expect(result).toEqual({ kind: 'CONFIRMED', orderId: t.orderId })

    const order = t.stores.orders.get(t.orderId)
    expect(order?.status).toBe('CONFIRMED')
    expect(order?.attempts).toBe(1)
    expect(t.stores.reservations.getByOrder(t.orderId)?.status).toBe('CONFIRMED')

    const level = t.stores.stock.get('CASE-W')
    expect(level?.reserved).toBe(0) // a reserva assentou
    expect(level?.onHand).toBe(5) // onHand é do ERP: intocado

    expect(t.metrics.erpCalls.inc).toHaveBeenCalledWith({ outcome: 'success' })
    expect(t.metrics.ordersProcessed.inc).toHaveBeenCalledWith({ result: 'confirmed' })
  })
})

describe('worker: invalid status transition', () => {
  it('a stale delivery for a settled order is rejected by the domain table', async () => {
    const t = setup()
    await t.processor.handle(t.envelope()) // CONFIRMED

    const stale = { ...t.envelope(), eventId: 'evt-stale-000001' }
    const result = await t.processor.handle(stale)
    expect(result).toEqual({ kind: 'STALE', reason: 'INVALID_STATUS_TRANSITION' })
    expect(t.stores.orders.get(t.orderId)?.status).toBe('CONFIRMED')
    expect(t.log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'INVALID_STATUS_TRANSITION', from: 'CONFIRMED' }),
      'stale delivery rejected by domain transition table',
    )
  })

  it('an event pointing at a missing order goes to the dlq without crashing', async () => {
    const t = setup()
    const ghost = { ...t.envelope(), eventId: 'evt-ghost-000001', orderId: 'no-such-order' }
    const result = await t.processor.handle(ghost)
    expect(result.kind).toBe('FAILED')
    expect(t.dlq.depth()).toBe(1)
    expect(t.dlq.all()[0]?.reason).toContain('not found')
    expect(t.erpCalls()).toBe(0)
  })
})

describe('worker: mid-flight conflict (the race the ttl budget exists to prevent)', () => {
  it('on success, an order failed externally during invoicing is not settled on top', async () => {
    const t = setup()
    // Sem await: roda síncrono até o await do ERP, com o pedido já PROCESSING.
    const pending = t.processor.handle(t.envelope())
    const inflight = t.stores.orders.get(t.orderId)
    if (inflight === undefined) throw new Error('unreachable')
    expect(inflight.status).toBe('PROCESSING')

    // Simula o sweeper da fatia futura falhando o pedido no meio do voo.
    const swept = transitionOrder(inflight, 'FAILED', t.now(), 'swept by ttl')
    if (!swept.ok) throw new Error('unreachable')
    t.stores.orders.put(swept.value)

    const result = await pending
    expect(result.kind).toBe('CONFLICT')
    // O worker não assentou nada por cima: reserva segue HELD, estoque parado.
    expect(t.stores.orders.get(t.orderId)?.status).toBe('FAILED')
    expect(t.stores.reservations.getByOrder(t.orderId)?.status).toBe('HELD')
    expect(t.stores.stock.get('CASE-W')?.reserved).toBe(2)
  })

  it('on definitive failure, an order failed externally is not compensated twice', async () => {
    const t = setup({ permanentFailureRate: 1 })
    const pending = t.processor.handle(t.envelope())
    const inflight = t.stores.orders.get(t.orderId)
    if (inflight === undefined) throw new Error('unreachable')
    const swept = transitionOrder(inflight, 'FAILED', t.now(), 'swept by ttl')
    if (!swept.ok) throw new Error('unreachable')
    t.stores.orders.put(swept.value)

    const result = await pending
    expect(result.kind).toBe('CONFLICT')
    expect(t.dlq.depth()).toBe(0) // o desfecho é do outro ator, não do worker
    expect(t.stores.reservations.getByOrder(t.orderId)?.status).toBe('HELD')
    expect(t.stores.stock.get('CASE-W')?.reserved).toBe(2)
  })
})
