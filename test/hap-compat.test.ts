import type { API, CameraController, Logging, PlatformAccessory } from 'homebridge'
import type { FfmpegCapabilities } from '../src/protect/ffmpeg.js'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import hap from '@homebridge/hap-nodejs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CameraAccessory } from '../src/accessories/camera.js'
import { ChimeAccessory } from '../src/accessories/chime.js'
import { LightAccessory } from '../src/accessories/light.js'
import { UniFiProtectPlatform } from '../src/platform.js'
import { fingerprintOf } from '../src/protect/cert.js'
import { makeSelfSigned } from './support/tls.js'

const cameras = JSON.parse(readFileSync('test/fixtures/cameras.json', 'utf8')) as Record<string, unknown>[]
const lights = JSON.parse(readFileSync('test/fixtures/lights.json', 'utf8')) as Record<string, unknown>[]
const chimes = JSON.parse(readFileSync('test/fixtures/chimes.json', 'utf8')) as Record<string, unknown>[]

const CERT = makeSelfSigned('console-hap').cert
const FFMPEG_CAPS: FfmpegCapabilities = {
  path: '/usr/bin/ffmpeg',
  hevcEncoder: 'hevc_vaapi',
  hevcHwaccel: 'vaapi',
  hasOpus: true,
}

function makeLog(): Logging {
  const fn = vi.fn()
  return Object.assign(fn, {
    prefix: 'test',
    info: vi.fn(),
    success: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    log: vi.fn(),
  }) as unknown as Logging
}

/**
 * Minimal PlatformAccessory wrapper backed by a real HAP-NodeJS 2.4.0 Accessory
 * so controller construction, restore, service linking, and characteristic
 * declaration warnings exercise the real library.
 */
class RealHapPlatformAccessory {
  context: Record<string, unknown> = {}
  readonly controllers: CameraController[] = []
  readonly warnings: string[] = []
  readonly _hap: InstanceType<typeof hap.Accessory>

  constructor(
    public displayName: string,
    public readonly UUID: string,
    existing?: InstanceType<typeof hap.Accessory>,
  ) {
    this._hap = existing ?? new hap.Accessory(displayName, UUID)
    this._hap.on(hap.AccessoryEventTypes.CHARACTERISTIC_WARNING, (data: { message: string }) => {
      this.warnings.push(data.message)
    })
  }

  get services() {
    return this._hap.services
  }

  getService(...args: Parameters<InstanceType<typeof hap.Accessory>['getService']>) {
    return this._hap.getService(...args)
  }

  getServiceById(...args: Parameters<InstanceType<typeof hap.Accessory>['getServiceById']>) {
    return this._hap.getServiceById(...args)
  }

  addService(...args: Parameters<InstanceType<typeof hap.Accessory>['addService']>) {
    return this._hap.addService(...args)
  }

  removeService(...args: Parameters<InstanceType<typeof hap.Accessory>['removeService']>) {
    return this._hap.removeService(...args)
  }

  configureController(controller: CameraController) {
    this.controllers.push(controller)
    this._hap.configureController(controller)
  }
}

function makeRealApi(registered: RealHapPlatformAccessory[]) {
  const api = Object.assign(new EventEmitter(), {
    hap,
    platformAccessory: RealHapPlatformAccessory,
    registerPlatformAccessories: vi.fn((_plugin: string, _platform: string, accs: RealHapPlatformAccessory[]) => {
      registered.push(...accs)
    }),
    unregisterPlatformAccessories: vi.fn(),
    updatePlatformAccessories: vi.fn(),
    publishExternalAccessories: vi.fn(),
    isHapEnabled: () => true,
    isHapExternalsOnly: () => false,
  })
  return api as unknown as API
}

function makeRealPlatform(api: API, log: Logging, config: Record<string, unknown>, devices: Record<string, unknown>[]) {
  const of = (modelKey: string) => devices.filter(d => d.modelKey === modelKey)
  return new UniFiProtectPlatform(log, config as never, api, {
    createClient: () => ({
      getMetaInfo: vi.fn(async () => ({ applicationVersion: '7.4.119' })),
      getCameras: vi.fn(async () => of('camera')),
      getLights: vi.fn(async () => of('light')),
      getSensors: vi.fn(async () => of('sensor')),
      getChimes: vi.fn(async () => of('chime')),
      getViewers: vi.fn(async () => of('viewer')),
      patchCamera: vi.fn(async () => ({})),
      patchLight: vi.fn(async () => ({})),
      patchChime: vi.fn(async () => ({})),
      createRtspsStream: vi.fn(async () => ({})),
      getRtspsStream: vi.fn(async () => ({})),
    }) as never,
    createEvents: () => Object.assign(new EventEmitter(), {
      start: vi.fn(),
      stop: vi.fn(),
    }) as never,
    probeFfmpeg: vi.fn(async () => FFMPEG_CAPS) as never,
    readConsoleCert: vi.fn(async () => ({
      pem: CERT,
      fingerprint: fingerprintOf(CERT),
    })),
  })
}

