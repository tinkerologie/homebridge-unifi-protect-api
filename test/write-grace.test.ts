import { describe, expect, it, vi } from 'vitest'
import {
  bindOnSet,
  boundedName,
  deviceLabel,
  isRecord,
  record,
  safeText,
  syncAccessoryInfo,
} from '../src/accessories/accessory-helpers.js'
import { WRITE_GRACE_MS, WriteGrace } from '../src/accessories/write-grace.js'
import { C, FakeAccessory, FakeHapStatusError, hap, hapSet, S } from './fake-hap.js'

describe('writeGrace', () => {
  it('returns undefined when empty and leaves payloads untouched', () => {
    const grace = new WriteGrace<{ on: boolean }>({
      now: () => 0,
    })
    const device = {
      id: 'cam1',
      ledSettings: { isEnabled: false },
    }

    expect(grace.current()).toBeUndefined()
    expect(grace.apply(device, (d, v) => ({
      ...d,
      ledSettings: { isEnabled: v.on },
    }))).toBe(device)
  })

  it('overlays a recorded write throughout the 10-second window and expires at the boundary', () => {
    let now = 1_000
    const grace = new WriteGrace<{ on: boolean }>({
      now: () => now,
    })
    const overlay = (device: { on: boolean }, recent: { on: boolean }) => ({ ...device, on: recent.on })

    grace.record({ on: true })
    expect(grace.current()).toEqual({ on: true })
    expect(grace.apply({ on: false }, overlay)).toEqual({ on: true })

    now = 1_000 + WRITE_GRACE_MS - 1
    expect(grace.apply({ on: false }, overlay)).toEqual({ on: true })

    now = 1_000 + WRITE_GRACE_MS
    expect(grace.current()).toBeUndefined()
    const stale = { on: false }
    expect(grace.apply(stale, overlay)).toBe(stale)
  })

  it('merges partial updates while active and starts fresh after expiry', () => {
    let now = 0
    const grace = new WriteGrace<{ on?: boolean, level?: number }>({
      now: () => now,
    })

    grace.update(prev => ({ ...prev, on: true }))
    now = 3_000
    grace.update(prev => ({ ...prev, level: 5 }))
    expect(grace.current()).toEqual({ on: true, level: 5 })

    // Window was reset at t=3_000, so t=12_999 is still active.
    now = 12_999
    expect(grace.current()).toEqual({ on: true, level: 5 })

    // At t=13_000 it has expired, so a new update does not carry the old `on`.
    now = 13_000
    grace.update(prev => ({ ...prev, level: 2 }))
    expect(grace.current()).toEqual({ level: 2 })
  })

  it('clears an active entry on demand', () => {
    const grace = new WriteGrace<{ volume: number }>({
      now: () => 0,
    })
    grace.record({ volume: 40 })
    grace.clear()
    expect(grace.current()).toBeUndefined()
  })
})

describe('accessory helpers', () => {
  it('distinguishes plain objects from primitives, null, and arrays', () => {
    expect(isRecord({ a: 1 })).toBe(true)
    expect(isRecord(null)).toBe(false)
    expect(isRecord([])).toBe(false)
    expect(isRecord('text')).toBe(false)
    expect(record('nope')).toEqual({})
    expect(record({ a: 1 })).toEqual({ a: 1 })
  })

  it('sanitizes control and bidi characters and truncates without splitting surrogate pairs', () => {
    expect(safeText('Front\n\u001B[31mDoor\u202E')).toBe('Front [31mDoor')
    // 47 ASCII chars + 2-unit emoji = 49 UTF-16 code units; truncating to 48
    // must drop the whole emoji rather than leaving a lone high surrogate.
    const emojiName = `${'A'.repeat(47)}🚨`
    const bounded = boundedName(emojiName, 48)
    expect(bounded).toBe('A'.repeat(47))
    expect(bounded.length).toBe(47)

    expect(deviceLabel({ name: `  ${emojiName}  ` }, 'Camera')).toBe('A'.repeat(47))
    expect(deviceLabel({ name: '\n\t\u202E' }, 'Light')).toBe('Light')
    expect(deviceLabel({ name: 42 }, 'Chime')).toBe('Chime')
  })

  it('writes AccessoryInformation only when understood', () => {
    const api = { hap } as never
    const accessory = new FakeAccessory()

    syncAccessoryInfo(api, accessory as never, { id: 'cam1' }, false, { defaultModel: 'camera' })
    expect(accessory.getService(S.AccessoryInformation)).toBeDefined()
    expect(accessory.getService(S.AccessoryInformation)?.valueOf_(C.SerialNumber)).toBeUndefined()

    syncAccessoryInfo(
      api,
      accessory as never,
      { id: 'cam1', modelKey: 'camera', mac: 'AA:BB:CC' },
      true,
      { defaultModel: 'camera' },
    )
    const info = accessory.getService(S.AccessoryInformation)!
    expect(info.valueOf_(C.Manufacturer)).toBe('Ubiquiti')
    expect(info.valueOf_(C.Model)).toBe('camera')
    expect(info.valueOf_(C.SerialNumber)).toBe('AA:BB:CC')
  })

  it('standardizes onSet error logging and HapStatusError recovery via bindOnSet', async () => {
    const api = { hap } as never
    const log = {
      warn: vi.fn(),
    } as never
    const accessory = new FakeAccessory()
    const characteristic = accessory.addService(S.Switch, 'LED', 'led').getCharacteristic(C.On)
    characteristic.value = true

    const err = Object.assign(new Error('rejected'), {
      cause: { apiKey: 'secret-key' },
    })
    bindOnSet(api, log, characteristic as never, reason => `Failed: ${reason}`, async () => {
      throw err
    })

    await expect(characteristic.setHandler!(false)).rejects.toBeInstanceOf(FakeHapStatusError)
    expect(await hapSet(characteristic, false)).toBe(-70402)
    await new Promise(resolve => setImmediate(resolve))
    expect(characteristic.statusCode).toBe(0)
    expect((log as unknown as { warn: ReturnType<typeof vi.fn> }).warn).toHaveBeenCalledWith('Failed: rejected')
  })
})
