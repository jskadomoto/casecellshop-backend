import type { FastifyInstance } from 'fastify'
import type { FakeErpClient } from '../../erp/fake-erp-client.js'
import { problemResponses } from '../problem.js'

interface ErpConfigBody {
  latencyMs?: number
  transientFailureRate?: number
  permanentFailureRate?: number
}

const ERP_CONFIG_BODY_SCHEMA = {
  type: 'object',
  properties: {
    latencyMs: { type: 'integer', minimum: 0, maximum: 60000 },
    transientFailureRate: { type: 'number', minimum: 0, maximum: 1 },
    permanentFailureRate: { type: 'number', minimum: 0, maximum: 1 },
  },
  minProperties: 1,
  additionalProperties: false,
}

const ERP_CONFIG_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    latencyMs: { type: 'integer' },
    transientFailureRate: { type: 'number' },
    permanentFailureRate: { type: 'number' },
  },
  required: ['latencyMs', 'transientFailureRate', 'permanentFailureRate'],
  additionalProperties: false,
}

export function registerTestConfigRoute(app: FastifyInstance, erp: FakeErpClient): void {
  // A guarda mora AQUI, não em quem chama: registrar esta rota em produção
  // deixaria qualquer requisição derrubar o ERP ajustando a taxa de falha
  // para 1. A garantia não pode depender de quem compõe o app lembrar dela.
  if (process.env.NODE_ENV === 'production') {
    app.log.info({ route: '/_test/erp-config' }, 'test route omitted in production')
    return
  }

  app.post<{ Body: ErpConfigBody }>(
    '/_test/erp-config',
    {
      schema: {
        summary: 'Adjust the fake ERP latency and failure rates at runtime',
        tags: ['testing'],
        body: ERP_CONFIG_BODY_SCHEMA,
        response: {
          200: ERP_CONFIG_RESPONSE_SCHEMA,
          ...problemResponses('4xx', '5xx'),
        },
      },
    },
    async (request) => erp.setConfig(request.body),
  )
}
