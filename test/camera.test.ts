import type { SensorSubtype } from '../src/accessories/sensors.js'
import { readFileSync } from 'node:fs'
import { inspect } from 'node:util'
import hapReal from '@homebridge/hap-nodejs'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { applyChange, CameraAccessory, clearTrackedSensors, desiredSubtypes } from '../src/accessories/camera.js'
import { isSensorSubtype, SENSOR_DESCRIPTORS, SENSOR_SUBTYPES } from '../src/accessories/sensors.js'
import { WRITE_GRACE_MS } from '../src/accessories/write-grace.js'
import { C, FakeAccessory, FakeHapStatusError, hap, hapSet, S } from './fake-hap.js'

const cameras = JSON.parse(readFileSync('test/fixtures/cameras.json', 'utf8'))
const byName = (n: string) => cameras.find((c: { name: string }) => c.name === n)

describe('desiredSubtypes', () => {
  it('exposes only the detection types enabled on each real camera', () => {
    expect(desiredSubtypes(byName('Doorbell')).sort()).toEqual(
      [
        'detect-animal',
        'detect-package',
        'detect-person',
        'detect-vehicle',
        'led',
        'motion',
        'ring',
      ].sort(),
    )
    // Backyard supports vehicle but has it disabled in Protect, so no Vehicle sensor.
    expect(desiredSubtypes(byName('Backyard'))).not.toContain('detect-vehicle')
    expect(desiredSubtypes(byName('Backyard'))).toContain('detect-person')
  })

  it('omits the LED switch on a camera without a status LED', () => {
    expect(desiredSubtypes(byName('Sidegate'))).not.toContain('led')
    expect(desiredSubtypes(byName('Garage'))).toContain('led')
  })

  it('only the doorbell gets a ring service', () => {
    expect(desiredSubtypes(byName('Doorbell'))).toContain('ring')
    for (const n of [
      'Backyard',
      'Driveway',
      'Sidegate',
      'Garage',
    ])
      expect(desiredSubtypes(byName(n)), n).not.toContain('ring')
  })

  // SYNTHESIZED: audio detection is disabled on every camera on this hardware and
  // Task 0 captured no audio event, so the enabled state is constructed here.
  it('audio sensors appear only once enabled in Protect', () => {
    const camera = {
      ...byName('Garage'),
      smartDetectSettings: {
        objectTypes: ['person'],
        audioTypes: ['alrmSmoke', 'alrmBark'],
      },
    }
    const subtypes = desiredSubtypes(camera)
    expect(subtypes).toContain('audio-alrmSmoke')
    // Bark has no native HomeKit service and must not be exposed.
    expect(subtypes).not.toContain('audio-alrmBark')
  })

  it('ignores an unknown detection type from a firmware update', () => {
    const camera = {
      smartDetectSettings: {
        objectTypes: ['person', 'unicorn'],
      },
    }
    expect(desiredSubtypes(camera)).toEqual(['motion', 'detect-person'])
  })

  it('tolerates a degraded payload with fields missing', () => {
    expect(() => desiredSubtypes({ id: 'x' })).not.toThrow()
    expect(desiredSubtypes({ id: 'x' })).toEqual(['motion'])
    // A degraded payload can carry the wrong *type*, not just a missing field.
    expect(() => desiredSubtypes({ smartDetectSettings: 'nope', featureFlags: [] })).not.toThrow()
    expect(desiredSubtypes({
      smartDetectSettings: {
        objectTypes: [1, null, 'person'],
      },
    })).toEqual(['motion', 'detect-person'])
  })
})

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
    patchCamera?: (id: string, patch: Record<string, unknown>) => Promise<unknown>
    now?: () => number
  } = {},
) {
  const patchCamera = vi.fn(options.patchCamera ?? (async () => ({})))
  const accessory = new FakeAccessory()
  const cameraAccessory = new CameraAccessory({
    api,
    log: log as never,
    accessory: accessory as never,
    writer: { patchCamera },
    now: options.now,
  })
  const sync = (next: Record<string, unknown> = device) => cameraAccessory.sync(next)
  sync()
  return {
    accessory,
    cameraAccessory,
    sync,
    patchCamera,
  }
}

const subtypesOf = (a: FakeAccessory) => a.services.map(s => s.subtype).filter(Boolean).sort()

