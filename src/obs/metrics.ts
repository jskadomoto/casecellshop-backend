import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client'
import type { FastifyInstance } from 'fastify'

// Fontes dos gauges de profundidade, lidas a cada scrape via collect().
export interface MetricsSources {
  queueDepth: () => number
  dlqDepth: () => number
  outboxPending: () => number
}

export interface Metrics {
  registry: Registry
  httpRequestDuration: Histogram<'method' | 'route' | 'status_class'>
  checkoutRequests: Counter<'outcome'>
  erpCalls: Counter<'outcome'>
  ordersProcessed: Counter<'result'>
  cacheHits: Counter<'key_type'>
  cacheMisses: Counter<'key_type'>
  cacheStaleServed: Counter<string>
  cacheAgeSeconds: Histogram<'key_type'>
}

// Registry próprio, nunca o global: dois apps no mesmo processo (dois arquivos de
// teste, por exemplo) colidiriam com métrica duplicada no registry compartilhado.
// Labels só de enums fixos (outcome, result): sku, orderId e customerId nunca
// viram label, só campo de log — cardinalidade de métrica é finita por desenho.
export function buildMetrics(sources: MetricsSources): Metrics {
  const registry = new Registry()
  collectDefaultMetrics({ register: registry })
  const httpRequestDuration = new Histogram({
    name: 'http_request_duration_seconds',
    help: 'Duration of HTTP requests in seconds',
    labelNames: ['method', 'route', 'status_class'],
    registers: [registry],
  })
  const checkoutRequests = new Counter({
    name: 'checkout_requests_total',
    help: 'Checkout requests by domain outcome',
    labelNames: ['outcome'],
    registers: [registry],
  })
  const erpCalls = new Counter({
    name: 'erp_calls_total',
    help: 'Fake ERP invoice calls by outcome',
    labelNames: ['outcome'],
    registers: [registry],
  })
  const ordersProcessed = new Counter({
    name: 'orders_processed_total',
    help: 'Worker deliveries processed by result',
    labelNames: ['result'],
    registers: [registry],
  })
  const cacheHits = new Counter({
    name: 'cache_hits_total',
    help: 'Cache hits by key type',
    labelNames: ['key_type'],
    registers: [registry],
  })
  const cacheMisses = new Counter({
    name: 'cache_misses_total',
    help: 'Cache loader executions by key type',
    labelNames: ['key_type'],
    registers: [registry],
  })
  const cacheStaleServed = new Counter({
    name: 'cache_stale_served_total',
    help: 'Times a stale value was served because the loader failed',
    registers: [registry],
  })
  const cacheAgeSeconds = new Histogram({
    name: 'cache_age_seconds',
    help: 'Real age of served cache values in seconds',
    labelNames: ['key_type'],
    buckets: [1, 5, 15, 30, 60, 120, 300, 600, 1800],
    registers: [registry],
  })
  new Gauge({
    name: 'queue_depth',
    help: 'Messages ready for delivery (scheduled backoff excluded)',
    registers: [registry],
    collect() {
      this.set(sources.queueDepth())
    },
  })
  new Gauge({
    name: 'dlq_depth',
    help: 'Messages parked in the dead letter queue',
    registers: [registry],
    collect() {
      this.set(sources.dlqDepth())
    },
  })
  new Gauge({
    name: 'outbox_pending',
    help: 'Outbox events not yet relayed to the queue',
    registers: [registry],
    collect() {
      this.set(sources.outboxPending())
    },
  })
  return {
    registry,
    httpRequestDuration,
    checkoutRequests,
    erpCalls,
    ordersProcessed,
    cacheHits,
    cacheMisses,
    cacheStaleServed,
    cacheAgeSeconds,
  }
}

export function registerMetrics(app: FastifyInstance, metrics: Metrics): void {
  app.addHook('onResponse', (request, reply, done) => {
    metrics.httpRequestDuration.observe(
      {
        method: request.method,
        // Padrão da rota, nunca o path resolvido: path cru explodiria a cardinalidade.
        route: request.routeOptions.url ?? 'unmatched',
        status_class: `${Math.floor(reply.statusCode / 100)}xx`,
      },
      reply.elapsedTime / 1000,
    )
    done()
  })

  // Exceção ao contrato de response schema: a saída é texto Prometheus, não JSON.
  // Um schema { type: 'string' } deixaria o payload à mercê do fast-json-stringify
  // (aspas e quebras escapadas quebrariam o scraper); hide também o tira do OpenAPI.
  app.get(
    '/metrics',
    { schema: { hide: true } },
    async (_request, reply) => {
      void reply.type(metrics.registry.contentType)
      return metrics.registry.metrics()
    },
  )
}
