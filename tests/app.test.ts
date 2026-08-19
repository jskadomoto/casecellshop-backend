import { Writable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildContainer } from '../src/container.js'
import { buildApp } from '../src/http/app.js'
import { buildTestApp } from './helpers.js'

function devNull(): Writable {
  return new Writable({
    write(_chunk, _encoding, callback) {
      callback()
    },
  })
}

describe('test-route gating', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('does not register /_test routes when explicitly disabled', async () => {
    const app = await buildApp({
      container: buildContainer(),
      loggerDestination: devNull(),
      enableTestRoutes: false,
    })
    const res = await app.inject({ method: 'GET', url: '/_test/boom' })
    expect(res.statusCode).toBe(404)
    expect(res.headers['content-type']).toContain('application/problem+json')
    expect(res.json().title).toBe('Not Found')
    await app.close()
  })

  it('defaults to disabled when NODE_ENV is production', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    const app = await buildApp({ container: buildContainer(), loggerDestination: devNull() })
    expect(app.hasRoute({ method: 'GET', url: '/_test/boom' })).toBe(false)
    expect(app.hasRoute({ method: 'POST', url: '/_test/erp-config' })).toBe(false)
    expect(app.hasRoute({ method: 'GET', url: '/health' })).toBe(true)
    await app.close()
  })

  it('defaults to enabled outside production when the flag is omitted', async () => {
    const app = await buildApp({ container: buildContainer(), loggerDestination: devNull() })
    expect(app.hasRoute({ method: 'GET', url: '/_test/boom' })).toBe(true)
    expect(app.hasRoute({ method: 'POST', url: '/_test/erp-config' })).toBe(true)
    expect(app.hasRoute({ method: 'GET', url: '/health' })).toBe(true)
    await app.close()
  })
})

describe('POST /_test/echo success path', () => {
  it('echoes a valid body back with 200', async () => {
    const ctx = await buildTestApp()
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/_test/echo',
      payload: { name: 'clear-case', qty: 3 },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ name: 'clear-case', qty: 3 })
    await ctx.app.close()
  })
})
