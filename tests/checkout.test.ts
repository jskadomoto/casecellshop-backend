import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildContainer } from '../src/container.js'
import type { Container } from '../src/container.js'
import { sellable } from '../src/domain/stock.js'
import { createStores } from '../src/store/index.js'
import { buildTestApp, UUID_PATTERN } from './helpers.js'
import type { TestContext } from './helpers.js'

// Estoque controlado, nunca o seed padrão: CASE-OK com 10 vendáveis, CASE-ALT
// com 8, CASE-EMPTY com 0. Clock fixo para o teste não depender de relógio real.
function testContainer(): Container {
  return buildContainer({
    stores: createStores([
      { sku: 'CASE-OK', name: 'Capa Teste', unitPriceCents: 1990, onHand: 12, safetyStock: 2, reserved: 0 },
      { sku: 'CASE-ALT', name: 'Capa Alternativa', unitPriceCents: 2490, onHand: 8, safetyStock: 0, reserved: 0 },
      { sku: 'CASE-EMPTY', name: 'Capa Esgotada', unitPriceCents: 2990, onHand: 2, safetyStock: 2, reserved: 0 },
    ]),
    clock: { nowMs: () => 1_755_000_000_000 },
  })
}

function checkoutRequest(ctx: TestContext, key: string, items: Array<{ sku: string; qty: number }>) {
  return ctx.app.inject({
    method: 'POST',
    url: '/checkout',
    headers: { 'idempotency-key': key },
    payload: { customerId: 'customer-1', items },
  })
}

