import { describe, expect, it } from 'vitest'
import { createReservation } from '../src/domain/reservation.js'
import { confirmReservation } from '../src/domain/reservation.js'
import { createStores, seedStock } from '../src/store/index.js'
import type { OutboxEvent } from '../src/store/index.js'

const LEVEL = {
  sku: 'CASE-A',
  name: 'Capa A',
  unitPriceCents: 1000,
  onHand: 5,
  safetyStock: 1,
  reserved: 0,
}

function event(id: string): OutboxEvent {
  return {
    eventId: id,
    type: 'order.placed.v1',
    orderId: 'order-1',
    correlationId: 'corr-1',
    occurredAtMs: 100,
  }
}

describe('seedStock', () => {
  it('seeds 20 skus with nothing reserved', () => {
    const seed = seedStock()
    expect(seed).toHaveLength(20)
    expect(seed[0]?.sku).toBe('CAP-0001')
    expect(seed.every((level) => level.reserved === 0)).toBe(true)
    expect(seed.every((level) => level.unitPriceCents > 0)).toBe(true)
  })
})

describe('stock store', () => {
  it('lists all levels and reflects a put', () => {
    const stores = createStores([LEVEL])
    expect(stores.stock.all()).toEqual([LEVEL])
    stores.stock.put({ ...LEVEL, reserved: 2 })
    expect(stores.stock.all()).toEqual([{ ...LEVEL, reserved: 2 }])
    expect(stores.stock.get('CASE-MISSING')).toBeUndefined()
  })
})

describe('reservations store', () => {
  it('finds a reservation by order and filters held ones past expiry', () => {
    const stores = createStores([LEVEL])
    const lines = [{ sku: 'CASE-A', qty: 1 }]
    const expiring = createReservation({ id: 'r1', orderId: 'o1', lines }, 0, 100)
    const alive = createReservation({ id: 'r2', orderId: 'o2', lines }, 0, 1000)
    const confirmed = confirmReservation(
      createReservation({ id: 'r3', orderId: 'o3', lines }, 0, 100),
    )
    if (!confirmed.ok) throw new Error('unreachable')

    stores.reservations.put(expiring)
    stores.reservations.put(alive)
    stores.reservations.put(confirmed.value)

    expect(stores.reservations.getByOrder('o1')).toEqual(expiring)
    expect(stores.reservations.getByOrder('missing')).toBeUndefined()
    // Só HELD vencida entra: a viva fica de fora e a CONFIRMED nunca expira.
    expect(stores.reservations.heldExpiringBefore(500)).toEqual([expiring])
  })
})

describe('outbox store', () => {
  it('serves unpublished events up to the limit and marks publication', () => {
    const stores = createStores([LEVEL])
    stores.outbox.append(event('e1'))
    stores.outbox.append(event('e2'))

    expect(stores.outbox.unpublished(10).map((e) => e.eventId)).toEqual(['e1', 'e2'])
    expect(stores.outbox.unpublished(1).map((e) => e.eventId)).toEqual(['e1'])

    stores.outbox.markPublished('e1', 200)
    expect(stores.outbox.unpublished(10).map((e) => e.eventId)).toEqual(['e2'])

    // Id desconhecido é no-op: nada muda no que resta a publicar.
    stores.outbox.markPublished('missing', 200)
    expect(stores.outbox.unpublished(10).map((e) => e.eventId)).toEqual(['e2'])
  })
})
