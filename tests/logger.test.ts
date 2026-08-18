import { Writable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runWithContext } from '../src/obs/correlation.js'
import { buildLogger } from '../src/obs/logger.js'

function captureLogger() {
  let captured = ''
  const destination = new Writable({
    write(chunk, _encoding, callback) {
      captured += String(chunk)
      callback()
    },
  })
  const logger = buildLogger(destination)
  const lines = (): Array<Record<string, unknown>> =>
    captured
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
  return { logger, lines }
}

describe('logger', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('emits a line without correlationId outside request scope, with iso time and no pid/hostname', () => {
    const { logger, lines } = captureLogger()
    logger.info('outside request scope')
    const [line] = lines()
    expect(line).toBeDefined()
    expect(line?.msg).toBe('outside request scope')
    expect(line && 'correlationId' in line).toBe(false)
    expect(line && 'pid' in line).toBe(false)
    expect(line && 'hostname' in line).toBe(false)
    expect(line?.time).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}/)
  })

  it('injects correlationId when logging inside a correlation context', () => {
    const { logger, lines } = captureLogger()
    runWithContext('unit-context-id-000001', () => {
      logger.info('inside context')
    })
    const [line] = lines()
    expect(line?.correlationId).toBe('unit-context-id-000001')
  })

  it('honors LOG_LEVEL from the environment, suppressing lines below it', () => {
    vi.stubEnv('LOG_LEVEL', 'warn')
    const { logger, lines } = captureLogger()
    logger.info('must be suppressed')
    logger.warn('must be emitted')
    const emitted = lines()
    expect(emitted).toHaveLength(1)
    expect(emitted[0]?.msg).toBe('must be emitted')
  })

  it('defaults to level info when built without destination', () => {
    expect(buildLogger().level).toBe('info')
  })
})
