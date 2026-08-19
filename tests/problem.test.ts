import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AppError } from '../src/http/problem.js'
import { buildTestApp, flushLogs, UUID_PATTERN } from './helpers.js'
import type { TestContext } from './helpers.js'

describe('problem+json contract', () => {
  let ctx: TestContext

  beforeAll(async () => {
    ctx = await buildTestApp()
  })

  afterAll(async () => {
    await ctx.app.close()
  })

  it('unknown route responds problem+json with correlationId in the body', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/definitely-missing' })
    expect(res.statusCode).toBe(404)
    expect(res.headers['content-type']).toContain('application/problem+json')
    const body = res.json()
    expect(body.status).toBe(404)
    expect(body.title).toBe('Not Found')
    expect(body.correlationId).toMatch(UUID_PATTERN)
  })

  it('malformed json body responds problem+json', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/_test/echo',
      headers: { 'content-type': 'application/json' },
      payload: '{"name": "case',
    })
    expect(res.statusCode).toBe(400)
    expect(res.headers['content-type']).toContain('application/problem+json')
    const body = res.json()
    expect(body.status).toBe(400)
    expect(body.correlationId).toMatch(UUID_PATTERN)
  })

  it('missing required property responds 422 with errors[].field naming the property', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/_test/echo',
      payload: { qty: 1 },
    })
    expect(res.statusCode).toBe(422)
    expect(res.headers['content-type']).toContain('application/problem+json')
    const body = res.json()
    expect(body.status).toBe(422)
    expect(body.correlationId).toMatch(UUID_PATTERN)
    expect(body.errors.length).toBeGreaterThan(0)
    // Propriedade ausente não tem instancePath: o field vem de params.missingProperty.
    expect(body.errors[0].field).toBe('name')
    expect(body.errors[0].message).toContain('name')
  })

  it('wrong type in a nested field responds 422 with the dotted path in errors[].field', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/_test/echo',
      payload: { name: 'clear-case', meta: { note: { nested: 'object' } } },
    })
    expect(res.statusCode).toBe(422)
    const body = res.json()
    expect(body.status).toBe(422)
    // Erro de tipo tem instancePath /meta/note: o field vem do path com pontos.
    expect(body.errors[0].field).toBe('meta.note')
    expect(body.errors[0].message).toBeTruthy()
  })

  it('non-object body responds 422 with empty field, since there is no property to name', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/_test/echo',
      payload: [1, 2, 3],
    })
    expect(res.statusCode).toBe(422)
    const body = res.json()
    expect(body.errors[0].field).toBe('')
    expect(body.errors[0].message).toBeTruthy()
  })

  it('an AppError thrown by a handler responds with its status, title and type', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/_test/app-error' })
    expect(res.statusCode).toBe(409)
    expect(res.headers['content-type']).toContain('application/problem+json')
    const body = res.json()
    expect(body.status).toBe(409)
    expect(body.title).toBe('Conflict')
    expect(body.type).toBe('https://casecellshop.dev/problems/conflict')
    expect(body.detail).toBe('simulated business conflict')
    expect(body.correlationId).toMatch(UUID_PATTERN)
  })

  it('a thrown non-Error value still responds 500 problem+json without leaking it', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/_test/boom-string' })
    expect(res.statusCode).toBe(500)
    expect(res.headers['content-type']).toContain('application/problem+json')
    expect(res.body).not.toContain('boom-string-thrown')
    const body = res.json()
    expect(body.title).toBe('Internal Server Error')
    expect(body.detail).toBe('An unexpected error occurred')
    expect(body.correlationId).toMatch(UUID_PATTERN)
  })

  it('a fastify error with its own 4xx statusCode keeps it instead of becoming 500', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/_test/echo',
      headers: { 'content-type': 'text/csv' },
      payload: 'name;qty\ncase;1',
    })
    expect(res.statusCode).toBe(415)
    expect(res.headers['content-type']).toContain('application/problem+json')
    const body = res.json()
    expect(body.status).toBe(415)
    expect(body.title).toBe('Unsupported Media Type')
    expect(body.correlationId).toMatch(UUID_PATTERN)
  })

  it('a 500 responds problem+json without the internal message, which lands in the log', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/_test/boom' })
    expect(res.statusCode).toBe(500)
    expect(res.headers['content-type']).toContain('application/problem+json')
    expect(res.body).not.toContain('simulated internal failure')
    const body = res.json()
    expect(body.title).toBe('Internal Server Error')
    expect(body.detail).toBe('An unexpected error occurred')
    expect(body.correlationId).toMatch(UUID_PATTERN)
    await flushLogs()
    const errorLine = ctx
      .logLines()
      .find((entry) => JSON.stringify(entry).includes('simulated internal failure'))
    expect(errorLine).toBeDefined()
    expect(errorLine?.correlationId).toBe(body.correlationId)
  })
})

describe('AppError', () => {
  it('defaults message to title and type to about:blank', () => {
    const err = new AppError(404, 'Not Found')
    expect(err.message).toBe('Not Found')
    expect(err.type).toBe('about:blank')
    expect(err.name).toBe('AppError')
    expect(err.status).toBe(404)
  })

  it('uses detail as message and keeps the given type uri', () => {
    const err = new AppError(409, 'Conflict', {
      detail: 'duplicate key',
      type: 'https://x.dev/problems/conflict',
    })
    expect(err.message).toBe('duplicate key')
    expect(err.detail).toBe('duplicate key')
    expect(err.type).toBe('https://x.dev/problems/conflict')
    expect(err.errors).toBeUndefined()
  })

  it('carries field errors when given', () => {
    const err = new AppError(422, 'Unprocessable Entity', {
      errors: [{ field: 'items', message: 'unknown sku' }],
    })
    expect(err.errors).toEqual([{ field: 'items', message: 'unknown sku' }])
    expect(err.message).toBe('Unprocessable Entity')
  })
})
