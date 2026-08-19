import Fastify, { LogController } from 'fastify'
import type { FastifyBaseLogger, FastifyInstance } from 'fastify'
import type { DestinationStream } from 'pino'
import swagger from '@fastify/swagger'
import swaggerUi from '@fastify/swagger-ui'
import { buildContainer } from '../container.js'
import type { Container } from '../container.js'
import { registerCorrelation, resolveCorrelationId } from '../obs/correlation.js'
import { buildLogger } from '../obs/logger.js'
import { buildMetrics, registerMetrics } from '../obs/metrics.js'
import { registerProblemHandlers } from './problem.js'
import { registerCheckoutRoute } from './routes/checkout.js'
import { registerHealthRoute } from './routes/health.js'
import { registerOrdersRoute } from './routes/orders.js'
import { registerTestRoutes } from './routes/test.js'

export interface AppDeps {
  container?: Container
  loggerDestination?: DestinationStream
  enableTestRoutes?: boolean
}

export async function buildApp(deps: AppDeps = {}): Promise<FastifyInstance> {
  const container = deps.container ?? buildContainer()
  // Atribuição, não cast: se o Logger do pino deixar de satisfazer o contrato
  // do Fastify numa atualização, o typecheck quebra aqui em vez de em runtime.
  const logger: FastifyBaseLogger = buildLogger(deps.loggerDestination)
  const app: FastifyInstance = Fastify({
    loggerInstance: logger,
    genReqId: resolveCorrelationId,
    // Forma não deprecada de disableRequestLogging no fastify 5.12 (FSTDEP023):
    // o log de acesso é o nosso, no hook onResponse abaixo.
    logController: new LogController({ disableRequestLogging: true }),
  })

  registerCorrelation(app)
  registerProblemHandlers(app)
  registerMetrics(app, buildMetrics())

  app.addHook('onResponse', (request, reply, done) => {
    request.log.info(
      {
        method: request.method,
        route: request.routeOptions.url ?? 'unmatched',
        path: request.url,
        statusCode: reply.statusCode,
        durationMs: reply.elapsedTime,
      },
      'request completed',
    )
    done()
  })

  // Swagger antes das rotas: ele coleta os schemas conforme elas são registradas.
  await app.register(swagger, {
    openapi: {
      info: {
        title: 'CaseCellShop catalog & checkout',
        version: '0.1.0',
      },
    },
  })
  await app.register(swaggerUi, { routePrefix: '/docs' })

  registerHealthRoute(app)
  registerCheckoutRoute(app, container)
  registerOrdersRoute(app, container)
  if (deps.enableTestRoutes ?? process.env.NODE_ENV !== 'production') {
    registerTestRoutes(app)
  }

  await app.ready()
  return app
}