describe('cameraAccessory', () => {
  beforeEach(() => vi.clearAllMocks())

  it('keeps bounded surrogate-safe sanitized service prefixes and stable subtypes for long names', () => {
    const device = byName('Doorbell')
    const { accessory } = setup({
      ...device,
      name: `${'A'.repeat(47)}🚨\n\u202Eextra`,
      smartDetectSettings: {
        ...device.smartDetectSettings,
        objectTypes: ['licensePlate'],
      },
    })
    for (const [type, subtype, suffix] of [
      [S.MotionSensor, 'detect-licensePlate', 'License Plate'],
      [S.Doorbell, 'ring', 'Doorbell'],
      [S.Switch, 'led', 'Status LED'],
    ] as const) {
      expect(accessory.getServiceById(type, subtype)?.displayName).toBe(`${'A'.repeat(47)} ${suffix}`)
    }
  })

  it('builds exactly the desired set plus accessory information', () => {
    const device = byName('Doorbell')
    const { accessory } = setup(device)

    expect(subtypesOf(accessory)).toEqual(desiredSubtypes(device).sort())
    expect(accessory.getService(S.AccessoryInformation)).toBeDefined()
    expect(accessory.getService(S.AccessoryInformation)?.valueOf_(C.SerialNumber)).toBe(device.mac)
    expect(accessory.getServiceById(S.Doorbell, 'ring')).toBeDefined()
    expect(accessory.getServiceById(S.Switch, 'led')).toBeDefined()
    expect(accessory.getServiceById(S.MotionSensor, 'detect-person')).toBeDefined()
  })

  it('is idempotent — a second sync adds nothing and leaves one working LED handler', async () => {
    const { accessory, sync, patchCamera } = setup(byName('Doorbell'))
    const before = accessory.services.length
    const led = accessory.getServiceById(S.Switch, 'led')!

    sync()
    sync()

    expect(accessory.services.length).toBe(before)
    expect(accessory.getServiceById(S.Switch, 'led')).toBe(led)
    await led.getCharacteristic(C.On).setHandler!(true)
    expect(patchCamera).toHaveBeenCalledTimes(1)
  })

  it('removes exactly the disabled type and leaves every other service intact', () => {
    const device = {
      ...byName('Driveway'),
    } as Record<string, unknown>
    const { accessory, sync } = setup(device)
    expect(subtypesOf(accessory)).toContain('detect-vehicle')
    const motion = accessory.getServiceById(S.MotionSensor, 'motion')!

    device.smartDetectSettings = {
      objectTypes: ['person', 'animal'],
      audioTypes: [],
    }
    sync()

    expect(subtypesOf(accessory)).toEqual([
      'detect-animal',
      'detect-person',
      'led',
      'motion',
    ])
    expect(accessory.getServiceById(S.MotionSensor, 'motion')).toBe(motion)
    expect(accessory.getService(S.AccessoryInformation)).toBeDefined()
  })

  it('removes nothing when a degraded payload arrives for a populated accessory', () => {
    const { accessory, sync } = setup(byName('Doorbell'))
    const before = [...accessory.services]
    expect(subtypesOf(accessory).length).toBe(7)

    for (const degraded of [
      { id: byName('Doorbell').id, name: 'Doorbell' },
      {
        ...byName('Doorbell'),
        smartDetectSettings: undefined,
      },
      {
        ...byName('Doorbell'),
        featureFlags: 'renamed-by-firmware',
      },
      {
        ...byName('Doorbell'),
        smartDetectSettings: [],
        featureFlags: [],
      },
      {
        ...byName('Doorbell'),
        smartDetectSettings: {},
        featureFlags: {},
      },
      {
        ...byName('Doorbell'),
        smartDetectSettings: {
          objectTypeList: ['person'],
          audioTypes: [],
        },
      },
      {
        ...byName('Doorbell'),
        featureFlags: { hasSpeaker: true },
      },
    ]) {
      sync(degraded as Record<string, unknown>)
      expect(accessory.services, JSON.stringify(degraded).slice(0, 60)).toEqual(before)
      expect(accessory.getService(S.AccessoryInformation)?.valueOf_(C.SerialNumber), 'SerialNumber').toBe(byName('Doorbell').mac)
    }

    expect(log.warn).toHaveBeenCalled()
    expect(JSON.stringify(log.warn.mock.calls)).toContain('keeping its existing sensors')
  })

  it('still removes when the payload is understood and simply has nothing enabled', () => {
    const { accessory, sync } = setup(byName('Doorbell'))

    sync({
      ...byName('Doorbell'),
      smartDetectSettings: { objectTypes: [], audioTypes: [] },
    })

    expect(subtypesOf(accessory)).toEqual(['led', 'motion', 'ring'])
  })

  it('leaves services owned by other modules alone', () => {
    const { accessory, sync } = setup(byName('Driveway'))
    const foreign = accessory.addService(S.Switch, 'Streaming', 'camera-stream')

    sync()
    sync({
      ...byName('Driveway'),
      smartDetectSettings: { objectTypes: [], audioTypes: [] },
    })

    expect(accessory.getServiceById(S.Switch, 'camera-stream')).toBe(foreign)
  })

  it('never removes a subtype-less service such as accessory information', () => {
    const { accessory, sync } = setup({ id: 'x' })
    sync()
    expect(accessory.getService(S.AccessoryInformation)).toBeDefined()
    expect(subtypesOf(accessory)).toEqual(['motion'])
  })

  it('names a service once at creation, never rewrites it, and never writes ConfiguredName', () => {
    const { accessory, sync } = setup(byName('Garage'))
    const motion = accessory.getServiceById(S.MotionSensor, 'motion')!
    expect(motion.displayName).toBe('Garage Motion')

    sync()
    sync({
      ...byName('Garage'),
      name: 'Back Door',
    })

    expect(accessory.getServiceById(S.MotionSensor, 'motion')).toBe(motion)
    expect(motion.displayName).toBe('Garage Motion')
    expect(motion.characteristics.has(C.ConfiguredName)).toBe(false)
  })

  it('names services from the device but falls back when the name is unusable', () => {
    const { accessory } = setup({ id: 'x', name: '   ' })
    expect(accessory.getServiceById(S.MotionSensor, 'motion')?.displayName).toBe('Camera Motion')
  })

  it('writes the LED PATCH payload through to Protect, updates context optimistically, and rejects on refusal', async () => {
    const patchCamera = vi.fn(async () => ({}))
    const { accessory } = setup({
      ...byName('Backyard'),
    }, { patchCamera })
    const on = accessory.getServiceById(S.Switch, 'led')!.getCharacteristic(C.On)
    expect(on.value).toBe(true)

    const fire = (value: unknown) => Promise.resolve(on.setHandler!(value))
    await fire(false)
    expect(patchCamera).toHaveBeenCalledWith(byName('Backyard').id, {
      ledSettings: { isEnabled: false },
    })
    expect((accessory.context.device as { ledSettings: { isEnabled: boolean } }).ledSettings.isEnabled).toBe(false)

    const secret = 'sk-live-DO-NOT-LOG-9f3b21'
    const refusal = new Error('403 from Protect')
    ;(refusal as Error & { cause?: unknown }).cause = {
      apiKey: secret,
      headers: { 'x-api-key': secret },
    }
    patchCamera.mockRejectedValueOnce(refusal)
    await expect(fire(true)).rejects.toBeInstanceOf(FakeHapStatusError)

    const calls = [
      ...log.warn.mock.calls,
      ...log.error.mock.calls,
      ...log.info.mock.calls,
      ...log.debug.mock.calls,
    ]
    expect(log.warn).toHaveBeenCalled()
    expect(JSON.stringify(log.warn.mock.calls)).toContain('403 from Protect')
    for (const call of calls) {
      for (const arg of call)
        expect(typeof arg, JSON.stringify(String(arg)).slice(0, 60)).toBe('string')
      expect(call.map(a => inspect(a, { depth: 10 })).join(' ')).not.toContain(secret)
    }
  })

  it('holds the optimistic LED state across stale syncs during Write Grace and yields after expiry', async () => {
    let now = 0
    const doorbell = byName('Doorbell')
    const { accessory, sync } = setup(doorbell, {
      now: () => now,
    })
    const on = accessory.getServiceById(S.Switch, 'led')!.getCharacteristic(C.On)
    expect(on.value).toBe(false)

    expect(await hapSet(on, true)).toBe(0)

    // Stale Console snapshot or deviceUpdate arriving inside the 10-second Write Grace window.
    now = WRITE_GRACE_MS - 1
    sync({
      ...doorbell,
      ledSettings: { isEnabled: false },
    })
    expect(on.value).toBe(true)
    expect((accessory.context.device as { ledSettings: { isEnabled: boolean } }).ledSettings.isEnabled).toBe(true)

    // Once Write Grace expires, Console state takes over again.
    now = WRITE_GRACE_MS
    sync({
      ...doorbell,
      ledSettings: { isEnabled: false },
    })
    expect(on.value).toBe(false)
    expect((accessory.context.device as { ledSettings: { isEnabled: boolean } }).ledSettings.isEnabled).toBe(false)
  })

  it('clears Write Grace and detaches the LED set handler on dispose', async () => {
    const doorbell = byName('Doorbell')
    const { accessory, cameraAccessory, sync } = setup(doorbell, {
      now: () => 0,
    })
    const on = accessory.getServiceById(S.Switch, 'led')!.getCharacteristic(C.On)

    await hapSet(on, true)
    cameraAccessory.dispose()

    expect(on.setHandler).toBeUndefined()
    // Syncing after dispose sees no active Write Grace.
    sync({
      ...doorbell,
      ledSettings: { isEnabled: false },
    })
    expect(on.value).toBe(false)
  })
})

