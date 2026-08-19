import { describe, expect, it } from 'vitest'
import { systemClock } from '../../src/domain/clock.js'

describe('systemClock', () => {
  it('reads the current wall time in milliseconds', () => {
    const before = Date.now()
    const now = systemClock.nowMs()
    const after = Date.now()
    expect(now).toBeGreaterThanOrEqual(before)
    expect(now).toBeLessThanOrEqual(after)
  })
})
