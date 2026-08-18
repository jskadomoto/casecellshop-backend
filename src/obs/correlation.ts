import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'

interface CorrelationContext {
  correlationId: string
}

const storage = new AsyncLocalStorage<CorrelationContext>()

// O valor vindo do cliente termina em toda linha de log e num header de resposta,
// então só entra se casar com um formato conservador; fora disso cai para randomUUID.
const CORRELATION_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/

export function resolveCorrelationId(req: {
  headers: Record<string, string | string[] | undefined>
}): string {
  const raw = req.headers['x-correlation-id']
  const candidate = Array.isArray(raw) ? raw[0] : raw
  if (candidate !== undefined && CORRELATION_ID_PATTERN.test(candidate)) {
    return candidate
  }
  return randomUUID()
}

export function runWithContext<T>(correlationId: string, fn: () => T): T {
  return storage.run({ correlationId }, fn)
}

export function getCorrelationId(): string | undefined {
  return storage.getStore()?.correlationId
}

export function registerCorrelation(app: FastifyInstance): void {
  app.addHook('onRequest', (request, reply, done) => {
    void reply.header('x-correlation-id', request.id)
    // done() é chamado DENTRO do run: todo o resto do ciclo da requisição herda o
    // contexto por continuação. enterWith vazaria o contexto entre requisições.
    runWithContext(request.id, done)
  })
}
