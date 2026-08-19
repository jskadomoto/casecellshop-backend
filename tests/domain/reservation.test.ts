import { describe, expect, it } from 'vitest'
import type { Clock } from '../../src/domain/clock.js'
import {
  confirmReservation,
  createReservation,
  isExpired,
  releaseReservation,
  RESERVATION_TTL_MS,
} from '../../src/domain/reservation.js'
import type { Reservation } from '../../src/domain/reservation.js'

function heldReservation(nowMs: number, ttlMs?: number): Reservation {
  return createReservation(
    { id: 'res-1', orderId: 'order-1', lines: [{ sku: 'CASE-A', qty: 2 }] },
    nowMs,
    ttlMs,
  )
}

describe('expiration with a fake clock', () => {
  it('expires exactly at heldAt + ttl, never before, without any real timer', () => {
    let nowMs = 1_000_000
    const clock: Clock = { nowMs: () => nowMs }
    const reservation = heldReservation(clock.nowMs())
    expect(reservation.expiresAtMs).toBe(1_000_000 + RESERVATION_TTL_MS)

    nowMs += RESERVATION_TTL_MS - 1
    expect(isExpired(reservation, clock.nowMs())).toBe(false)

    nowMs += 1
    expect(isExpired(reservation, clock.nowMs())).toBe(true)
  })

  it('a custom ttl overrides the default', () => {
    const reservation = heldReservation(500, 1000)
    expect(reservation.expiresAtMs).toBe(1500)
  })

  it('only HELD reservations expire, even past expiresAt', () => {
    const reservation = heldReservation(0, 1000)
    const confirmed = confirmReservation(reservation)
    if (!confirmed.ok) throw new Error('unreachable')
    expect(isExpired(confirmed.value, 5000)).toBe(false)
  })
})

describe('reservation lifecycle', () => {
  it('starts HELD and confirms into CONFIRMED', () => {
    const reservation = heldReservation(0)
    expect(reservation.status).toBe('HELD')
    const confirmed = confirmReservation(reservation)
    if (!confirmed.ok) throw new Error('unreachable')
    expect(confirmed.value.status).toBe('CONFIRMED')
  })

  it('releases into RELEASED recording the reason', () => {
    const released = releaseReservation(heldReservation(0), 'reservation expired')
    if (!released.ok) throw new Error('unreachable')
    expect(released.value.status).toBe('RELEASED')
    expect(released.value.releasedReason).toBe('reservation expired')
  })

  it('CONFIRMED and RELEASED are terminal for both operations', () => {
    const confirmed = confirmReservation(heldReservation(0))
    const released = releaseReservation(heldReservation(0), 'test')
    if (!confirmed.ok || !released.ok) throw new Error('unreachable')

    for (const terminal of [confirmed.value, released.value]) {
      const reconfirm = confirmReservation(terminal)
      expect(reconfirm.ok).toBe(false)
      if (reconfirm.ok) throw new Error('unreachable')
      expect(reconfirm.error.code).toBe('RESERVATION_NOT_HELD')
      expect(reconfirm.error.meta.status).toBe(terminal.status)

      const rerelease = releaseReservation(terminal, 'again')
      expect(rerelease.ok).toBe(false)
      if (rerelease.ok) throw new Error('unreachable')
      expect(rerelease.error.code).toBe('RESERVATION_NOT_HELD')
    }
  })
})
