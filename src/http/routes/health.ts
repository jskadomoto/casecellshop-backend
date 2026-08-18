import type { FastifyInstance } from 'fastify'
import { problemResponses } from '../problem.js'

const APP_VERSION = '0.1.0'

const HEALTH_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    status: { type: 'string' },
    uptime: { type: 'number' },
    version: { type: 'string' },
  },
  required: ['status', 'uptime', 'version'],
  additionalProperties: false,
}

export function registerHealthRoute(app: FastifyInstance): void {
  app.get(
    '/health',
    {
      schema: {
        response: {
          200: HEALTH_RESPONSE_SCHEMA,
          ...problemResponses('4xx', '5xx'),
        },
      },
    },
    async () => ({
      status: 'ok',
      uptime: process.uptime(),
      version: APP_VERSION,
    }),
  )
}
