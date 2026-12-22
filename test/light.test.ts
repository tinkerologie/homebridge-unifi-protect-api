import { readFileSync } from 'node:fs'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  isUnderstoodLight,
  LED_LEVEL_MAX,
  ledLevelToPercent,
  LightAccessory,
  percentToLedLevel,
} from '../src/accessories/light.js'
import { WRITE_GRACE_MS } from '../src/accessories/write-grace.js'
import { C, FakeAccessory, FakeHapStatusError, hap, hapSet, S } from './fake-hap.js'

const lights = JSON.parse(readFileSync('test/fixtures/lights.json', 'utf8'))
const byName = (n: string) => lights.find((l: { name: string }) => l.name === n)

const api = { hap } as never
const log = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  success: vi.fn(),
}

function setup(
  device: Record<string, unknown>,
  options: {
    patchLight?: (id: string, patch: Record<string, unknown>) => Promise<unknown>
    now?: () => number
  } = {},
) {
  const patchLight = vi.fn(options.patchLight ?? (async () => ({})))
  const accessory = new FakeAccessory()
  const lightAccessory = new LightAccessory({
    api,
    log: log as never,
    accessory: accessory as never,
    writer: { patchLight },
    now: options.now,
  })
  const sync = (next: Record<string, unknown> = device) => lightAccessory.sync(next)
  sync()
  return {
    accessory,
    lightAccessory,
    sync,
    patchLight,
  }
}

describe('brightness mapping', () => {
  it('maps ledLevel (1-6) to a HomeKit percentage', () => {
    expect(ledLevelToPercent(1)).toBe(17)
    expect(ledLevelToPercent(3)).toBe(50)
    expect(ledLevelToPercent(LED_LEVEL_MAX)).toBe(100)
  })

  it('maps a HomeKit percentage back to a clamped ledLevel', () => {
    expect(percentToLedLevel(100)).toBe(6)
    expect(percentToLedLevel(50)).toBe(3)
    expect(percentToLedLevel(1)).toBe(1)
    expect(percentToLedLevel(0)).toBe(1)
    expect(percentToLedLevel(200)).toBe(6)
  })
})

describe('isUnderstoodLight', () => {
  it('is true for a real light payload', () => {
    expect(isUnderstoodLight(byName('Driveway Light'))).toBe(true)
  })

  it('is false for a degraded payload', () => {
    expect(isUnderstoodLight({ id: 'x' })).toBe(false)
    expect(isUnderstoodLight({ isLightOn: true, lightDeviceSettings: 'nope' })).toBe(false)
  })
})

