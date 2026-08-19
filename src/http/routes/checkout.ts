import type { FastifyInstance } from 'fastify'
import { checkout } from '../../app/checkout.js'
import type { Container } from '../../container.js'
import type { Metrics } from '../../obs/metrics.js'
import { AppError, problemResponses } from '../problem.js'

interface CheckoutBody {
  customerId: string
  items: Array<{ sku: string; qty: number }>
}

const CHECKOUT_BODY_SCHEMA = {
  type: 'object',
  properties: {
    customerId: { type: 'string', minLength: 1 },
    items: {
      type: 'array',
      minItems: 1,
      maxItems: 20,
      items: {
        type: 'object',
        properties: {
          sku: { type: 'string', minLength: 1 },
          qty: { type: 'integer', minimum: 1, maximum: 100 },
        },
        required: ['sku', 'qty'],
        additionalProperties: false,
      },
    },
  },
  required: ['customerId', 'items'],
  additionalProperties: false,
}

// Sem additionalProperties false aqui: com o removeAdditional do Ajv, isso
// apagaria todos os outros headers da requisição.
const CHECKOUT_HEADERS_SCHEMA = {
  type: 'object',
  properties: {
    'idempotency-key': { type: 'string', minLength: 8, maxLength: 128 },
  },
  required: ['idempotency-key'],
}

const CHECKOUT_ACCEPTED_SCHEMA = {
  type: 'object',
  properties: {
    orderId: { type: 'string' },
    status: { type: 'string', enum: ['PENDING', 'PROCESSING', 'CONFIRMED', 'FAILED'] },
  },
  required: ['orderId', 'status'],
  additionalProperties: false,
}

export function registerCheckoutRoute(
  app: FastifyInstance,
  container: Container,
  metrics: Pick<Metrics, 'checkoutRequests'>,
): void {
  app.post<{ Body: CheckoutBody; Headers: { 'idempotency-key': string } }>(
    '/checkout',
    {
      schema: {
        headers: CHECKOUT_HEADERS_SCHEMA,
        body: CHECKOUT_BODY_SCHEMA,
        response: {
          202: CHECKOUT_ACCEPTED_SCHEMA,
          ...problemResponses('4xx', '5xx'),
        },
      },
    },
    async (request, reply) => {
      // O caso de uso é a seção crítica síncrona; a tradução de outcome de
      // domínio em status HTTP acontece SÓ aqui.
      const outcome = checkout(
        { stores: container.stores, clock: container.clock },
        {
          customerId: request.body.customerId,
          items: request.body.items,
          idempotencyKey: request.headers['idempotency-key'],
          correlationId: request.id,
        },
      )

      metrics.checkoutRequests.inc({ outcome: outcome.kind.toLowerCase() })

      switch (outcome.kind) {
        case 'ACCEPTED':
        case 'REPLAY': {
          request.log.info(
            { orderId: outcome.orderId, kind: outcome.kind },
            'checkout accepted',
          )
          return reply
            .status(202)
            .header('location', `/orders/${outcome.orderId}/status`)
            .send({ orderId: outcome.orderId, status: outcome.status })
        }
        case 'PAYLOAD_MISMATCH':
          throw new AppError(422, 'Idempotency Key Reuse', {
            type: 'https://casecellshop.dev/problems/idempotency-payload-mismatch',
            detail: 'This Idempotency-Key was already used with a different request body',
          })
        case 'DUPLICATE_SKU':
          throw new AppError(422, 'Duplicate SKU', {
            type: 'https://casecellshop.dev/problems/duplicate-sku',
            detail: `SKU ${outcome.sku} appears more than once in items`,
            errors: [{ field: 'items', message: `duplicate sku: ${outcome.sku}` }],
          })
        case 'UNKNOWN_SKU':
          throw new AppError(422, 'Unknown SKU', {
            type: 'https://casecellshop.dev/problems/unknown-sku',
            detail: `SKU ${outcome.sku} does not exist in the catalog`,
            errors: [{ field: 'items', message: `unknown sku: ${outcome.sku}` }],
          })
        case 'NO_STOCK':
          throw new AppError(409, 'Insufficient Stock', {
            type: 'https://casecellshop.dev/problems/no-stock',
            detail: `SKU ${outcome.sku} has only ${outcome.available} sellable unit(s)`,
          })
      }
    },
  )
}
