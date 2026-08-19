import { describe, expect, it } from 'vitest'
import { createOrder } from '../src/domain/order.js'
import { createFakeErpClient } from '../src/erp/fake-erp-client.js'

const order = createOrder(
  {
    id: 'order-erp',
    customerId: 'customer-1',
    lines: [{ sku: 'CASE-E', qty: 1, unitPriceCents: 100 }],
  },
  0,
)

const instantSleep = async (): Promise<void> => {}

describe('fake erp failure ranges, one roll per invoice', () => {
  const rates = { permanentFailureRate: 0.1, transientFailureRate: 0.1 }

  it('roll below the permanent rate is a permanent validation error', async () => {
    const erp = createFakeErpClient(rates, () => 0.05, instantSleep)
    const result = await erp.invoice(order)
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('unreachable')
    expect(result.error.kind).toBe('PERMANENT')
    expect(result.error.message).toContain('order-erp')
  })

  it('roll inside the contiguous transient range is a transient error', async () => {
    const erp = createFakeErpClient(rates, () => 0.15, instantSleep)
    const result = await erp.invoice(order)
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('unreachable')
    expect(result.error.kind).toBe('TRANSIENT')
  })

  it('roll above both ranges succeeds', async () => {
    const erp = createFakeErpClient(rates, () => 0.5, instantSleep)
    const result = await erp.invoice(order)
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('unreachable')
    expect(result.value.invoiceId).toBe('INV-order-erp')
  })

  it('transient rate 1 with permanent 0 always fails transiently', async () => {
    const erp = createFakeErpClient({ transientFailureRate: 1 }, undefined, instantSleep)
    for (let i = 0; i < 5; i++) {
      const result = await erp.invoice(order)
      expect(result.ok).toBe(false)
      if (result.ok) throw new Error('unreachable')
      expect(result.error.kind).toBe('TRANSIENT')
    }
  })
})

describe('fake erp config', () => {
  it('succeeds with all defaults, including the real setTimeout sleep at 0ms', async () => {
    // Proposital: este é o ÚNICO caso que usa o sleep default (setTimeout real,
    // latência 0), para cobrir o parâmetro default de createFakeErpClient. Os
    // demais injetam instantSleep justamente para a suíte não esperar tempo de
    // parede — não "corrija" este para instantSleep, ou a cobertura do ramo
    // default some sem ninguém notar.
    const erp = createFakeErpClient()
    const result = await erp.invoice(order)
    expect(result.ok).toBe(true)
  })

  it('merges partial patches and hands out config copies', () => {
    const erp = createFakeErpClient({ latencyMs: 5 }, () => 0.5, instantSleep)
    expect(erp.getConfig()).toEqual({
      latencyMs: 5,
      transientFailureRate: 0,
      permanentFailureRate: 0,
    })

    const updated = erp.setConfig({ transientFailureRate: 1 })
    expect(updated).toEqual({ latencyMs: 5, transientFailureRate: 1, permanentFailureRate: 0 })

    const copy = erp.getConfig()
    copy.latencyMs = 999
    expect(erp.getConfig().latencyMs).toBe(5)
  })
})
