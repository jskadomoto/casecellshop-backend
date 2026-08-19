import { describe, expect, it, vi } from 'vitest'
import { createCache } from '../src/cache/get-or-set.js'
import type { Clock } from '../src/domain/clock.js'

const identityJitter = (ttlMs: number): number => ttlMs

// Clock fake e jitter injetado: nenhum teste deste arquivo espera timer real.
function setup(jitter?: (ttlMs: number) => number) {
  let now = 100_000
  const clock: Clock = { nowMs: () => now }
  const advance = (ms: number): void => {
    now += ms
  }
  const metrics = {
    hits: { inc: vi.fn() },
    misses: { inc: vi.fn() },
    staleServed: { inc: vi.fn() },
    ageSeconds: { observe: vi.fn() },
  }
  const log = { warn: vi.fn() }
  const cache = createCache(
    jitter === undefined ? { clock, metrics, log } : { clock, metrics, log, jitter },
  )
  return { cache, advance, metrics, log }
}

describe('getOrSet', () => {
  it('miss then hit: the loader runs once and the hit observes the REAL age', async () => {
    const { cache, advance, metrics } = setup(identityJitter)
    const loader = vi.fn().mockResolvedValue('catalog-page')

    const first = await cache.getOrSet('products:limit=20:offset=0', 60_000, loader)
    expect(first).toBe('catalog-page')
    expect(metrics.misses.inc).toHaveBeenCalledWith({ key_type: 'products' })

    advance(2_000)
    const second = await cache.getOrSet('products:limit=20:offset=0', 60_000, loader)
    expect(second).toBe('catalog-page')
    expect(loader).toHaveBeenCalledTimes(1)
    expect(metrics.hits.inc).toHaveBeenCalledWith({ key_type: 'products' })
    // Idade real do valor (2s), não o TTL configurado (60s).
    expect(metrics.ageSeconds.observe).toHaveBeenCalledWith({ key_type: 'products' }, 2)
  })

  it('50 parallel calls on a cold cache run the loader exactly once', async () => {
    const { cache, metrics } = setup(identityJitter)
    let release: (value: string) => void = () => {}
    const loader = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          release = resolve
        }),
    )

    const calls = Array.from({ length: 50 }, () =>
      cache.getOrSet('products:limit=20:offset=0', 60_000, loader),
    )
    release('shared-page')
    const results = await Promise.all(calls)

    expect(loader).toHaveBeenCalledTimes(1)
    expect(results.every((value) => value === 'shared-page')).toBe(true)
    // misses conta execuções do loader: as 49 coalescidas não contam.
    expect(metrics.misses.inc).toHaveBeenCalledTimes(1)
  })

  it('an entry expired by the fake clock runs the loader again', async () => {
    const { cache, advance } = setup(identityJitter)
    const loader = vi.fn().mockResolvedValue('page')

    await cache.getOrSet('products:page', 1_000, loader)
    advance(999)
    await cache.getOrSet('products:page', 1_000, loader)
    expect(loader).toHaveBeenCalledTimes(1) // ainda fresco

    advance(1) // exatamente no expiresAt: expirado
    await cache.getOrSet('products:page', 1_000, loader)
    expect(loader).toHaveBeenCalledTimes(2)
  })

  it('a failing loader with a stale value serves the stale without re-arming it', async () => {
    const { cache, advance, metrics, log } = setup(identityJitter)
    const loader = vi
      .fn()
      .mockResolvedValueOnce('fresh')
      .mockRejectedValueOnce(new Error('erp down'))
      .mockResolvedValueOnce('recovered')

    await cache.getOrSet('products:page', 1_000, loader)
    advance(5_000) // bem além do TTL

    const served = await cache.getOrSet('products:page', 1_000, loader)
    expect(served).toBe('fresh')
    expect(loader).toHaveBeenCalledTimes(2)
    expect(metrics.staleServed.inc).toHaveBeenCalledTimes(1)
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ key_type: 'products', staleAgeSeconds: 5 }),
      'cache loader failed, serving stale value',
    )

    // O stale servido continua expirado: a próxima chamada tenta o loader de
    // novo e recupera. Regravar o stale com TTL novo mascararia a degradação
    // indefinidamente.
    const recovered = await cache.getOrSet('products:page', 1_000, loader)
    expect(recovered).toBe('recovered')
    expect(loader).toHaveBeenCalledTimes(3)
  })

  it('a failing loader without a stale value propagates the error', async () => {
    const { cache, metrics } = setup(identityJitter)
    const loader = vi.fn().mockRejectedValue(new Error('cold failure'))

    await expect(cache.getOrSet('products:page', 1_000, loader)).rejects.toThrow('cold failure')
    // O in-flight foi limpo: a próxima chamada tenta o loader de novo.
    await expect(cache.getOrSet('products:page', 1_000, loader)).rejects.toThrow('cold failure')
    expect(loader).toHaveBeenCalledTimes(2)
    expect(metrics.staleServed.inc).not.toHaveBeenCalled()
  })

  it('invalidate during an in-flight loader beats the stale fallback', async () => {
    const { cache, advance } = setup(identityJitter)
    const seed = vi.fn().mockResolvedValue('old-value')
    await cache.getOrSet('products:page', 1_000, seed)
    advance(2_000) // expira o valor antigo, mantendo-o como candidato a stale

    let reject: (error: Error) => void = () => {}
    const failing = vi.fn(
      () =>
        new Promise<string>((_resolve, rejectFn) => {
          reject = rejectFn
        }),
    )
    const pending = cache.getOrSet('products:page', 1_000, failing)

    // Alguém manda apagar a chave enquanto o loader está em voo: servir o
    // stale depois disso reintroduziria o dado que foi mandado apagar.
    cache.invalidate('products:page')
    reject(new Error('loader failed mid-flight'))

    await expect(pending).rejects.toThrow('loader failed mid-flight')
  })

  it('the injected jitter sets the expiry exactly inside the expected window', async () => {
    const { cache, advance } = setup((ttlMs) => ttlMs + 500)
    const loader = vi.fn().mockResolvedValue('page')

    await cache.getOrSet('products:page', 1_000, loader)
    advance(1_499)
    await cache.getOrSet('products:page', 1_000, loader)
    expect(loader).toHaveBeenCalledTimes(1) // 1_499 < 1_500: ainda vale

    advance(1)
    await cache.getOrSet('products:page', 1_000, loader)
    expect(loader).toHaveBeenCalledTimes(2) // 1_500: expirou no ttl + jitter
  })

  it('the default jitter keeps the expiry within ±10% of the ttl', async () => {
    const { cache, advance } = setup() // sem jitter injetado: usa o default
    const loader = vi.fn().mockResolvedValue('page')

    await cache.getOrSet('products:page', 10_000, loader)
    advance(8_999) // antes do mínimo possível (9_000): hit garantido
    await cache.getOrSet('products:page', 10_000, loader)
    expect(loader).toHaveBeenCalledTimes(1)

    advance(2_101) // 11_100: confortavelmente acima do teto (< 11_000): miss garantido
    await cache.getOrSet('products:page', 10_000, loader)
    expect(loader).toHaveBeenCalledTimes(2)
  })

  it('invalidate drops the entry and the next call reloads', async () => {
    const { cache } = setup(identityJitter)
    const loader = vi.fn().mockResolvedValue('page')

    await cache.getOrSet('products:page', 60_000, loader)
    cache.invalidate('products:page')
    await cache.getOrSet('products:page', 60_000, loader)
    expect(loader).toHaveBeenCalledTimes(2)
  })

  it('derives key_type from the prefix, falling back to the whole key without a colon', async () => {
    const { cache, metrics } = setup(identityJitter)
    const loader = vi.fn().mockResolvedValue('v')

    await cache.getOrSet('catalog', 60_000, loader)
    await cache.getOrSet('catalog', 60_000, loader)
    expect(metrics.misses.inc).toHaveBeenCalledWith({ key_type: 'catalog' })
    expect(metrics.hits.inc).toHaveBeenCalledWith({ key_type: 'catalog' })
  })
})
