import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildTestApp } from './helpers.js'
import type { TestContext } from './helpers.js'

describe('GET /health', () => {
  let ctx: TestContext

  beforeAll(async () => {
    ctx = await buildTestApp()
  })

  afterAll(async () => {
    await ctx.app.close()
  })

  it('responds 200 in the declared schema shape', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/health' })
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toContain('application/json')
    const body = res.json()
    expect(body.status).toBe('ok')
    expect(typeof body.uptime).toBe('number')
    expect(typeof body.version).toBe('string')
    expect(Object.keys(body).sort()).toEqual(['status', 'uptime', 'version'])
  })
})
