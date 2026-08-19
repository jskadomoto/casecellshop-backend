import { describe, expect, it } from 'vitest'
import { DomainError, err, ok } from '../../src/domain/errors.js'

describe('DomainError', () => {
  it('uses the code as message and defaults meta to empty', () => {
    const error = new DomainError('UNKNOWN_SKU')
    expect(error.message).toBe('UNKNOWN_SKU')
    expect(error.name).toBe('DomainError')
    expect(error.code).toBe('UNKNOWN_SKU')
    expect(error.meta).toEqual({})
  })

  it('carries the given meta', () => {
    const error = new DomainError('INSUFFICIENT_STOCK', { sku: 'CASE-A', available: 2 })
    expect(error.meta).toEqual({ sku: 'CASE-A', available: 2 })
  })
})

describe('result helpers', () => {
  it('ok wraps a value and err wraps an error', () => {
    expect(ok(42)).toEqual({ ok: true, value: 42 })
    const boom = new DomainError('UNKNOWN_SKU')
    expect(err(boom)).toEqual({ ok: false, error: boom })
  })
})
