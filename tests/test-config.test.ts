import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildTestApp } from './helpers.js'
import type { TestContext } from './helpers.js'

describe('POST /_test/erp-config', () => {
  let ctx: TestContext | undefined

  // afterEach fecha mesmo com expect falhando: app aberto penduraria a suíte.
  afterEach(async () => {
    vi.unstubAllEnvs()
    await ctx?.app.close()
    ctx = undefined
  })

  it('adjusts the fake erp config at runtime and returns all three fields', async () => {
    ctx = await buildTestApp()
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/_test/erp-config',
      payload: { transientFailureRate: 1, latencyMs: 10 },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({
      latencyMs: 10,
      transientFailureRate: 1,
      permanentFailureRate: 0,
    })
    expect(ctx.container.erp.getConfig().transientFailureRate).toBe(1)
  })

  it('an empty body is rejected by minProperties with 422', async () => {
    ctx = await buildTestApp()
    const res = await ctx.app.inject({ method: 'POST', url: '/_test/erp-config', payload: {} })
    expect(res.statusCode).toBe(422)
    expect(res.headers['content-type']).toContain('application/problem+json')
    expect(res.json().errors.length).toBeGreaterThan(0)
  })

  it('a rate above 1 is rejected with 422 naming the field', async () => {
    ctx = await buildTestApp()
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/_test/erp-config',
      payload: { transientFailureRate: 2 },
    })
    expect(res.statusCode).toBe(422)
    expect(res.json().errors[0].field).toBe('transientFailureRate')
  })

  it('does not exist in production: the guard lives inside the register function', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    // Mesma via de montagem dos demais testes: a rota some porque a guarda é
    // interna ao registerTestConfigRoute, não porque o app foi montado diferente.
    ctx = await buildTestApp()
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/_test/erp-config',
      payload: { transientFailureRate: 1 },
    })
    expect(res.statusCode).toBe(404)
    expect(res.headers['content-type']).toContain('application/problem+json')
    expect(res.json().title).toBe('Not Found')
  })
})
