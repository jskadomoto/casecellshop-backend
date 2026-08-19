import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildTestApp } from './helpers.js'
import type { TestContext } from './helpers.js'

describe('GET /metrics', () => {
  let ctx: TestContext

  beforeAll(async () => {
    ctx = await buildTestApp()
  })

  afterAll(async () => {
    await ctx.app.close()
  })

  it('exposes the duration histogram labeled with the route pattern', async () => {
    await ctx.app.inject({ method: 'GET', url: '/health' })
    const res = await ctx.app.inject({ method: 'GET', url: '/metrics' })
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toContain('text/plain')
    expect(res.body).toContain('# TYPE http_request_duration_seconds histogram')
    expect(res.body).toMatch(
      /http_request_duration_seconds_count\{[^}]*route="\/health"[^}]*\} [1-9]/,
    )
    expect(res.body).toMatch(/status_class="2xx"/)
  })

  it('records a status_class="4xx" series after a 404', async () => {
    await ctx.app.inject({ method: 'GET', url: '/route-that-does-not-exist' })
    const res = await ctx.app.inject({ method: 'GET', url: '/metrics' })
    expect(res.body).toMatch(
      /http_request_duration_seconds_count\{[^}]*status_class="4xx"[^}]*\} [1-9]/,
    )
  })

  it('exposes the business counters and the depth gauges', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/metrics' })
    expect(res.body).toContain('# TYPE checkout_requests_total counter')
    expect(res.body).toContain('# TYPE erp_calls_total counter')
    expect(res.body).toContain('# TYPE orders_processed_total counter')
    expect(res.body).toMatch(/^queue_depth 0$/m)
    expect(res.body).toMatch(/^dlq_depth 0$/m)
    expect(res.body).toMatch(/^outbox_pending 0$/m)
    expect(res.body).toContain('# TYPE cache_hits_total counter')
    expect(res.body).toContain('# TYPE cache_misses_total counter')
    expect(res.body).toContain('# TYPE cache_stale_served_total counter')
    expect(res.body).toContain('# TYPE cache_age_seconds histogram')
  })

  it('never labels a series with the resolved path', async () => {
    await ctx.app.inject({ method: 'GET', url: '/health?sku=CASE-123' })
    const res = await ctx.app.inject({ method: 'GET', url: '/metrics' })
    expect(res.body).not.toContain('sku=CASE-123')
  })
})
