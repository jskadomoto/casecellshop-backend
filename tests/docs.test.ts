import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildTestApp } from './helpers.js'
import type { TestContext } from './helpers.js'

describe('GET /docs/json', () => {
  let ctx: TestContext

  beforeAll(async () => {
    ctx = await buildTestApp()
  })

  afterAll(async () => {
    await ctx.app.close()
  })

  it('serves the OpenAPI document with /health in paths', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/docs/json' })
    expect(res.statusCode).toBe(200)
    const doc = res.json()
    expect(doc.openapi).toMatch(/^3\./)
    expect(doc.paths['/health']).toBeDefined()
    expect(doc.paths['/health'].get.responses['200']).toBeDefined()
  })
})
