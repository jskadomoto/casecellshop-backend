import type { FastifyInstance } from 'fastify'
import { getOrderStatus } from '../../app/order-status.js'
import type { Container } from '../../container.js'
import { AppError, problemResponses } from '../problem.js'

const ORDER_STATUS_SCHEMA = {
  type: 'object',
  properties: {
    orderId: { type: 'string' },
    status: { type: 'string', enum: ['PENDING', 'PROCESSING', 'CONFIRMED', 'FAILED'] },
    attempts: { type: 'integer' },
    failureReason: { type: 'string' },
    totalCents: { type: 'integer' },
  },
  required: ['orderId', 'status', 'attempts', 'totalCents'],
  additionalProperties: false,
}

const ORDER_PARAMS_SCHEMA = {
  type: 'object',
  properties: {
    orderId: { type: 'string', minLength: 1 },
  },
  required: ['orderId'],
  additionalProperties: false,
}

export function registerOrdersRoute(app: FastifyInstance, container: Container): void {
  app.get<{ Params: { orderId: string } }>(
    '/orders/:orderId/status',
    {
      schema: {
        params: ORDER_PARAMS_SCHEMA,
        response: {
          200: ORDER_STATUS_SCHEMA,
          ...problemResponses('4xx', '5xx'),
        },
      },
    },
    async (request) => {
      const view = getOrderStatus(container.stores, request.params.orderId)
      if (view === undefined) {
        throw new AppError(404, 'Order Not Found', {
          type: 'https://casecellshop.dev/problems/order-not-found',
          detail: `Order ${request.params.orderId} does not exist`,
        })
      }
      return view
    },
  )
}
