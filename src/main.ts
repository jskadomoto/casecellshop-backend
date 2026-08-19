import { buildContainer } from './container.js'
import { buildApp } from './http/app.js'

// Composition root: o container é montado aqui e entregue ao app — o mesmo
// caminho que os testes usam.
const app = await buildApp({ container: buildContainer() })

function shutdown(signal: NodeJS.Signals): void {
  app.log.info({ signal }, 'shutting down')
  void app.close().then(() => process.exit(0))
}

process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
process.on('unhandledRejection', (reason) => {
  app.log.error({ err: reason }, 'unhandled rejection')
  process.exit(1)
})

const port = Number(process.env.PORT ?? '3000')
const host = process.env.HOST ?? '0.0.0.0'
await app.listen({ port, host })
