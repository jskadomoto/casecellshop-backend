import { afterEach, describe, expect, it } from 'vitest'
import { buildContainer } from '../src/container.js'
import type { Container } from '../src/container.js'
import { createFakeErpClient } from '../src/erp/fake-erp-client.js'
import { createDlq, createQueue } from '../src/queue/index.js'
import { relayOutbox } from '../src/queue/relay.js'
import { createStores } from '../src/store/index.js'
import { buildTestApp } from './helpers.js'
import type { TestContext } from './helpers.js'

const NOW_MS = 1_755_000_000_000

function flowContainer(): Container {
  return buildContainer({
    stores: createStores([
      { sku: 'CASE-FLOW', name: 'Capa Flow', unitPriceCents: 1500, onHand: 4, safetyStock: 1, reserved: 0 },
    ]),
    clock: { nowMs: () => NOW_MS },
  })
}

async function placeOrder(ctx: TestContext): Promise<string> {
  const accepted = await ctx.app.inject({
    method: 'POST',
    url: '/checkout',
    headers: { 'idempotency-key': 'flow-key-00000001' },
    payload: { customerId: 'customer-1', items: [{ sku: 'CASE-FLOW', qty: 2 }] },
  })
  expect(accepted.statusCode).toBe(202)
  return accepted.json().orderId as string
}

describe('order flow end to end through the app wiring', () => {
  let ctx: TestContext | undefined

  // afterEach fecha mesmo com expect falhando: app aberto penduraria a suíte.
  afterEach(async () => {
    await ctx?.app.close()
    ctx = undefined
  })

  it('checkout → outbox → relay → worker → CONFIRMED, driven by hand with a fake clock', async () => {
    ctx = await buildTestApp(flowContainer())
    const container = ctx.container
    const orderId = await placeOrder(ctx)

    // O evento já está durável no outbox quando o 202 sai: o gauge vê 1 pendente.
    const before = await ctx.app.inject({ method: 'GET', url: '/metrics' })
    expect(before.body).toMatch(/^outbox_pending 1$/m)

    relayOutbox(container.stores, container.queue, NOW_MS)
    await container.queue.drain(NOW_MS)

    const status = await ctx.app.inject({ method: 'GET', url: `/orders/${orderId}/status` })
    expect(status.statusCode).toBe(200)
    expect(status.json().status).toBe('CONFIRMED')

    const level = container.stores.stock.get('CASE-FLOW')
    expect(level?.reserved).toBe(0)
    expect(level?.onHand).toBe(4)

    const after = await ctx.app.inject({ method: 'GET', url: '/metrics' })
    expect(after.body).toMatch(/^outbox_pending 0$/m)
    expect(after.body).toMatch(/^queue_depth 0$/m)
    expect(after.body).toMatch(/^dlq_depth 0$/m)
    expect(after.body).toMatch(/erp_calls_total\{outcome="success"\} 1/)
    expect(after.body).toMatch(/orders_processed_total\{result="confirmed"\} 1/)
  })

  // O roteiro da demonstração de 5 minutos: degradar o ERP por HTTP, ver o
  // pedido falhar e o estoque voltar. Como teste, a demo vira consequência.
  it('erp degraded via /_test/erp-config → FAILED with compensation, end to end', async () => {
    ctx = await buildTestApp(flowContainer())
    const container = ctx.container

    const degraded = await ctx.app.inject({
      method: 'POST',
      url: '/_test/erp-config',
      payload: { permanentFailureRate: 1 },
    })
    expect(degraded.statusCode).toBe(200)

    const orderId = await placeOrder(ctx)
    relayOutbox(container.stores, container.queue, NOW_MS)
    await container.queue.drain(NOW_MS)

    const status = await ctx.app.inject({ method: 'GET', url: `/orders/${orderId}/status` })
    expect(status.statusCode).toBe(200)
    expect(status.json().status).toBe('FAILED')
    expect(status.json().failureReason).toContain('permanent validation error')

    // Compensação visível: estoque de volta ao inicial e reserva RELEASED.
    const level = container.stores.stock.get('CASE-FLOW')
    expect(level?.reserved).toBe(0)
    expect(level?.onHand).toBe(4)
    expect(container.stores.reservations.getByOrder(orderId)?.status).toBe('RELEASED')

    const metrics = await ctx.app.inject({ method: 'GET', url: '/metrics' })
    expect(metrics.body).toMatch(/^dlq_depth 1$/m)
    expect(metrics.body).toMatch(/erp_calls_total\{outcome="permanent_error"\} 1/)
  })

  it('buildContainer honors explicit infrastructure overrides', () => {
    const queue = createQueue()
    const dlq = createDlq()
    const erp = createFakeErpClient()
    const container = buildContainer({ queue, dlq, erp })
    expect(container.queue).toBe(queue)
    expect(container.dlq).toBe(dlq)
    expect(container.erp).toBe(erp)
  })
})
