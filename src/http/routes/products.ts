import type { FastifyInstance } from 'fastify'
import { listProducts } from '../../app/list-products.js'
import type { Cache } from '../../cache/get-or-set.js'
import type { Container } from '../../container.js'
import { problemResponses } from '../problem.js'

interface ProductsQuery {
  // Defaults preenchidos pelo schema: o app usa a config default do Ajv no
  // Fastify (useDefaults: true, sem customOptions) — no handler sempre existem.
  limit: number
  offset: number
}

// TTL de catálogo em minutos. Em produção, preço/catálogo e disponibilidade
// teriam TTLs separados; aqui estão juntos por simplicidade (ver README).
export const CATALOG_CACHE_TTL_MS = 5 * 60 * 1000

const PRODUCTS_QUERY_SCHEMA = {
  type: 'object',
  properties: {
    limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
    offset: { type: 'integer', minimum: 0, default: 0 },
  },
  additionalProperties: false,
}

const PRODUCTS_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          sku: { type: 'string' },
          name: { type: 'string' },
          unitPriceCents: { type: 'integer' },
          availability: {
            type: 'string',
            enum: ['OUT_OF_STOCK', 'LAST_UNITS', 'LOW', 'AVAILABLE'],
          },
        },
        required: ['sku', 'name', 'unitPriceCents', 'availability'],
        additionalProperties: false,
      },
    },
    total: { type: 'integer' },
    limit: { type: 'integer' },
    offset: { type: 'integer' },
  },
  required: ['items', 'total', 'limit', 'offset'],
  additionalProperties: false,
}

export function registerProductsRoute(
  app: FastifyInstance,
  container: Container,
  cache: Cache,
): void {
  app.get<{ Querystring: ProductsQuery }>(
    '/products',
    {
      schema: {
        querystring: PRODUCTS_QUERY_SCHEMA,
        response: {
          200: PRODUCTS_RESPONSE_SCHEMA,
          ...problemResponses('4xx', '5xx'),
        },
      },
    },
    async (request) => {
      const { limit, offset } = request.query
      // A chave carrega limit e offset: páginas diferentes são entradas
      // diferentes. Só valores de baixa cardinalidade entram na chave.
      return cache.getOrSet(
        `products:limit=${limit}:offset=${offset}`,
        CATALOG_CACHE_TTL_MS,
        async () => listProducts(container.stores, limit, offset),
      )
    },
  )
}