describe('POST /checkout', () => {
  let ctx: TestContext

  beforeEach(async () => {
    ctx = await buildTestApp(testContainer())
  })

  afterEach(async () => {
    await ctx.app.close()
  })

  it('accepts a valid checkout with 202, Location header, and the reservation hits the stock', async () => {
    const res = await checkoutRequest(ctx, 'key-accept-000001', [{ sku: 'CASE-OK', qty: 3 }])
    expect(res.statusCode).toBe(202)
    const body = res.json()
    expect(body.orderId).toMatch(UUID_PATTERN)
    expect(body.status).toBe('PENDING')
    expect(res.headers.location).toBe(`/orders/${body.orderId}/status`)

    const level = ctx.container.stores.stock.get('CASE-OK')
    expect(level?.reserved).toBe(3)
    expect(level && sellable(level)).toBe(7)

    const metrics = await ctx.app.inject({ method: 'GET', url: '/metrics' })
    expect(metrics.body).toMatch(/checkout_requests_total\{outcome="accepted"\} 1/)
  })

  it('the Location returned by checkout serves the order status', async () => {
    const accepted = await checkoutRequest(ctx, 'key-location-00001', [{ sku: 'CASE-OK', qty: 2 }])
    const location = accepted.headers.location as string

    const res = await ctx.app.inject({ method: 'GET', url: location })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.orderId).toBe(accepted.json().orderId)
    expect(body.status).toBe('PENDING')
    expect(body.attempts).toBe(0)
    expect(body.totalCents).toBe(2 * 1990)
  })

  it('replay with the same key and body returns the SAME orderId and reserves nothing new', async () => {
    const first = await checkoutRequest(ctx, 'key-replay-000001', [{ sku: 'CASE-OK', qty: 3 }])
    const second = await checkoutRequest(ctx, 'key-replay-000001', [{ sku: 'CASE-OK', qty: 3 }])

    expect(second.statusCode).toBe(202)
    expect(second.json().orderId).toBe(first.json().orderId)
    expect(second.headers.location).toBe(first.headers.location)
    // Nenhum segundo pedido: o estoque reservado não dobrou.
    expect(ctx.container.stores.stock.get('CASE-OK')?.reserved).toBe(3)
  })

  it('the same key with a different body responds 422 payload mismatch', async () => {
    await checkoutRequest(ctx, 'key-mismatch-0001', [{ sku: 'CASE-OK', qty: 3 }])
    const res = await checkoutRequest(ctx, 'key-mismatch-0001', [{ sku: 'CASE-OK', qty: 4 }])

    expect(res.statusCode).toBe(422)
    expect(res.headers['content-type']).toContain('application/problem+json')
    const body = res.json()
    expect(body.type).toBe('https://casecellshop.dev/problems/idempotency-payload-mismatch')
    expect(body.title).toBe('Idempotency Key Reuse')
    expect(body.correlationId).toMatch(UUID_PATTERN)
  })

  it('an unknown sku responds 422 with its own problem type and field errors', async () => {
    const res = await checkoutRequest(ctx, 'key-unknown-00001', [{ sku: 'CASE-GHOST', qty: 1 }])
    expect(res.statusCode).toBe(422)
    const body = res.json()
    expect(body.type).toBe('https://casecellshop.dev/problems/unknown-sku')
    expect(body.detail).toContain('CASE-GHOST')
    expect(body.errors).toEqual([{ field: 'items', message: 'unknown sku: CASE-GHOST' }])
  })

  it('a sku without sellable stock responds 409 with the available quantity in detail', async () => {
    const res = await checkoutRequest(ctx, 'key-nostock-00001', [{ sku: 'CASE-EMPTY', qty: 1 }])
    expect(res.statusCode).toBe(409)
    const body = res.json()
    expect(body.type).toBe('https://casecellshop.dev/problems/no-stock')
    expect(body.detail).toContain('0 sellable')
    expect(body.correlationId).toMatch(UUID_PATTERN)
    expect(ctx.container.stores.stock.get('CASE-EMPTY')?.reserved).toBe(0)
  })

  it('a stock failure does NOT burn the key: the same key works once stock exists', async () => {
    const failed = await checkoutRequest(ctx, 'key-retry-0000001', [{ sku: 'CASE-EMPTY', qty: 1 }])
    expect(failed.statusCode).toBe(409)

    const restocked = ctx.container.stores.stock.get('CASE-EMPTY')
    if (restocked === undefined) throw new Error('unreachable')
    ctx.container.stores.stock.put({ ...restocked, onHand: 5 })

    const retried = await checkoutRequest(ctx, 'key-retry-0000001', [{ sku: 'CASE-EMPTY', qty: 1 }])
    expect(retried.statusCode).toBe(202)
    expect(retried.json().orderId).toMatch(UUID_PATTERN)
    expect(ctx.container.stores.stock.get('CASE-EMPTY')?.reserved).toBe(1)
  })

  it('a duplicated sku responds 422 and mutates no stock at all', async () => {
    const before = ctx.container.stores.stock.all()
    const res = await checkoutRequest(ctx, 'key-duplicate-0001', [
      { sku: 'CASE-OK', qty: 6 },
      { sku: 'CASE-OK', qty: 6 },
    ])
    expect(res.statusCode).toBe(422)
    const body = res.json()
    expect(body.type).toBe('https://casecellshop.dev/problems/duplicate-sku')
    expect(body.title).toBe('Duplicate SKU')
    expect(body.detail).toContain('CASE-OK')
    expect(body.errors).toEqual([{ field: 'items', message: 'duplicate sku: CASE-OK' }])
    expect(ctx.container.stores.stock.all()).toEqual(before)
  })

  it('multiple distinct skus reserve every line and price the total from both', async () => {
    const res = await checkoutRequest(ctx, 'key-multi-000001', [
      { sku: 'CASE-OK', qty: 2 },
      { sku: 'CASE-ALT', qty: 3 },
    ])
    expect(res.statusCode).toBe(202)
    expect(ctx.container.stores.stock.get('CASE-OK')?.reserved).toBe(2)
    expect(ctx.container.stores.stock.get('CASE-ALT')?.reserved).toBe(3)

    const status = await ctx.app.inject({
      method: 'GET',
      url: res.headers.location as string,
    })
    expect(status.json().totalCents).toBe(2 * 1990 + 3 * 2490)
  })

  it('insufficient stock on one of N items mutates none of the others', async () => {
    const before = ctx.container.stores.stock.all()
    const res = await checkoutRequest(ctx, 'key-partial-00001', [
      { sku: 'CASE-OK', qty: 2 },
      { sku: 'CASE-EMPTY', qty: 1 },
    ])
    expect(res.statusCode).toBe(409)
    expect(res.json().type).toBe('https://casecellshop.dev/problems/no-stock')
    expect(ctx.container.stores.stock.all()).toEqual(before)
  })

  it('a missing Idempotency-Key responds 422 naming the header in errors[]', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/checkout',
      payload: { customerId: 'customer-1', items: [{ sku: 'CASE-OK', qty: 1 }] },
    })
    expect(res.statusCode).toBe(422)
    const body = res.json()
    expect(body.errors[0].field).toBe('idempotency-key')
  })

  it('qty below 1 responds 422 pointing at the exact item field', async () => {
    const res = await checkoutRequest(ctx, 'key-badqty-000001', [{ sku: 'CASE-OK', qty: 0 }])
    expect(res.statusCode).toBe(422)
    const body = res.json()
    expect(body.errors[0].field).toBe('items.0.qty')
  })
})