describe('applyChange', () => {
  const device = byName('Doorbell')

  it('sets motion on the plain and per-type motion sensors', () => {
    const { accessory } = setup(device)

    applyChange(api, accessory as never, { deviceId: device.id, subtype: 'motion', active: true })
    applyChange(api, accessory as never, { deviceId: device.id, subtype: 'detect-person', active: true })
    expect(accessory.getServiceById(S.MotionSensor, 'motion')?.valueOf_(C.MotionDetected)).toBe(true)
    expect(accessory.getServiceById(S.MotionSensor, 'detect-person')?.valueOf_(C.MotionDetected)).toBe(true)

    applyChange(api, accessory as never, { deviceId: device.id, subtype: 'motion', active: false })
    expect(accessory.getServiceById(S.MotionSensor, 'motion')?.valueOf_(C.MotionDetected)).toBe(false)
  })

  it('fires a doorbell press only on the active edge', () => {
    const { accessory } = setup(device)
    const ring = accessory.getServiceById(S.Doorbell, 'ring')!

    applyChange(api, accessory as never, { deviceId: device.id, subtype: 'ring', active: false })
    expect(ring.valueOf_(C.ProgrammableSwitchEvent)).toBeUndefined()

    applyChange(api, accessory as never, { deviceId: device.id, subtype: 'ring', active: true })
    expect(ring.valueOf_(C.ProgrammableSwitchEvent)).toBe(C.ProgrammableSwitchEvent.SINGLE_PRESS)
  })

  // SYNTHESIZED: no audio event exists in the fixtures — the shape is constructed.
  it('sets smoke and carbon monoxide both ways', () => {
    const audio = {
      ...device,
      smartDetectSettings: {
        objectTypes: [],
        audioTypes: ['alrmSmoke', 'alrmCmonx'],
      },
    }
    const { accessory } = setup(audio)
    const smoke = accessory.getServiceById(S.SmokeSensor, 'audio-alrmSmoke')!
    const co = accessory.getServiceById(S.CarbonMonoxideSensor, 'audio-alrmCmonx')!

    applyChange(api, accessory as never, { deviceId: device.id, subtype: 'audio-alrmSmoke', active: true })
    applyChange(api, accessory as never, { deviceId: device.id, subtype: 'audio-alrmCmonx', active: true })
    expect(smoke.valueOf_(C.SmokeDetected)).toBe(C.SmokeDetected.SMOKE_DETECTED)
    expect(co.valueOf_(C.CarbonMonoxideDetected)).toBe(C.CarbonMonoxideDetected.CO_LEVELS_ABNORMAL)

    applyChange(api, accessory as never, { deviceId: device.id, subtype: 'audio-alrmSmoke', active: false })
    applyChange(api, accessory as never, { deviceId: device.id, subtype: 'audio-alrmCmonx', active: false })
    expect(smoke.valueOf_(C.SmokeDetected)).toBe(C.SmokeDetected.SMOKE_NOT_DETECTED)
    expect(co.valueOf_(C.CarbonMonoxideDetected)).toBe(C.CarbonMonoxideDetected.CO_LEVELS_NORMAL)
  })

  it('rejects non-sensor subtypes like led at the type level and in the subtype guard', () => {
    expect(isSensorSubtype('led')).toBe(false)
    expect(isSensorSubtype('__proto__')).toBe(false)
    expect(isSensorSubtype('nonsense')).toBe(false)
    for (const subtype of SENSOR_SUBTYPES) {
      expect(isSensorSubtype(subtype)).toBe(true)
      expect(SENSOR_DESCRIPTORS[subtype].subtype).toBe(subtype)
    }
    // Compile-time check: 'led' is not a SensorSubtype, eliminating the old runtime guard.
    // @ts-expect-error -- 'led' is a switch service subtype, never a SensorSubtype.
    const invalid: SensorSubtype = 'led'
    expect(invalid).toBe('led')
  })

  it('ignores a valid sensor subtype with no service without throwing', () => {
    const { accessory } = setup(byName('Sidegate'))
    const absent: SensorSubtype[] = [
      'detect-vehicle',
      'detect-animal',
      'detect-package',
      'detect-licensePlate',
      'detect-face',
      'ring',
      'audio-alrmSmoke',
      'audio-alrmCmonx',
    ]

    for (const subtype of absent)
      expect(() => applyChange(api, accessory as never, { deviceId: 'x', subtype, active: true }), subtype).not.toThrow()

    expect(subtypesOf(accessory)).toEqual(['detect-person', 'motion'])
  })

  it('builds and drives all camera sensor services on real HAP-NodeJS 2.4 without warnings', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const realApi = { hap: hapReal } as never
      const realAccessory = new hapReal.Accessory('All Sensors', hapReal.uuid.generate('all-sensors-cam'))
      const cameraAccessory = new CameraAccessory({
        api: realApi,
        log: log as never,
        accessory: realAccessory as never,
        writer: {
          patchCamera: vi.fn(async () => ({})),
        },
      })
      cameraAccessory.sync({
        ...byName('Doorbell'),
        smartDetectSettings: {
          objectTypes: [
            'person',
            'vehicle',
            'animal',
            'package',
            'licensePlate',
            'face',
          ],
          audioTypes: ['alrmSmoke', 'alrmCmonx'],
        },
        featureFlags: { hasSpeaker: true, hasLedStatus: true },
      })

      for (const subtype of SENSOR_SUBTYPES) {
        applyChange(realApi, realAccessory as never, { deviceId: 'cam1', subtype, active: true })
        applyChange(realApi, realAccessory as never, { deviceId: 'cam1', subtype, active: false })
      }
      clearTrackedSensors(realApi, realAccessory as never)
      expect(warnSpy).not.toHaveBeenCalled()
    }
    finally {
      warnSpy.mockRestore()
    }
  })
})

