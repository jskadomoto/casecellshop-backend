import { Writable } from 'node:stream'
import { buildApp } from '../src/http/app.js'

export type TestApp = Awaited<ReturnType<typeof buildApp>>

export interface TestContext {
  app: TestApp
  logLines: () => Array<Record<string, unknown>>
}

export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

// Monta o app real com um Writable coletando o NDJSON do pino, para os testes
// asseverarem sobre o log de verdade, não sobre um mock do logger.
export async function buildTestApp(): Promise<TestContext> {
  let captured = ''
  const destination = new Writable({
    write(chunk, _encoding, callback) {
      captured += String(chunk)
      callback()
    },
  })
  const app = await buildApp({ loggerDestination: destination, enableTestRoutes: true })
  const logLines = (): Array<Record<string, unknown>> =>
    captured
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
  return { app, logLines }
}

// O hook onResponse roda depois que a resposta chega ao inject; um tick de
// setImmediate garante que a linha de log de acesso já foi escrita.
export function flushLogs(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}
