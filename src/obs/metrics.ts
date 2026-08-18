import { Histogram, Registry, collectDefaultMetrics } from 'prom-client'
import type { FastifyInstance } from 'fastify'

export interface Metrics {
  registry: Registry
  httpRequestDuration: Histogram<'method' | 'route' | 'status_class'>
}

// Registry próprio, nunca o global: dois apps no mesmo processo (dois arquivos de
// teste, por exemplo) colidiriam com métrica duplicada no registry compartilhado.
export function buildMetrics(): Metrics {
  const registry = new Registry()
  collectDefaultMetrics({ register: registry })
  const httpRequestDuration = new Histogram({
    name: 'http_request_duration_seconds',
    help: 'Duration of HTTP requests in seconds',
    labelNames: ['method', 'route', 'status_class'],
    registers: [registry],
  })
  return { registry, httpRequestDuration }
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