describe('clearTrackedSensors', () => {
  it('clears every tracker-owned sensor and leaves everything else alone', () => {
    const accessory = new FakeAccessory()
    const motion = accessory.addService(S.MotionSensor, 'Motion', 'motion').setCharacteristic(C.MotionDetected, true)
    const person = accessory.addService(S.MotionSensor, 'Person', 'detect-person').setCharacteristic(C.MotionDetected, true)
    const smoke = accessory.addService(S.SmokeSensor, 'Smoke', 'audio-alrmSmoke').setCharacteristic(C.SmokeDetected, C.SmokeDetected.SMOKE_DETECTED)
    const co = accessory.addService(S.CarbonMonoxideSensor, 'CO', 'audio-alrmCmonx').setCharacteristic(C.CarbonMonoxideDetected, C.CarbonMonoxideDetected.CO_LEVELS_ABNORMAL)
    const led = accessory.addService(S.Switch, 'LED', 'led').setCharacteristic(C.On, true)
    const ring = accessory.addService(S.Doorbell, 'Doorbell', 'ring')

    clearTrackedSensors(api, accessory as never)

    expect(motion.valueOf_(C.MotionDetected)).toBe(false)
    expect(person.valueOf_(C.MotionDetected)).toBe(false)
    expect(smoke.valueOf_(C.SmokeDetected)).toBe(C.SmokeDetected.SMOKE_NOT_DETECTED)
    expect(co.valueOf_(C.CarbonMonoxideDetected)).toBe(C.CarbonMonoxideDetected.CO_LEVELS_NORMAL)
    expect(led.valueOf_(C.On)).toBe(true)
    expect(ring.valueOf_(C.ProgrammableSwitchEvent)).toBeUndefined()
  })
})