describe('lightAccessory', () => {
  beforeEach(() => vi.clearAllMocks())

  it('builds a Lightbulb, a motion sensor and accessory information', () => {
    const device = byName('Driveway Light')
    const { accessory } = setup(device)

    expect(accessory.getServiceById(S.Lightbulb, 'light')).toBeDefined()
    expect(accessory.getServiceById(S.MotionSensor, 'light-motion')).toBeDefined()
    expect(accessory.getService(S.AccessoryInformation)?.valueOf_(C.SerialNumber)).toBe(device.mac)
    expect(accessory.getService(S.AccessoryInformation)?.valueOf_(C.Model)).toBe('light')
  })

  it('sanitizes and surrogate-safely bounds long light service names', () => {
    const { accessory } = setup({
      ...byName('Driveway Light'),
      name: `${'L'.repeat(47)}💡\n\u202Eextra`,
    })
    expect(accessory.getServiceById(S.Lightbulb, 'light')?.displayName).toBe('L'.repeat(47))
    expect(accessory.getServiceById(S.MotionSensor, 'light-motion')?.displayName).toBe(`${'L'.repeat(47)} Motion`)
  })

  it('reflects the current on, brightness and motion state', () => {
    const { accessory } = setup(byName('Backyard Light'))
    const bulb = accessory.getServiceById(S.Lightbulb, 'light')!
    const motion = accessory.getServiceById(S.MotionSensor, 'light-motion')!

    expect(bulb.valueOf_(C.On)).toBe(true)
    expect(bulb.valueOf_(C.Brightness)).toBe(100)
    expect(motion.valueOf_(C.MotionDetected)).toBe(true)
  })

  it('reads On from isLightOn, not the force-enable flag', () => {
    const device = {
      ...byName('Driveway Light'),
      isLightOn: true,
      isLightForceEnabled: false,
    }
    const { accessory } = setup(device)
    expect(accessory.getServiceById(S.Lightbulb, 'light')!.valueOf_(C.On)).toBe(true)
  })

  it('is idempotent — a second sync adds nothing and leaves working handlers', async () => {
    const { accessory, sync, patchLight } = setup(byName('Driveway Light'))
    const before = accessory.services.length
    const bulb = accessory.getServiceById(S.Lightbulb, 'light')!

    sync()
    sync()

    expect(accessory.services.length).toBe(before)
    expect(accessory.getServiceById(S.Lightbulb, 'light')).toBe(bulb)
    await bulb.getCharacteristic(C.On).setHandler!(true)
    expect(patchLight).toHaveBeenCalledTimes(1)
  })

  it('writes isLightForceEnabled and updates context optimistically on an On change', async () => {
    const { accessory, patchLight } = setup(byName('Driveway Light'))
    await accessory.getServiceById(S.Lightbulb, 'light')!.getCharacteristic(C.On).setHandler!(true)
    expect(patchLight).toHaveBeenCalledWith('light000000000000000001', { isLightForceEnabled: true })
    expect(accessory.context.device).toMatchObject({ isLightOn: true, isLightForceEnabled: true })
  })

  it('writes a mapped ledLevel and updates context optimistically on a Brightness change', async () => {
    const { accessory, patchLight } = setup(byName('Driveway Light'))
    await accessory.getServiceById(S.Lightbulb, 'light')!.getCharacteristic(C.Brightness).setHandler!(100)
    expect(patchLight).toHaveBeenCalledWith('light000000000000000001', {
      lightDeviceSettings: { ledLevel: 6 },
    })
    expect(accessory.context.device).toMatchObject({
      lightDeviceSettings: { ledLevel: 6 },
    })
  })

  it('merges On and Brightness writes inside Write Grace and yields once expired', async () => {
    let now = 0
    const device = byName('Driveway Light')
    const { accessory, sync } = setup(device, {
      now: () => now,
    })
    const bulb = accessory.getServiceById(S.Lightbulb, 'light')!

    expect(await hapSet(bulb.getCharacteristic(C.On), true)).toBe(0)
    now = 3_000
    expect(await hapSet(bulb.getCharacteristic(C.Brightness), 100)).toBe(0)

    // Stale Console payload inside Write Grace (window reset at t=3_000 -> active through 12_999).
    now = 3_000 + WRITE_GRACE_MS - 1
    sync({
      ...device,
      isLightOn: false,
      lightDeviceSettings: { ...device.lightDeviceSettings, ledLevel: 1 },
    })
    expect(bulb.valueOf_(C.On)).toBe(true)
    expect(bulb.valueOf_(C.Brightness)).toBe(100)

    // Once Write Grace expires, Console state wins.
    now = 3_000 + WRITE_GRACE_MS
    sync({
      ...device,
      isLightOn: false,
      lightDeviceSettings: { ...device.lightDeviceSettings, ledLevel: 1 },
    })
    expect(bulb.valueOf_(C.On)).toBe(false)
    expect(bulb.valueOf_(C.Brightness)).toBe(17)
  })

  it('clears Write Grace and detaches set handlers on dispose', async () => {
    const device = byName('Driveway Light')
    const { accessory, lightAccessory, sync } = setup(device, {
      now: () => 0,
    })
    const bulb = accessory.getServiceById(S.Lightbulb, 'light')!

    await hapSet(bulb.getCharacteristic(C.On), true)
    lightAccessory.dispose()

    expect(bulb.getCharacteristic(C.On).setHandler).toBeUndefined()
    expect(bulb.getCharacteristic(C.Brightness).setHandler).toBeUndefined()
    sync({ ...device, isLightOn: false })
    expect(bulb.valueOf_(C.On)).toBe(false)
  })

  it('reverts the switch when a write fails', async () => {
    const patchLight = vi.fn(async () => {
      throw new Error('console rejected it')
    })
    const { accessory } = setup(byName('Driveway Light'), { patchLight })
    const handler = accessory.getServiceById(S.Lightbulb, 'light')!.getCharacteristic(C.On).setHandler!

    await expect(handler(true)).rejects.toBeInstanceOf(FakeHapStatusError)
    expect(log.warn).toHaveBeenCalled()
  })

  it('writes no SerialNumber from a degraded payload', () => {
    const { accessory } = setup({ id: 'light000000000000000001', name: 'Driveway Light' })
    expect(accessory.getServiceById(S.Lightbulb, 'light')).toBeDefined()
    expect(accessory.getService(S.AccessoryInformation)?.valueOf_(C.SerialNumber)).toBeUndefined()
  })

  it('tolerates a degraded payload without throwing', () => {
    expect(() => setup({ id: 'x', lightDeviceSettings: 'nope', isLightOn: 'yes' })).not.toThrow()
  })
})

describe('a failed write', () => {
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const failing = async () => {
    throw new Error('console rejected it')
  }

  it.each([
    ['On', C.On, true],
    ['Brightness', C.Brightness, 50],
  ])('does not leave the light %s stuck on No Response', async (_name, type, value) => {
    const { accessory } = setup(lights[0], { patchLight: failing })
    const characteristic = accessory.getServiceById(S.Lightbulb, 'light')!.getCharacteristic(type)

    expect(await hapSet(characteristic, value)).toBe(-70402)
    await tick()

    expect(characteristic.statusCode).toBe(0)
  })

  it('disposes cleanly even when sync was never called', () => {
    const light = new LightAccessory({
      api,
      log: log as never,
      accessory: new FakeAccessory() as never,
      writer: {
        patchLight: vi.fn(async () => ({})),
      },
    })
    expect(() => light.dispose()).not.toThrow()
  })
})
