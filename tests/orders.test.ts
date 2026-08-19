import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildContainer } from '../src/container.js'
import type { Container } from '../src/container.js'
import { transitionOrder } from '../src/domain/order.js'
import { createStores } from '../src/store/index.js'
import { buildTestApp, UUID_PATTERN } from './helpers.js'
import type { TestContext } from './helpers.js'

function testContainer(): Container {
  return buildContainer({
    stores: createStores([
      { sku: 'CASE-OK', name: 'Capa Teste', unitPriceCents: 1990, onHand: 10, safetyStock: 0, reserved: 0 },
    ]),
    clock: { nowMs: () => 1_755_000_000_000 },
  })
}

async function placeOrder(ctx: TestContext): Promise<string> {
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/checkout',
    headers: { 'idempotency-key': 'key-orders-000001' },
    payload: { customerId: 'customer-1', items: [{ sku: 'CASE-OK', qty: 2 }] },
  })
  return res.json().orderId as string
}

describe('GET /orders/:orderId/status', () => {
  let ctx: TestContext

  beforeEach(async () => {
    ctx = await buildTestApp(testContainer())
  })

  afterEach(async () => {
    await ctx.app.close()
  })

  it('serves the freshly placed order without failureReason', async () => {
    const orderId = await placeOrder(ctx)
    const res = await ctx.app.inject({ method: 'GET', url: `/orders/${orderId}/status` })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body).toEqual({
      orderId,
      status: 'PENDING',
      attempts: 0,
      totalCents: 2 * 1990,
    })
    expect('failureReason' in body).toBe(false)
  })

  it('exposes failureReason once the order fails, without the schema stripping it', async () => {
    const orderId = await placeOrder(ctx)
    const order = ctx.container.stores.orders.get(orderId)
    if (order === undefined) throw new Error('unreachable')

    // Simula o que o worker fará: PENDING → PROCESSING → FAILED com motivo.
    const processing = transitionOrder(order, 'PROCESSING', 1)
    if (!processing.ok) throw new Error('unreachable')
    const failed = transitionOrder(processing.value, 'FAILED', 2, 'erp rejected invoice')
    if (!failed.ok) throw new Error('unreachable')
    ctx.container.stores.orders.put(failed.value)

    const res = await ctx.app.inject({ method: 'GET', url: `/orders/${orderId}/status` })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.status).toBe('FAILED')
    expect(body.failureReason).toBe('erp rejected invoice')
  })

  it('an unknown order responds 404 in problem+json', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/orders/no-such-order/status' })
    expect(res.statusCode).toBe(404)
    expect(res.headers['content-type']).toContain('application/problem+json')
    const body = res.json()
    expect(body.type).toBe('https://casecellshop.dev/problems/order-not-found')
    expect(body.title).toBe('Order Not Found')
    expect(body.status).toBe(404)
    expect(body.correlationId).toMatch(UUID_PATTERN)
  })
})
