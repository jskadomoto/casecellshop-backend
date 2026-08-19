import { describe, expect, it } from 'vitest'
import {
  available,
  releaseReserved,
  sellable,
  toBand,
  tryReserve,
} from '../../src/domain/stock.js'
import type { StockLevel } from '../../src/domain/stock.js'

// onHand 10 - safetyStock 2 - reserved 3 = 5 vendáveis
const base: StockLevel = {
  sku: 'CASE-X',
  name: 'Capa X',
  unitPriceCents: 1000,
  onHand: 10,
  safetyStock: 2,
  reserved: 3,
}

describe('tryReserve boundary', () => {
  it('reserves exactly the sellable quantity without mutating the input', () => {
    const result = tryReserve(base, 5)
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('unreachable')
    expect(result.value.reserved).toBe(8)
    expect(available(result.value)).toBe(0)
    expect(base.reserved).toBe(3)
  })

  it('rejects sellable + 1 and carries the available quantity in meta', () => {
    const result = tryReserve(base, 6)
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('unreachable')
    expect(result.error.code).toBe('INSUFFICIENT_STOCK')
    expect(result.error.meta.available).toBe(5)
    expect(result.error.meta.sku).toBe('CASE-X')
    expect(result.error.meta.qty).toBe(6)
  })

  it('rejects non-positive quantities', () => {
    expect(tryReserve(base, 0).ok).toBe(false)
    expect(tryReserve(base, -2).ok).toBe(false)
  })
})

describe('available vs sellable', () => {
  it('available preserves negative values, sellable clamps at zero', () => {
    const oversold: StockLevel = { ...base, onHand: 2, safetyStock: 2, reserved: 3 }
    expect(available(oversold)).toBe(-3)
    expect(sellable(oversold)).toBe(0)
  })
})

describe('releaseReserved', () => {
  it('never lets reserved go negative', () => {
    const level = { ...base, reserved: 2 }
    expect(releaseReserved(level, 5).reserved).toBe(0)
  })

  it('subtracts normally when there is enough reserved', () => {
    expect(releaseReserved(base, 2).reserved).toBe(1)
  })
})

describe('availability bands', () => {
  it.each([
    [0, 'OUT_OF_STOCK'],
    [1, 'LAST_UNITS'],
    [3, 'LAST_UNITS'],
    [4, 'LOW'],
    [10, 'LOW'],
    [11, 'AVAILABLE'],
  ] as const)('toBand(%i) is %s', (qty, band) => {
    expect(toBand(qty)).toBe(band)
  })

  it('honors custom thresholds', () => {
    expect(toBand(5, { lastUnits: 5, low: 8 })).toBe('LAST_UNITS')
    expect(toBand(9, { lastUnits: 5, low: 8 })).toBe('AVAILABLE')
  })
})
