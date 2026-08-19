import Fastify, { LogController } from 'fastify'
import type { FastifyBaseLogger, FastifyInstance } from 'fastify'
import type { DestinationStream } from 'pino'
import swagger from '@fastify/swagger'
import swaggerUi from '@fastify/swagger-ui'
import { createOrderProcessor } from '../app/process-order.js'
import { createCache } from '../cache/get-or-set.js'
import type { Container } from '../container.js'
import { registerCorrelation, resolveCorrelationId } from '../obs/correlation.js'
import { buildLogger } from '../obs/logger.js'
import { buildMetrics, registerMetrics } from '../obs/metrics.js'
import { relayOutbox } from '../queue/relay.js'
import { registerProblemHandlers } from './problem.js'
import { registerCheckoutRoute } from './routes/checkout.js'
import { registerHealthRoute } from './routes/health.js'
import { registerOrdersRoute } from './routes/orders.js'
import { registerProductsRoute } from './routes/products.js'
import { registerTestConfigRoute } from './routes/test-config.js'
import { registerTestRoutes } from './routes/test.js'

// Intervalos curtos: o relay separa gravação de publicação; o drain entrega ao
// worker. Nos testes os dois são chamados à mão com clock fake (startWorker false).
const RELAY_INTERVAL_MS = 50
const WORKER_INTERVAL_MS = 50

export interface AppDeps {
  // Obrigatório: o composition root vive fora da camada HTTP, e produção e
  // testes montam o app pelo MESMO caminho — buildApp({ container: buildContainer() }).
  container: Container
  loggerDestination?: DestinationStream
  enableTestRoutes?: boolean
  startWorker?: boolean
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  // Atribuição, não cast: se o Logger do pino deixar de satisfazer o contrato
  // do Fastify numa atualização, o typecheck quebra aqui em vez de em runtime.
  const logger: FastifyBaseLogger = buildLogger(deps.loggerDestination)
  const container = deps.container
  const app: FastifyInstance = Fastify({
    loggerInstance: logger,
    genReqId: resolveCorrelationId,
    // Forma não deprecada de disableRequestLogging no fastify 5.12 (FSTDEP023):
    // o log de acesso é o nosso, no hook onResponse abaixo.
    logController: new LogController({ disableRequestLogging: true }),
  })

  registerCorrelation(app)
  registerProblemHandlers(app)
  const metrics = buildMetrics({
    queueDepth: () => container.queue.readyDepth(container.clock.nowMs()),
    dlqDepth: () => container.dlq.depth(),
    outboxPending: () => container.stores.outbox.unpublished(Number.MAX_SAFE_INTEGER).length,
  })
  registerMetrics(app, metrics)

  const cache = createCache({
    clock: container.clock,
    log: logger,
    metrics: {
      hits: metrics.cacheHits,
      misses: metrics.cacheMisses,
      staleServed: metrics.cacheStaleServed,
      ageSeconds: metrics.cacheAgeSeconds,
    },
  })

  const processor = createOrderProcessor({
    stores: container.stores,
    clock: container.clock,
    erp: container.erp,
    requeue: container.queue.publishDelayed,
    dlq: container.dlq,
    log: logger,
    metrics: { erpCalls: metrics.erpCalls, ordersProcessed: metrics.ordersProcessed },
  })
  // O resultado do handle é para os testes e para as métricas; a fila só
  // precisa do sinal de conclusão. O onError da inscrição liga bug do handler
  // ao log — falha de negócio o worker já trata por dentro.
  container.queue.subscribe(
    async (envelope) => {
      await processor.handle(envelope)
    },
    (envelope, error) => {
      logger.error(
        { eventId: envelope.eventId, correlationId: envelope.correlationId, err: error },
        'queue handler threw',
      )
    },
  )

  if (deps.startWorker ?? true) {
    const relayTimer = setInterval(() => {
      const published = relayOutbox(container.stores, container.queue, container.clock.nowMs())
      if (published > 0) logger.debug({ published }, 'outbox relayed')
    }, RELAY_INTERVAL_MS)
    const drainTimer = setInterval(() => {
      void container.queue.drain(container.clock.nowMs())
    }, WORKER_INTERVAL_MS)
    // Sem isso os testes penduram com setInterval vivo depois do close.
    app.addHook('onClose', (_instance, done) => {
      clearInterval(relayTimer)
      clearInterval(drainTimer)
      done()
    })
  }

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
  registerProductsRoute(app, container, cache)
  registerCheckoutRoute(app, container, metrics)
  registerOrdersRoute(app, container)
  // A guarda de produção da rota de config do ERP mora dentro dela mesma.
  registerTestConfigRoute(app, container.erp)
  if (deps.enableTestRoutes ?? process.env.NODE_ENV !== 'production') {
    registerTestRoutes(app)
  }

  await app.ready()
  return app
}