describe('a failed status LED write', () => {
  it('does not leave the switch stuck on No Response', async () => {
    const { accessory } = setup(byName('Garage'), {
      patchCamera: vi.fn(async () => {
        throw new Error('console rejected it')
      }),
    })
    const led = accessory.getServiceById(S.Switch, 'led')!.getCharacteristic(C.On)

    expect(await hapSet(led, false)).toBe(-70402)
    await new Promise(resolve => setImmediate(resolve))

    expect(led.statusCode).toBe(0)
  })
})

describe('native CameraOperatingModeIndicator sync', () => {
  it('syncs Protect status LED into CameraGlobalOperatingMode and keeps both indicators aligned under Write Grace', async () => {
    let now = 1_000
    const doorbell = byName('Doorbell')
    const { accessory, cameraAccessory, patchCamera, sync } = setup(doorbell, {
      now: () => now,
    })
    const globalMode = accessory.addService(S.CameraGlobalOperatingMode, 'Camera Global Operating Mode')
    const indicator = globalMode.getCharacteristic(C.CameraOperatingModeIndicator)
    const ledSwitch = accessory.getServiceById(S.Switch, 'led')!.getCharacteristic(C.On)

    sync({
      ...doorbell,
      ledSettings: { isEnabled: false },
    })
    expect(indicator.value).toBe(false)
    expect(ledSwitch.value).toBe(false)
    expect(cameraAccessory.statusLedEnabled).toBe(false)

    // Native Apple Home CameraOperatingModeIndicator write updates Protect,
    // updates the LED switch, and activates ten-second Write Grace.
    await cameraAccessory.setStatusLed(true)
    expect(patchCamera).toHaveBeenCalledWith(doorbell.id, {
      ledSettings: { isEnabled: true },
    })
    expect(ledSwitch.value).toBe(true)
    expect(indicator.value).toBe(true)

    // Stale Console echo inside Write Grace does not revert either indicator.
    now = 5_000
    sync({
      ...doorbell,
      ledSettings: { isEnabled: false },
    })
    expect(indicator.value).toBe(true)
    expect(ledSwitch.value).toBe(true)

    // Toggling the LED switch also updates CameraOperatingModeIndicator.
    await hapSet(ledSwitch, false)
    expect(indicator.value).toBe(false)
  })

  it('reverts CameraOperatingModeIndicator and logs a warning if setStatusLed fails', async () => {
    const garage = byName('Garage')
    const { accessory, cameraAccessory, sync } = setup(garage, {
      patchCamera: vi.fn(async () => {
        throw new Error('console busy')
      }),
    })
    const globalMode = accessory.addService(S.CameraGlobalOperatingMode, 'Camera Global Operating Mode')
    const indicator = globalMode.getCharacteristic(C.CameraOperatingModeIndicator)

    sync({
      ...garage,
      ledSettings: { isEnabled: true },
    })
    expect(indicator.value).toBe(true)

    indicator.updateValue(false)
    await cameraAccessory.setStatusLed(false)
    expect(indicator.value).toBe(true)
    expect(log.warn).toHaveBeenCalled()
    expect(log.warn.mock.calls.flat().join(' ')).toContain('console busy')
  })

  it('ignores setStatusLed on cameras without a status LED', async () => {
    const sidegate = byName('Sidegate') // hasLedStatus: false
    const { cameraAccessory, patchCamera } = setup(sidegate)
    expect(cameraAccessory.statusLedEnabled).toBeUndefined()
    await cameraAccessory.setStatusLed(true)
    expect(patchCamera).not.toHaveBeenCalled()
  })

  it('detaches the status LED set handler and removes the switch when hasLedStatus becomes false', () => {
    const garage = byName('Garage') // hasLedStatus: true
    const { accessory, sync } = setup(garage)
    const ledService = accessory.getServiceById(S.Switch, 'led')!
    const ledChar = ledService.getCharacteristic(C.On)
    expect(ledChar.setHandler).toBeDefined()

    sync({
      ...garage,
      featureFlags: {
        ...(garage.featureFlags as Record<string, unknown>),
        hasLedStatus: false,
      },
    })

    expect(ledChar.setHandler).toBeUndefined()
    expect(accessory.getServiceById(S.Switch, 'led')).toBeUndefined()
  })

  it('falls back to id, unknown serial, and defaultModel when mac, id, or modelKey are absent on understood payloads', () => {
    const garage = byName('Garage')
    const { mac: _mac, ...withoutMac } = garage as Record<string, unknown>
    const { accessory: accWithId } = setup(withoutMac)
    expect(accWithId.getService(S.AccessoryInformation)?.valueOf_(C.SerialNumber)).toBe(garage.id)

    const { id: _id, modelKey: _mk, ...withoutMacIdModel } = withoutMac
    const { accessory: accMinimal } = setup(withoutMacIdModel)
    const info = accMinimal.getService(S.AccessoryInformation)
    expect(info?.valueOf_(C.SerialNumber)).toBe('unknown')
    expect(info?.valueOf_(C.Model)).toBe('camera')
  })
})
