import { describe, expect, it } from 'vitest'
import { createDlq, createQueue } from '../src/queue/index.js'
import type { Queue, QueueEnvelope } from '../src/queue/index.js'
import { RELAY_BATCH_LIMIT, relayOutbox } from '../src/queue/relay.js'
import { createStores } from '../src/store/index.js'
import type { OutboxEvent } from '../src/store/index.js'

function envelope(eventId: string): QueueEnvelope {
  return {
    eventId,
    type: 'order.placed.v1',
    orderId: `order-${eventId}`,
    correlationId: 'corr-queue-0001',
    occurredAtMs: 100,
    attempt: 1,
  }
}

function outboxEvent(eventId: string): OutboxEvent {
  return {
    eventId,
    type: 'order.placed.v1',
    orderId: `order-${eventId}`,
    correlationId: 'corr-queue-0001',
    occurredAtMs: 100,
  }
}

describe('queue', () => {
  it('drain without a subscriber delivers nothing and keeps the items', async () => {
    const queue = createQueue()
    queue.publish(envelope('e1'))
    expect(await queue.drain(0)).toBe(0)
    expect(queue.depth()).toBe(1)
  })

  it('readyDepth ignores items scheduled for the future until nowMs reaches them', async () => {
    const queue = createQueue()
    queue.publish(envelope('now'))
    queue.publishDelayed(envelope('later'), 500)

    expect(queue.depth()).toBe(2)
    expect(queue.readyDepth(499)).toBe(1)
    expect(queue.readyDepth(500)).toBe(2)

    const delivered: string[] = []
    queue.subscribe((env) => void delivered.push(env.eventId))
    expect(await queue.drain(499)).toBe(1)
    expect(delivered).toEqual(['now'])
    expect(await queue.drain(500)).toBe(1)
    expect(delivered).toEqual(['now', 'later'])
  })

  it('a throwing handler poisons only its own message and reaches the subscribe onError', async () => {
    const failures: Array<{ envelope: QueueEnvelope; error: unknown }> = []
    const queue = createQueue()
    const delivered: string[] = []
    queue.subscribe(
      (env) => {
        if (env.eventId === 'poison') throw new Error('handler bug')
        delivered.push(env.eventId)
      },
      (env, error) => void failures.push({ envelope: env, error }),
    )

    queue.publish(envelope('fine-1'))
    queue.publish(envelope('poison'))
    queue.publish(envelope('fine-2'))

    expect(await queue.drain(0)).toBe(3)
    expect(delivered).toEqual(['fine-1', 'fine-2'])
    expect(failures).toHaveLength(1)
    expect(failures[0]?.envelope.eventId).toBe('poison')
    expect(failures[0]?.error).toBeInstanceOf(Error)
    expect(queue.depth()).toBe(0)
  })

  it('without onError a mid-batch exception still does not abort the rest', async () => {
    const queue = createQueue()
    const delivered: string[] = []
    queue.subscribe((env) => {
      if (env.eventId === 'poison') throw new Error('handler bug')
      delivered.push(env.eventId)
    })
    // Poison no MEIO: o que este caso prova é que a exceção não aborta as
    // mensagens seguintes do lote, não apenas que o callback ausente não quebra.
    queue.publish(envelope('fine-1'))
    queue.publish(envelope('poison'))
    queue.publish(envelope('fine-2'))
    expect(await queue.drain(0)).toBe(3)
    expect(delivered).toEqual(['fine-1', 'fine-2'])
  })

  it('a second subscribe throws instead of silently replacing the first', () => {
    const queue = createQueue()
    queue.subscribe(() => {})
    expect(() => queue.subscribe(() => {})).toThrow('queue already has a subscriber')
  })
})

describe('dead letter queue', () => {
  it('keeps letters with reason and exposes depth', () => {
    const dlq = createDlq()
    expect(dlq.depth()).toBe(0)
    dlq.push({ envelope: envelope('dead'), reason: 'retries exhausted', deadAtMs: 900 })
    expect(dlq.depth()).toBe(1)
    expect(dlq.all()[0]?.reason).toBe('retries exhausted')
    expect(dlq.all()[0]?.deadAtMs).toBe(900)
  })
})

describe('outbox relay', () => {
  it('publishes the batch, marks each event, and a second cycle republishes nothing', async () => {
    const stores = createStores([])
    const queue = createQueue()
    const delivered: QueueEnvelope[] = []
    queue.subscribe((env) => void delivered.push(env))

    stores.outbox.append(outboxEvent('e1'))
    stores.outbox.append(outboxEvent('e2'))

    expect(relayOutbox(stores, queue, 1000)).toBe(2)
    expect(stores.outbox.unpublished(Number.MAX_SAFE_INTEGER)).toHaveLength(0)
    await queue.drain(1000)
    expect(delivered.map((env) => env.eventId)).toEqual(['e1', 'e2'])
    expect(delivered.every((env) => env.attempt === 1)).toBe(true)

    expect(relayOutbox(stores, queue, 1001)).toBe(0)
  })

  it('a failing publish leaves the event unpublished, protecting the publish-then-mark order', () => {
    // Protege a ordem publish ANTES de markPublished: se alguém inverter as
    // duas linhas, marcar primeiro e o publish falhar perderia o evento para
    // sempre. Nesta ordem o pior caso é reentrega, que a dedup do worker
    // resolve — e este teste quebra se a ordem for invertida.
    const stores = createStores([])
    stores.outbox.append(outboxEvent('kept'))
    const failingQueue: Queue = {
      publish: () => {
        throw new Error('broker down')
      },
      publishDelayed: () => {},
      subscribe: () => {},
      drain: async () => 0,
      depth: () => 0,
      readyDepth: () => 0,
    }

    expect(() => relayOutbox(stores, failingQueue, 1000)).toThrow('broker down')
    expect(stores.outbox.unpublished(Number.MAX_SAFE_INTEGER)).toHaveLength(1)
    expect(stores.outbox.unpublished(1)[0]?.eventId).toBe('kept')
  })

  it('honors the batch limit, leaving the excess visible as pending', () => {
    const stores = createStores([])
    const queue = createQueue()
    const total = RELAY_BATCH_LIMIT + 5
    for (let i = 0; i < total; i++) {
      stores.outbox.append(outboxEvent(`bulk-${String(i).padStart(3, '0')}`))
    }

    expect(relayOutbox(stores, queue, 1000)).toBe(RELAY_BATCH_LIMIT)
    expect(queue.depth()).toBe(RELAY_BATCH_LIMIT)
    // A mesma fonte que alimenta o gauge outbox_pending: o excedente não some.
    expect(stores.outbox.unpublished(Number.MAX_SAFE_INTEGER)).toHaveLength(5)

    expect(relayOutbox(stores, queue, 1001)).toBe(5)
    expect(stores.outbox.unpublished(Number.MAX_SAFE_INTEGER)).toHaveLength(0)
  })
})
