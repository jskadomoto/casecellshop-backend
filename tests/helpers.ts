import { Writable } from 'node:stream'
import { buildContainer } from '../src/container.js'
import type { Container } from '../src/container.js'
import { buildApp } from '../src/http/app.js'

export type TestApp = Awaited<ReturnType<typeof buildApp>>

export interface TestContext {
  app: TestApp
  container: Container
  logLines: () => Array<Record<string, unknown>>
}

export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

// Monta o app real com um Writable coletando o NDJSON do pino, para os testes
// asseverarem sobre o log de verdade, não sobre um mock do logger. O container
// volta no retorno para os testes lerem o estoque depois da requisição.
export async function buildTestApp(container: Container = buildContainer()): Promise<TestContext> {
  let captured = ''
  const destination = new Writable({
    write(chunk, _encoding, callback) {
      captured += String(chunk)
      callback()
    },
  })
  // startWorker false: os testes dirigem relay e drain à mão, com clock fake,
  // em vez de esperar setInterval real.
  const app = await buildApp({
    container,
    loggerDestination: destination,
    enableTestRoutes: true,
    startWorker: false,
  })
  const logLines = (): Array<Record<string, unknown>> =>
    captured
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
  return { app, container, logLines }
}

// O hook onResponse roda depois que a resposta chega ao inject; um tick de
// setImmediate garante que a linha de log de acesso já foi escrita.
export function flushLogs(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}
