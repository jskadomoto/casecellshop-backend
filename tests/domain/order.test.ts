import { describe, expect, it } from 'vitest'
import { createOrder, transitionOrder } from '../../src/domain/order.js'
import type { Order, OrderStatus } from '../../src/domain/order.js'

function orderWithStatus(status: OrderStatus): Order {
  return {
    ...createOrder(
      {
        id: 'order-1',
        customerId: 'customer-1',
        lines: [
          { sku: 'CASE-A', qty: 2, unitPriceCents: 1000 },
          { sku: 'CASE-B', qty: 3, unitPriceCents: 500 },
        ],
      },
      100,
    ),
    status,
  }
}

describe('createOrder', () => {
  it('starts PENDING with the total computed from the lines', () => {
    const order = orderWithStatus('PENDING')
    expect(order.status).toBe('PENDING')
    expect(order.totalCents).toBe(2 * 1000 + 3 * 500)
    expect(order.attempts).toBe(0)
    expect(order.createdAtMs).toBe(100)
    expect(order.updatedAtMs).toBe(100)
    expect(order.failureReason).toBeUndefined()
  })
})

describe('status transition table, all 16 combinations', () => {
  const STATUSES: OrderStatus[] = ['PENDING', 'PROCESSING', 'CONFIRMED', 'FAILED']
  const ALLOWED = new Set(['PENDING>PROCESSING', 'PROCESSING>CONFIRMED', 'PROCESSING>FAILED'])
  const CASES = STATUSES.flatMap((from) =>
    STATUSES.map((to) => ({ from, to, allowed: ALLOWED.has(`${from}>${to}`) })),
  )

  it.each(CASES)('$from -> $to allowed=$allowed', ({ from, to, allowed }) => {
    const result = transitionOrder(orderWithStatus(from), to, 999)
    expect(result.ok).toBe(allowed)
    if (result.ok) {
      expect(result.value.status).toBe(to)
      expect(result.value.updatedAtMs).toBe(999)
    } else {
      expect(result.error.code).toBe('INVALID_STATUS_TRANSITION')
      expect(result.error.meta.from).toBe(from)
      expect(result.error.meta.to).toBe(to)
      expect(result.error.meta.orderId).toBe('order-1')
    }
  })

  it('CONFIRMED and FAILED are terminal', () => {
    for (const terminal of ['CONFIRMED', 'FAILED'] as const) {
      for (const to of STATUSES) {
        expect(transitionOrder(orderWithStatus(terminal), to, 999).ok).toBe(false)
      }
    }
  })
})

describe('failureReason on transition', () => {
  it('records the reason when given', () => {
    const result = transitionOrder(orderWithStatus('PROCESSING'), 'FAILED', 999, 'erp rejected')
    if (!result.ok) throw new Error('unreachable')
    expect(result.value.failureReason).toBe('erp rejected')
  })

  it('stays absent when not given', () => {
    const result = transitionOrder(orderWithStatus('PROCESSING'), 'CONFIRMED', 999)
    if (!result.ok) throw new Error('unreachable')
    expect(result.value.failureReason).toBeUndefined()
  })
})
