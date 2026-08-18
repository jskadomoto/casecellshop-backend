import { pino, stdSerializers, stdTimeFunctions } from 'pino'
import type { DestinationStream, Logger, LoggerOptions } from 'pino'
import { getCorrelationId } from './correlation.js'

// O destination opcional existe para os testes capturarem o NDJSON real.
export function buildLogger(destination?: DestinationStream): Logger {
  const options: LoggerOptions = {
    level: process.env.LOG_LEVEL ?? 'info',
    base: undefined,
    timestamp: stdTimeFunctions.isoTime,
    serializers: { err: stdSerializers.err },
    mixin() {
      const correlationId = getCorrelationId()
      return correlationId === undefined ? {} : { correlationId }
    },
  }
  return destination === undefined ? pino(options) : pino(options, destination)
}