describe('hAP-NodeJS 2.4.0 compatibility', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('builds camera, light, and chime services with zero characteristic declaration warnings', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const log = makeLog()
    const api = makeRealApi([])
    const warnings: string[] = []
    const watch = (acc: RealHapPlatformAccessory) => {
      for (const service of acc.services)
        service.on('characteristic-warning', w => warnings.push(w.message))
    }

    const camAcc = new RealHapPlatformAccessory('Doorbell', hap.uuid.generate('cam-warn'))
    watch(camAcc)
    new CameraAccessory({
      api,
      log,
      accessory: camAcc as unknown as PlatformAccessory,
      writer: {
        patchCamera: async () => ({}),
      },
    }).sync(cameras[0]!)

    const lightAcc = new RealHapPlatformAccessory('Floodlight', hap.uuid.generate('light-warn'))
    watch(lightAcc)
    new LightAccessory({
      api,
      log,
      accessory: lightAcc as unknown as PlatformAccessory,
      writer: {
        patchLight: async () => ({}),
      },
    }).sync(lights[0]!)

    const chimeAcc = new RealHapPlatformAccessory('Chime', hap.uuid.generate('chime-warn'))
    watch(chimeAcc)
    new ChimeAccessory({
      api,
      log,
      accessory: chimeAcc as unknown as PlatformAccessory,
      writer: {
        patchChime: async () => ({}),
      },
    }).sync(chimes[0]!)

    expect(warnings).toEqual([])
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('links the existing motion and doorbell sensors across modern HKSV3 camera restore with zero duplicate sensors or warnings', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const doorbell = cameras.find(c => c.hasPackageCamera === true) ?? cameras[0]!
    const doorbellId = String(doorbell.id)
    const config = {
      platform: 'UniFiProtect',
      name: 'UniFi Protect',
      host: '10.0.0.1',
      apiKey: 'k',
      devices: {
        [doorbellId]: {
          recording: 'prebuffer',
          audio: true,
          talkback: true,
          packageCamera: true,
        },
      },
    }

    // First boot: fresh bridged accessory with modern HKSV3 + native multi-sensor Package Lens.
    const registered: RealHapPlatformAccessory[] = []
    const api1 = makeRealApi(registered)
    const platform1 = makeRealPlatform(api1, makeLog(), config, [doorbell])
    await platform1.discover()

    // Single Doorbell Bridged Accessory only — no separate legacy package accessory.
    expect(registered).toHaveLength(1)
    expect(registered.find(a => a.UUID === hap.uuid.generate(`${doorbellId}-package`))).toBeUndefined()

    const mainAcc = registered.find(a => a.UUID === hap.uuid.generate(doorbellId))!
    const mainCtrl = mainAcc.controllers[0]!
    const mainMotion = mainAcc.getServiceById(hap.Service.MotionSensor, 'motion')!
    const mainRing = mainAcc.getServiceById(hap.Service.Doorbell, 'ring')!
    const mainRecording = mainCtrl.recordingManagement!.recordingManagementService

    expect(mainCtrl).toBeInstanceOf(hap.DoorbellController)
    expect(mainAcc.services.filter(s => s.UUID === hap.Service.MotionSensor.UUID && !s.subtype)).toHaveLength(0)
    expect(mainAcc.services.filter(s => s.UUID === hap.Service.Doorbell.UUID)).toEqual([mainRing])
    expect(mainRecording.linkedServices).toContain(mainMotion)
    expect(mainAcc.services.some(s => s.UUID === hap.Service.CameraCapabilities.UUID)).toBe(true)
    expect(mainAcc.services.filter(s => s.UUID === hap.Service.CameraMultiTierRTPStreamManagement.UUID)).toHaveLength(2)
    expect(mainAcc.services.filter(s => s.UUID === hap.Service.CameraWebRTCStreamManagement.UUID)).toHaveLength(2)
    expect(mainAcc.warnings).toEqual([])

    // Second boot: simulate Homebridge restoring the serialized HAP accessory from disk.
    const serialized = hap.Accessory.serialize(mainAcc._hap)
    const deserialized = hap.Accessory.deserialize(serialized)
    const restoredAcc = new RealHapPlatformAccessory(mainAcc.displayName, mainAcc.UUID, deserialized)
    restoredAcc.context.device = doorbell

    const registered2: RealHapPlatformAccessory[] = []
    const api2 = makeRealApi(registered2)
    const platform2 = makeRealPlatform(api2, makeLog(), config, [doorbell])
    platform2.configureAccessory(restoredAcc as unknown as PlatformAccessory)
    await platform2.discover()

    const restoredCtrl = restoredAcc.controllers[0]!
    const restoredMotion = restoredAcc.getServiceById(hap.Service.MotionSensor, 'motion')!
    const restoredRing = restoredAcc.getServiceById(hap.Service.Doorbell, 'ring')!
    const restoredRecording = restoredCtrl.recordingManagement!.recordingManagementService

    expect(registered2).toHaveLength(0)
    expect(restoredCtrl).toBeInstanceOf(hap.DoorbellController)
    expect(restoredAcc.services.filter(s => s.UUID === hap.Service.MotionSensor.UUID && !s.subtype)).toHaveLength(0)
    expect(restoredAcc.services.filter(s => s.UUID === hap.Service.Doorbell.UUID)).toEqual([restoredRing])
    expect(restoredRecording.linkedServices).toContain(restoredMotion)
    expect(restoredAcc.services.filter(s => s.UUID === hap.Service.CameraMultiTierRTPStreamManagement.UUID)).toHaveLength(2)
    expect(restoredAcc.services.filter(s => s.UUID === hap.Service.CameraWebRTCStreamManagement.UUID)).toHaveLength(2)
    expect(restoredAcc.warnings).toEqual([])
    expect(warnSpy).not.toHaveBeenCalled()
  })
})
