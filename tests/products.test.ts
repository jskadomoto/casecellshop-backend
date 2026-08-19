import { afterEach, describe, expect, it } from 'vitest'
import { listProducts } from '../src/app/list-products.js'
import { buildContainer } from '../src/container.js'
import type { Container } from '../src/container.js'
import { createStores } from '../src/store/index.js'
import { buildTestApp } from './helpers.js'
import type { TestContext } from './helpers.js'

// Um sku por faixa: sellable 0, 2, 5 e 15.
function catalogContainer(): Container {
  return buildContainer({
    stores: createStores([
      { sku: 'CASE-OUT', name: 'Capa Esgotada', unitPriceCents: 1000, onHand: 2, safetyStock: 2, reserved: 0 },
      { sku: 'CASE-LAST', name: 'Capa Últimas', unitPriceCents: 2000, onHand: 2, safetyStock: 0, reserved: 0 },
      { sku: 'CASE-LOW', name: 'Capa Baixa', unitPriceCents: 3000, onHand: 5, safetyStock: 0, reserved: 0 },
      { sku: 'CASE-AVAIL', name: 'Capa Disponível', unitPriceCents: 4000, onHand: 15, safetyStock: 0, reserved: 0 },
    ]),
    clock: { nowMs: () => 1_755_000_000_000 },
  })
}

describe('GET /products', () => {
  let ctx: TestContext | undefined

  afterEach(async () => {
    await ctx?.app.close()
    ctx = undefined
  })

  it('serves availability as a band and never the exact stock numbers', async () => {
    ctx = await buildTestApp(catalogContainer())
    const res = await ctx.app.inject({ method: 'GET', url: '/products' })
    expect(res.statusCode).toBe(200)

    const body = res.json()
    expect(body.total).toBe(4)
    expect(body.limit).toBe(20) // default do schema
    expect(body.offset).toBe(0)

    const bands = new Map(
      body.items.map((item: { sku: string; availability: string }) => [item.sku, item.availability]),
    )
    expect(bands.get('CASE-OUT')).toBe('OUT_OF_STOCK')
    expect(bands.get('CASE-LAST')).toBe('LAST_UNITS')
    expect(bands.get('CASE-LOW')).toBe('LOW')
    expect(bands.get('CASE-AVAIL')).toBe('AVAILABLE')

    // Faixa, nunca número: os campos internos de estoque não saem daqui.
    expect(res.body).not.toContain('onHand')
    expect(res.body).not.toContain('reserved')
    expect(res.body).not.toContain('safetyStock')
    expect(Object.keys(body.items[0]).sort()).toEqual([
      'availability',
      'name',
      'sku',
      'unitPriceCents',
    ])
  })

  it('rejects limit above 100 with 422 naming the field', async () => {
    ctx = await buildTestApp(catalogContainer())
    const res = await ctx.app.inject({ method: 'GET', url: '/products?limit=101' })
    expect(res.statusCode).toBe(422)
    expect(res.headers['content-type']).toContain('application/problem+json')
    expect(res.json().errors[0].field).toBe('limit')
  })

  it('rejects a negative offset with 422 naming the field', async () => {
    ctx = await buildTestApp(catalogContainer())
    const res = await ctx.app.inject({ method: 'GET', url: '/products?offset=-1' })
    expect(res.statusCode).toBe(422)
    expect(res.headers['content-type']).toContain('application/problem+json')
    expect(res.json().errors[0].field).toBe('offset')
  })

  it('keys the cache by limit/offset and serves repeats from the cache', async () => {
    ctx = await buildTestApp(catalogContainer())
    const page0 = await ctx.app.inject({ method: 'GET', url: '/products?limit=1&offset=0' })
    const page1 = await ctx.app.inject({ method: 'GET', url: '/products?limit=1&offset=1' })
    expect(page0.json().items[0].sku).toBe('CASE-OUT')
    expect(page1.json().items[0].sku).toBe('CASE-LAST')

    // Muda o estoque por baixo: quem vier do cache não pode ver a mudança.
    const level = ctx.container.stores.stock.get('CASE-OUT')
    if (level === undefined) throw new Error('unreachable')
    ctx.container.stores.stock.put({ ...level, onHand: 50 })

    const repeat = await ctx.app.inject({ method: 'GET', url: '/products?limit=1&offset=0' })
    expect(repeat.json().items[0].availability).toBe('OUT_OF_STOCK') // veio do cache

    const metrics = await ctx.app.inject({ method: 'GET', url: '/metrics' })
    expect(metrics.body).toMatch(/cache_misses_total\{key_type="products"\} 2/)
    expect(metrics.body).toMatch(/cache_hits_total\{key_type="products"\} 1/)
    expect(metrics.body).toMatch(/cache_age_seconds_count\{key_type="products"\} 1/)
  })

  it('a request without query shares the cache entry with the explicit defaults', async () => {
    ctx = await buildTestApp(catalogContainer())
    // Sem query: defaults do schema preenchem limit=20 e offset=0...
    const implicit = await ctx.app.inject({ method: 'GET', url: '/products' })
    expect(implicit.json().limit).toBe(20)
    expect(implicit.json().offset).toBe(0)

    // ...então a mesma página pedida explicitamente é a MESMA entrada de cache:
    // o loader rodou uma vez só nas duas chamadas.
    const explicit = await ctx.app.inject({ method: 'GET', url: '/products?limit=20&offset=0' })
    expect(explicit.json()).toEqual(implicit.json())

    const metrics = await ctx.app.inject({ method: 'GET', url: '/metrics' })
    expect(metrics.body).toMatch(/cache_misses_total\{key_type="products"\} 1/)
    expect(metrics.body).toMatch(/cache_hits_total\{key_type="products"\} 1/)
  })
})

describe('listProducts pagination', () => {
  it('slices by offset and limit while reporting the full total', () => {
    const container = catalogContainer()
    const page = listProducts(container.stores, 2, 1)
    expect(page.items.map((item) => item.sku)).toEqual(['CASE-LAST', 'CASE-LOW'])
    expect(page.total).toBe(4)
    expect(page.limit).toBe(2)
    expect(page.offset).toBe(1)
  })

  it('offset beyond the end returns an empty page with the total intact', () => {
    const container = catalogContainer()
    const page = listProducts(container.stores, 10, 99)
    expect(page.items).toEqual([])
    expect(page.total).toBe(4)
  })
})
