import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { resolveCorrelationId } from '../src/obs/correlation.js'
import { buildTestApp, flushLogs, UUID_PATTERN } from './helpers.js'
import type { TestContext } from './helpers.js'

describe('resolveCorrelationId with a duplicated header', () => {
  it('uses the first value when the header arrives as an array', () => {
    const id = resolveCorrelationId({
      headers: { 'x-correlation-id': ['first-valid-id-000001', 'second-valid-id-00002'] },
    })
    expect(id).toBe('first-valid-id-000001')
  })

  it('falls back to a uuid when the first array value is malformed, never using the second', () => {
    const id = resolveCorrelationId({
      headers: { 'x-correlation-id': ['bad value', 'second-valid-id-00002'] },
    })
    expect(id).not.toBe('second-valid-id-00002')
    expect(id).toMatch(UUID_PATTERN)
  })
})

describe('correlation id', () => {
  let ctx: TestContext

  beforeAll(async () => {
    ctx = await buildTestApp()
  })

  afterAll(async () => {
    await ctx.app.close()
  })

  it('echoes a well-formed x-correlation-id back in the response', async () => {
    const id = 'valid-correlation-id-1234'
    const res = await ctx.app.inject({
      method: 'GET',
      url: '/health',
      headers: { 'x-correlation-id': id },
    })
    expect(res.headers['x-correlation-id']).toBe(id)
  })

  it('generates a uuid when the header is absent', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/health' })
    expect(res.headers['x-correlation-id']).toMatch(UUID_PATTERN)
  })

  it('discards malformed header values and falls back to a uuid', async () => {
    for (const malformed of ['short', 'has spaces in it', 'bad!chars#here', 'x'.repeat(65)]) {
      const res = await ctx.app.inject({
        method: 'GET',
        url: '/health',
        headers: { 'x-correlation-id': malformed },
      })
      expect(res.headers['x-correlation-id']).not.toBe(malformed)
      expect(res.headers['x-correlation-id']).toMatch(UUID_PATTERN)
    }
  })

  it('carries the request correlationId into the access log line', async () => {
    const id = 'log-assertion-id-000001'
    await ctx.app.inject({
      method: 'GET',
      url: '/health',
      headers: { 'x-correlation-id': id },
    })
    await flushLogs()
    const line = ctx.logLines().find((entry) => entry.correlationId === id)
    expect(line).toBeDefined()
    expect(line?.msg).toBe('request completed')
    expect(line?.route).toBe('/health')
  })

  it('keeps 20 concurrent requests bound to their own ids', async () => {
    const ids = Array.from(
      { length: 20 },
      (_, i) => `concurrent-request-${String(i).padStart(2, '0')}`,
    )
    const responses = await Promise.all(
      ids.map((id, i) =>
        ctx.app.inject({
          method: 'GET',
          url: `/health?i=${i}`,
          headers: { 'x-correlation-id': id },
        }),
      ),
    )
    responses.forEach((res, i) => {
      expect(res.headers['x-correlation-id']).toBe(ids[i])
    })
    await flushLogs()
    const lines = ctx.logLines().filter((entry) => entry.msg === 'request completed')
    ids.forEach((id, i) => {
      const line = lines.find((entry) => entry.path === `/health?i=${i}`)
      expect(line, `access log line for request ${i}`).toBeDefined()
      expect(line?.correlationId).toBe(id)
    })
  })
})
