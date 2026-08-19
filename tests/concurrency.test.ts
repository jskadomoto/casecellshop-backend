// O par de concorrência: transforma a regra central do repositório — a seção
// crítica do checkout é síncrona, sem nenhum ponto de suspensão — de afirmação
// em demonstração. Os dois casos rodam a MESMA carga: 100 chamadas concorrentes
// disputando um SKU com 5 unidades vendáveis.
//
// O checkout real nunca ultrapassa o estoque, porque valida e reserva na mesma
// fatia síncrona do event loop. A versão ingênua escrita neste arquivo tem UMA
// única diferença: um await entre a leitura e a escrita do estoque. Nesse ponto
// de suspensão o event loop entrega a vez às outras chamadas, todas leem o
// mesmo estoque ainda não decrementado, e o overselling acontece toda vez.
import { describe, expect, it } from 'vitest'
import { buildContainer } from '../src/container.js'
import type { Container } from '../src/container.js'
import { sellable } from '../src/domain/stock.js'
import { createStores } from '../src/store/index.js'
import type { Stores } from '../src/store/index.js'
import { buildTestApp } from './helpers.js'

const SKU = 'CASE-HOT'
const INITIAL_SELLABLE = 5
const CONCURRENT_REQUESTS = 100
const ROUNDS = 10

function hotStock(): Stores {
  return createStores([
    {
      sku: SKU,
      name: 'Capa Concorrida',
      unitPriceCents: 1990,
      onHand: INITIAL_SELLABLE,
      safetyStock: 0,
      reserved: 0,
    },
  ])
}

function hotContainer(): Container {
  return buildContainer({ stores: hotStock() })
}

describe('caso 1: o checkout real não oversella', () => {
  it(
    'accepts exactly 5 of 100 concurrent requests, across 10 fresh rounds',
    { timeout: 30_000 },
    async () => {
      for (let round = 0; round < ROUNDS; round++) {
        const ctx = await buildTestApp(hotContainer())

        const responses = await Promise.all(
          Array.from({ length: CONCURRENT_REQUESTS }, (_, i) =>
            ctx.app.inject({
              method: 'POST',
              url: '/checkout',
              headers: {
                'idempotency-key': `round-${round}-key-${String(i).padStart(3, '0')}`,
              },
              payload: { customerId: 'customer-1', items: [{ sku: SKU, qty: 1 }] },
            }),
          ),
        )

        const accepted = responses.filter((res) => res.statusCode === 202).length
        const rejected = responses.filter((res) => res.statusCode === 409).length
        expect(accepted, `round ${round}: accepted`).toBe(5)
        expect(rejected, `round ${round}: rejected`).toBe(95)

        const level = ctx.container.stores.stock.get(SKU)
        if (level === undefined) throw new Error('unreachable')
        expect(accepted + sellable(level), `round ${round}: invariant`).toBe(INITIAL_SELLABLE)

        await ctx.app.close()
      }
    },
  )
})

// A implementação ingênua, lado a lado de propósito. A única diferença para o
// caso de uso real é o await entre a leitura e a escrita do estoque.
async function naiveCheckout(
  stores: Stores,
  sku: string,
  qty: number,
): Promise<'ACCEPTED' | 'REJECTED'> {
  const level = stores.stock.get(sku)
  if (level === undefined || sellable(level) < qty) return 'REJECTED'
  await Promise.resolve() // ponto de suspensão: outra chamada lê o estoque aqui
  stores.stock.put({ ...level, reserved: level.reserved + qty })
  return 'ACCEPTED'
}

describe('caso 2: a versão ingênua com await oversella', () => {
  it('accepts more than the 5 sellable units under the same load', async () => {
    const stores = hotStock()

    const results = await Promise.all(
      Array.from({ length: CONCURRENT_REQUESTS }, () => naiveCheckout(stores, SKU, 1)),
    )

    const accepted = results.filter((result) => result === 'ACCEPTED').length
    expect(accepted).toBeGreaterThan(5)

    // O invariante que o caso 1 preserva quebra aqui: mais aceites do que
    // estoque algum dia existiu.
    const level = stores.stock.get(SKU)
    if (level === undefined) throw new Error('unreachable')
    expect(accepted + sellable(level)).toBeGreaterThan(INITIAL_SELLABLE)
  })
})
