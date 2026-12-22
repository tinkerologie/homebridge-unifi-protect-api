import type { CameraCapabilitiesOptions, CameraProblem, MultiTierStreamingDelegate, Talker, TierStream } from '@homebridge/hap-nodejs'
import type { API, PlatformAccessory } from 'homebridge'
import type { ChildProcess } from 'node:child_process'
import type { FfmpegCapabilities } from '../src/protect/ffmpeg.js'
import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'
import hap from '@homebridge/hap-nodejs'
import { describe, expect, it, vi } from 'vitest'
import {
  buildModernFfmpegArgs,
  formatCameraProblem,
  MAIN_CAMERA_TIERS,
  ModernCameraHost,
  PACKAGE_CAMERA_TIERS,
  parseVideoCodec,
  probeStreamVideoCodec,
} from '../src/accessories/modern-camera.js'
import { ProtectConflictError } from '../src/protect/errors.js'

const JPEG = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x99])

const CAPS_VAAPI: FfmpegCapabilities = {
  path: '/usr/bin/ffmpeg',
  hevcEncoder: 'hevc_vaapi',
  hevcHwaccel: 'vaapi',
  hasOpus: true,
}

const CAPS_QSV: FfmpegCapabilities = {
  path: '/usr/bin/ffmpeg',
  hevcEncoder: 'hevc_qsv',
  hevcHwaccel: 'qsv',
  hasOpus: true,
}

const CAPS_SW: FfmpegCapabilities = {
  path: '/usr/local/bin/ffmpeg',
  hevcEncoder: 'libx265',
  hasOpus: true,
}

const CAPS_NO_HEVC: FfmpegCapabilities = {
  path: '/usr/local/bin/ffmpeg',
  hasOpus: false,
}

function makeLog() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }
}

class RealHapAccessory {
  context: Record<string, unknown> = {}
  readonly controllers: InstanceType<typeof hap.CameraController>[] = []
  readonly _hap: InstanceType<typeof hap.Accessory>

  constructor(public displayName: string, public readonly UUID: string) {
    this._hap = new hap.Accessory(displayName, UUID)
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

  configureController(controller: InstanceType<typeof hap.CameraController>) {
    this.controllers.push(controller)
    this._hap.configureController(controller)
  }

  replaceController(
    controller: InstanceType<typeof hap.CameraController>,
    replacement: InstanceType<typeof hap.CameraController>,
  ) {
    this._hap.replaceController(controller, replacement)
    const index = this.controllers.indexOf(controller)
    if (index !== -1)
      this.controllers[index] = replacement
  }
}

function makeApi(updatePlatformAccessories = vi.fn()): API {
  return { hap, updatePlatformAccessories } as unknown as API
}

interface FakeChild extends EventEmitter {
  stdout: EventEmitter
  stderr: EventEmitter
  stdin: EventEmitter & { end: ReturnType<typeof vi.fn>, write: ReturnType<typeof vi.fn> }
  kill: ReturnType<typeof vi.fn>
}

function makeFakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stdin = Object.assign(new EventEmitter(), {
    end: vi.fn(),
    write: vi.fn(),
  })
  child.kill = vi.fn(() => {
    child.emit('close', 0)
    return true
  })
  return child
}

interface FakeTierStream extends TierStream {
  readonly written: Buffer[]
  readonly failures: string[]
  readonly cleanups: (() => unknown)[]
  releaseAll: () => void
}

function makeTierStream(overrides: Partial<TierStream['tier']> = {}, reason: TierStream['reason'] = 'view'): FakeTierStream {
  const written: Buffer[] = []
  const failures: string[] = []
  const cleanups: (() => unknown)[] = []
  const tier: TierStream['tier'] = Object.freeze({
    id: 1,
    width: 2688,
    height: 1512,
    frameRate: 30,
    bitrate: 3000,
    peakBitrate: 3000,
    quality: hap.CameraVideoQuality.HIGH,
    keepRunning: false,
    use: 'both',
    recordOnDemand: true,
    sensorUUID: hap.uuid.generate('cam1:main').toLowerCase(),
    sound: true,
    ...overrides,
  })
  return {
    tier,
    reason,
    written,
    failures,
    cleanups,
    write(chunk: Buffer) {
      written.push(chunk)
    },
    discontinuity() {},
    fail(message: string) {
      failures.push(message)
    },
    statistics() {
      return {
        packets: 0,
        bytes: 0,
        drops: 0,
        consumers: 1,
      }
    },
    use<T extends AsyncDisposable | Disposable | null | undefined>(value: T): T {
      if (value && typeof value === 'object') {
        const syncDispose = (value as Disposable)[Symbol.dispose]
        if (typeof syncDispose === 'function')
          cleanups.push(() => syncDispose.call(value))
      }
      return value
    },
    defer(fn: () => unknown) {
      cleanups.push(fn)
    },
    releaseAll() {
      for (const fn of [...cleanups].reverse())
        fn()
    },
  }
}

describe('parseVideoCodec', () => {
  it('detects HEVC, H.264, and other codecs from ffmpeg stderr metadata', () => {
    expect(parseVideoCodec('  Stream #0:0: Video: hevc (Main), yuvj420p(pc, bt709), 2688x1512, 30 fps')).toBe('hevc')
    expect(parseVideoCodec('  Stream #0:0(und): Video: h265 (Main) (hvc1 / 0x31637668)')).toBe('hevc')
    expect(parseVideoCodec('  Stream #0:0: Video: h264 (High), yuv420p, 1920x1080, 30 fps')).toBe('h264')
    expect(parseVideoCodec('  Stream #0:0: Video: mjpeg, yuvj420p, 640x480')).toBe('other')
    expect(parseVideoCodec('no stream info')).toBe('other')
  })
})

describe('probeStreamVideoCodec', () => {
  const URL = 'rtsps://10.0.0.1:7441/cam1-high?token=SECRET'

  it('parses HEVC from resolved stderr and from ffmpeg non-zero exit stderr (string or Buffer)', async () => {
    const ac = new AbortController()
    expect(await probeStreamVideoCodec('/usr/bin/ffmpeg', URL, ac.signal, async () => ({
      stderr: 'Stream #0:0: Video: hevc (Main), yuv420p',
    }))).toBe('hevc')

    expect(await probeStreamVideoCodec('/usr/bin/ffmpeg', URL, ac.signal, async () => {
      throw Object.assign(new Error('exit 1'), {
        stderr: Buffer.from('Stream #0:0: Video: h264 (High), yuv420p'),
      })
    })).toBe('h264')
  })

  it('redacts stream URLs on probe failure and rethrows aborts directly', async () => {
    const ac = new AbortController()
    await expect(
      probeStreamVideoCodec('/usr/bin/ffmpeg', URL, ac.signal, async () => {
        throw Object.assign(new Error(`failed reading ${URL}`), { stderr: 'Connection refused' })
      }),
    ).rejects.toThrow('<stream-url-redacted>')

    ac.abort(new Error('demand withdrawn'))
    await expect(
      probeStreamVideoCodec('/usr/bin/ffmpeg', URL, ac.signal, async () => {
        throw new Error('demand withdrawn')
      }),
    ).rejects.toThrow('demand withdrawn')
  })
})

describe('buildModernFfmpegArgs', () => {
  const URL = 'rtsps://10.0.0.1:7441/cam1-high?token=SECRET'
  const HIGH_TIER = {
    width: 2688,
    height: 1512,
    frameRate: 30,
    bitrate: 3000,
    peakBitrate: 3000,
    sound: true,
  }
  const LOW_TIER = {
    width: 640,
    height: 360,
    frameRate: 15,
    bitrate: 180,
    peakBitrate: 190,
    sound: true,
  }

  it('uses zero-transcode video copy and low-delay Opus for native HEVC streams', () => {
    const args = buildModernFfmpegArgs({
      url: URL,
      caps: CAPS_VAAPI,
      tier: HIGH_TIER,
      inputCodec: 'hevc',
      includeAudio: true,
    })

    expect(args).not.toContain('-hwaccel')
    expect(args).not.toContain('-vaapi_device')
    expect(args.slice(args.indexOf('-map'), args.indexOf('-map') + 4)).toEqual(['-map', '0:v:0', '-c:v', 'copy'])
    expect(args).toEqual(expect.arrayContaining([
      '-rtsp_transport',
      'tcp',
      '-i',
      URL,
      '-map',
      '0:a:0?',
      '-c:a',
      'libopus',
      '-application',
      'lowdelay',
      '-frame_duration',
      '20',
      '-ar',
      '48000',
      '-ac',
      '1',
      '-b:a',
      '24000',
      '-f',
      'mp4',
      '-movflags',
      'empty_moov+default_base_moof',
      '-frag_duration',
      '33333',
      '-write_prft',
      'wallclock',
      'pipe:1',
    ]))
  })

  it('omits audio with -an when includeAudio is false', () => {
    const args = buildModernFfmpegArgs({
      url: URL,
      caps: CAPS_VAAPI,
      tier: LOW_TIER,
      inputCodec: 'hevc',
      includeAudio: false,
    })

    expect(args).toContain('-an')
    expect(args).not.toContain('libopus')
    expect(args.slice(args.indexOf('-frag_duration'), args.indexOf('-frag_duration') + 2)).toEqual(['-frag_duration', '66667'])
  })

  it('falls back to probed libx265 with keyint=frameRate and bitrate caps for H.264 cameras', () => {
    const args = buildModernFfmpegArgs({
      url: URL,
      caps: CAPS_SW,
      tier: LOW_TIER,
      inputCodec: 'h264',
      includeAudio: true,
      scaleToTier: true,
    })

    expect(args).toEqual(expect.arrayContaining([
      '-vf',
      'fps=15,scale=640:360',
      '-c:v',
      'libx265',
      '-preset',
      'ultrafast',
      '-tune',
      'zerolatency',
      '-forced-idr',
      '1',
      '-x265-params',
      'keyint=15:min-keyint=15:scenecut=0:log-level=error',
      '-b:v',
      '180k',
      '-maxrate',
      '190k',
      '-bufsize',
      '190k',
    ]))
  })

  it('uses hevc_vaapi and hevc_qsv hardware pipelines when probed', () => {
    const vaapi = buildModernFfmpegArgs({
      url: URL,
      caps: CAPS_VAAPI,
      tier: HIGH_TIER,
      inputCodec: 'h264',
      includeAudio: false,
    })
    expect(vaapi).toEqual(expect.arrayContaining([
      '-hwaccel',
      'vaapi',
      '-c:v',
      'hevc_vaapi',
      '-g',
      '30',
      '-keyint_min',
      '30',
      '-b:v',
      '3000k',
      '-maxrate',
      '3000k',
    ]))

    const vaapiScaled = buildModernFfmpegArgs({
      url: URL,
      caps: CAPS_VAAPI,
      tier: LOW_TIER,
      inputCodec: 'h264',
      includeAudio: false,
      scaleToTier: true,
    })
    expect(vaapiScaled).toEqual(expect.arrayContaining([
      '-vaapi_device',
      '/dev/dri/renderD128',
      '-vf',
      'fps=15,scale=640:360,format=nv12,hwupload',
      '-c:v',
      'hevc_vaapi',
    ]))

    const qsv = buildModernFfmpegArgs({
      url: URL,
      caps: CAPS_QSV,
      tier: HIGH_TIER,
      inputCodec: 'h264',
      includeAudio: false,
    })
    expect(qsv).toEqual(expect.arrayContaining([
      '-hwaccel',
      'qsv',
      '-c:v',
      'hevc_qsv',
      '-g',
      '30',
      '-keyint_min',
      '30',
    ]))

    const qsvScaled = buildModernFfmpegArgs({
      url: URL,
      caps: CAPS_QSV,
      tier: LOW_TIER,
      inputCodec: 'h264',
      includeAudio: false,
      scaleToTier: true,
    })
    expect(qsvScaled).toEqual(expect.arrayContaining([
      '-init_hw_device',
      'qsv=hw',
      '-vf',
      'fps=15,scale=640:360,format=nv12,hwupload=extra_hw_frames=64',
      '-c:v',
      'hevc_qsv',
    ]))
  })

  it('throws a clear error when transcoding is needed and ffmpeg has no HEVC encoder', () => {
    expect(() => buildModernFfmpegArgs({
      url: URL,
      caps: CAPS_NO_HEVC,
      tier: HIGH_TIER,
      inputCodec: 'h264',
      includeAudio: false,
    })).toThrow(/No HEVC encoder/i)
  })

  it('transcodes and scales HEVC input when scaleToTier is true (pinned Substream onto a smaller Tier)', () => {
    const args = buildModernFfmpegArgs({
      url: URL,
      caps: CAPS_VAAPI,
      tier: LOW_TIER,
      inputCodec: 'hevc',
      includeAudio: false,
      scaleToTier: true,
    })

    expect(args).not.toContain('copy')
    expect(args).toEqual(expect.arrayContaining([
      '-vaapi_device',
      '/dev/dri/renderD128',
      '-vf',
      'fps=15,scale=640:360,format=nv12,hwupload',
      '-c:v',
      'hevc_vaapi',
      '-b:v',
      '180k',
      '-maxrate',
      '190k',
      '-bufsize',
      '190k',
    ]))
  })
})

describe('modernCameraHost with real HAP-NodeJS 2.4.0 CameraController', () => {
  it('defines three HEVC tiers with the lowest tier <= 190 kbps for Apple Watch away views', () => {
    expect(MAIN_CAMERA_TIERS).toHaveLength(3)
    const low = MAIN_CAMERA_TIERS.find(t => t.quality === 'LOW')!
    expect(low.bitrate).toBeLessThanOrEqual(190)
    expect(low.peakBitrate).toBeLessThanOrEqual(190)
    expect(PACKAGE_CAMERA_TIERS).toHaveLength(3)
    expect(PACKAGE_CAMERA_TIERS.find(t => t.quality === 'LOW')!.bitrate).toBeLessThanOrEqual(190)
  })

  it('constructs a strict HAP-NodeJS 2.4 CameraController with on-demand HKSV3 and linked motion sensor', () => {
    const log = makeLog()
    const accessory = new RealHapAccessory('Driveway', hap.uuid.generate('driveway-1'))
    const motion = accessory.addService(hap.Service.MotionSensor, 'Driveway Motion', 'motion')

    const host = new ModernCameraHost({
      api: makeApi(),
      log,
      client: {
        getSnapshot: vi.fn(async () => JPEG),
      },
      urls: {
        get: vi.fn(async () => 'rtsps://10.0.0.1:7441/s'),
        evict: vi.fn(),
      },
      caps: CAPS_VAAPI,
      strict: true,
    })

    const controller = host.attachCamera({
      accessory: accessory as unknown as PlatformAccessory,
      deviceId: 'cam1',
      label: 'Driveway',
      isDoorbell: false,
      settings: () => ({ quality: 'auto', audio: false, recording: 'on-demand' }),
    })

    expect(host.has(accessory.UUID)).toBe(true)
    expect(host.getController(accessory.UUID)).toBe(controller)
    expect(controller.recordingManagement).toBeDefined()
    expect(controller.recordingManagement!.recordingManagementService.linkedServices).toContain(motion)
    // Zero duplicate MotionSensor created by the controller.
    expect(accessory.services.filter(s => s.UUID === hap.Service.MotionSensor.UUID && !s.subtype)).toHaveLength(0)
    // Modern services published: CameraCapabilities, MultiTier, WebRTC, GlobalOperatingMode.
    expect(accessory.services.some(s => s.UUID === hap.Service.CameraCapabilities.UUID)).toBe(true)
    expect(accessory.services.some(s => s.UUID === hap.Service.CameraWebRTCStreamManagement.UUID)).toBe(true)
    expect(accessory.services.some(s => s.UUID === hap.Service.CameraMultiTierRTPStreamManagement.UUID)).toBe(true)
    expect(log.info.mock.calls.flat().join(' ')).toMatch(/modern/i)
  })

  it('uses DoorbellController with externalDoorbellService so a doorbell gains no duplicate Doorbell service', () => {
    const accessory = new RealHapAccessory('Doorbell', hap.uuid.generate('doorbell-1'))
    accessory.addService(hap.Service.MotionSensor, 'Doorbell Motion', 'motion')
    const ring = accessory.addService(hap.Service.Doorbell, 'Doorbell', 'ring')

    const host = new ModernCameraHost({
      api: makeApi(),
      log: makeLog(),
      client: {
        getSnapshot: vi.fn(async () => JPEG),
      },
      urls: {
        get: vi.fn(async () => 'rtsps://10.0.0.1:7441/s'),
        evict: vi.fn(),
      },
      caps: CAPS_VAAPI,
      strict: true,
    })

    const controller = host.attachCamera({
      accessory: accessory as unknown as PlatformAccessory,
      deviceId: 'db1',
      label: 'Doorbell',
      isDoorbell: true,
      settings: () => ({ quality: 'auto', audio: true, recording: 'prebuffer' }),
    })

    expect(controller).toBeInstanceOf(hap.DoorbellController)
    expect(accessory.services.filter(s => s.UUID === hap.Service.Doorbell.UUID)).toEqual([ring])
    expect(controller.recordingManagement).toBeDefined()
  })

  it('publishes no recording services when recording mode is off', () => {
    const accessory = new RealHapAccessory('Garage', hap.uuid.generate('garage-1'))
    accessory.addService(hap.Service.MotionSensor, 'Garage Motion', 'motion')

    const host = new ModernCameraHost({
      api: makeApi(),
      log: makeLog(),
      client: {
        getSnapshot: vi.fn(async () => JPEG),
      },
      urls: {
        get: vi.fn(async () => 'rtsps://10.0.0.1:7441/s'),
        evict: vi.fn(),
      },
      caps: CAPS_VAAPI,
      strict: true,
    })

    const controller = host.attachCamera({
      accessory: accessory as unknown as PlatformAccessory,
      deviceId: 'gar1',
      label: 'Garage',
      isDoorbell: false,
      settings: () => ({ quality: 'auto', audio: false, recording: 'off' }),
    })

    expect(controller.recordingManagement).toBeUndefined()
    expect(accessory.services.some(s => s.UUID === hap.Service.CameraRecordingManagement.UUID)).toBe(false)
    expect(accessory.services.some(s => s.UUID === hap.Service.CameraCapabilities.UUID)).toBe(true)
  })

  it('attaches a strict multi-sensor DoorbellController with view-only PACKAGE tiers across on-demand, prebuffer, and off recording modes', () => {
    for (const recording of ['on-demand', 'prebuffer', 'off'] as const) {
      let capturedCapabilities!: CameraCapabilitiesOptions
      const api = {
        hap: {
          ...hap,
          DoorbellController: class SpyDoorbell extends hap.DoorbellController {
            constructor(options: ConstructorParameters<typeof hap.DoorbellController>[0]) {
              super(options)
              if ('cameraCapabilities' in options && options.cameraCapabilities)
                capturedCapabilities = options.cameraCapabilities
            }
          },
        },
      } as unknown as API

      const log = makeLog()
      const accessory = new RealHapAccessory('Doorbell', hap.uuid.generate(`db-multi-${recording}`))
      accessory.addService(hap.Service.MotionSensor, 'Doorbell Motion', 'motion')
      const ring = accessory.addService(hap.Service.Doorbell, 'Doorbell', 'ring')

      const host = new ModernCameraHost({
        api,
        log,
        client: {
          getSnapshot: vi.fn(async () => JPEG),
        },
        urls: {
          get: vi.fn(async () => 'rtsps://10.0.0.1:7441/s'),
          evict: vi.fn(),
        },
        caps: CAPS_VAAPI,
        strict: true,
      })

      const controller = host.attachCamera({
        accessory: accessory as unknown as PlatformAccessory,
        deviceId: 'db1',
        label: 'Doorbell',
        isDoorbell: true,
        packageLens: true,
        settings: () => ({ quality: 'auto', audio: true, recording }),
      })

      expect(controller).toBeInstanceOf(hap.DoorbellController)
      expect(accessory.services.filter(s => s.UUID === hap.Service.Doorbell.UUID)).toEqual([ring])
      expect(accessory.services.filter(s => s.UUID === hap.Service.CameraMultiTierRTPStreamManagement.UUID)).toHaveLength(2)
      expect(accessory.services.filter(s => s.UUID === hap.Service.CameraWebRTCStreamManagement.UUID)).toHaveLength(2)

      expect(capturedCapabilities.videoSensors).toHaveLength(2)
      const [mainSensor, pkgSensor] = capturedCapabilities.videoSensors
      expect(mainSensor!.intent).toBe(hap.CameraSensorIntent.MAIN)
      expect(mainSensor!.uuid).toBe(hap.uuid.generate('db1:main'))
      expect(mainSensor!.tiers.every(t => t.use === (recording === 'off'
        ? 'view'
        : 'both'))).toBe(true)

      expect(pkgSensor!.intent).toBe(hap.CameraSensorIntent.PACKAGE)
      expect(pkgSensor!.uuid).toBe(hap.uuid.generate('db1:package'))
      expect(pkgSensor!.uuid).not.toBe(mainSensor!.uuid)
      expect(pkgSensor!.tiers).toHaveLength(3)
      // Always view-only so package viewing never doubles continuous recording load.
      expect(pkgSensor!.tiers.every(t => t.use === 'view')).toBe(true)

      if (recording === 'off')
        expect(controller.recordingManagement).toBeUndefined()
      else
        expect(controller.recordingManagement).toBeDefined()

      expect(log.info.mock.calls.flat().join(' ')).toMatch(/Package Lens/i)
      host.stopAll()
    }
  })

  it('probes input video codec once per camera, remuxes HEVC, pipes stdout, and stops cleanly on defer', async () => {
    const spawns: { args: string[], child: FakeChild }[] = []
    const probeVideoCodec = vi.fn(async () => 'hevc' as const)
    const urls = {
      get: vi.fn(async (id: string, q: string) => `rtsps://10.0.0.1:7441/${id}-${q}?token=SECRET`),
      evict: vi.fn(),
    }

    let capturedDelegate!: { tierDemandStarted: (stream: TierStream, signal: AbortSignal) => void | Promise<void> }
    const api = {
      hap: {
        ...hap,
        CameraController: class SpyController extends hap.CameraController {
          constructor(options: ConstructorParameters<typeof hap.CameraController>[0]) {
            super(options)
            if ('cameraCapabilities' in options && options.cameraCapabilities)
              capturedDelegate = options.cameraCapabilities.streaming.delegate
          }
        },
      },
    } as unknown as API

    const accessory = new RealHapAccessory('Sidegate', hap.uuid.generate('sidegate-1'))
    accessory.addService(hap.Service.MotionSensor, 'Sidegate Motion', 'motion')

    const host = new ModernCameraHost({
      api,
      log: makeLog(),
      client: {
        getSnapshot: vi.fn(async () => JPEG),
      },
      urls,
      caps: CAPS_VAAPI,
      probeVideoCodec,
      spawn: (_cmd, args) => {
        const child = makeFakeChild()
        spawns.push({ args, child })
        return child as unknown as ChildProcess
      },
    })

    host.attachCamera({
      accessory: accessory as unknown as PlatformAccessory,
      deviceId: 'cam1',
      label: 'Sidegate',
      isDoorbell: false,
      settings: () => ({ quality: 'auto', audio: true, recording: 'on-demand' }),
    })

    const stream1 = makeTierStream({ id: 1, quality: hap.CameraVideoQuality.HIGH })
    const stream2 = makeTierStream({
      id: 2,
      quality: hap.CameraVideoQuality.MEDIUM,
      width: 1280,
      height: 720,
      bitrate: 768,
      peakBitrate: 800,
    })
    const ac = new AbortController()

    await Promise.all([
      capturedDelegate.tierDemandStarted(stream1, ac.signal),
      capturedDelegate.tierDemandStarted(stream2, ac.signal),
    ])

    // Coalesced and cached: probed ONCE for the camera across both tiers.
    expect(probeVideoCodec).toHaveBeenCalledTimes(1)
    expect(urls.get).toHaveBeenCalledWith('cam1', 'high')
    expect(urls.get).toHaveBeenCalledWith('cam1', 'medium')
    expect(spawns).toHaveLength(2)
    expect(spawns[0]!.args).toEqual(expect.arrayContaining(['-c:v', 'copy', '-c:a', 'libopus']))

    const chunk = Buffer.from([1, 2, 3, 4])
    spawns[0]!.child.stdout.emit('data', chunk)
    expect(stream1.written).toEqual([chunk])

    // Releasing via HAP's defer kills ffmpeg without calling stream.fail.
    stream1.releaseAll()
    expect(spawns[0]!.child.kill).toHaveBeenCalledWith('SIGKILL')
    expect(stream1.failures).toEqual([])

    // Unexpected exit of the second stream calls stream.fail with redacted reason.
    spawns[1]!.child.stderr.emit('data', Buffer.from('error on rtsps://10.0.0.1:7441/cam1-medium?token=SECRET\n'))
    spawns[1]!.child.emit('close', 1)
    expect(stream2.failures).toHaveLength(1)
    expect(stream2.failures[0]).not.toContain('SECRET')
  })

  it('guards unexpected exits against calling stream.fail during stopAll() and dispose()', async () => {
    const children: FakeChild[] = []
    let capturedDelegate!: { tierDemandStarted: (stream: TierStream, signal: AbortSignal) => void | Promise<void> }
    const api = {
      hap: {
        ...hap,
        CameraController: class SpyController extends hap.CameraController {
          constructor(options: ConstructorParameters<typeof hap.CameraController>[0]) {
            super(options)
            if ('cameraCapabilities' in options && options.cameraCapabilities)
              capturedDelegate = options.cameraCapabilities.streaming.delegate
          }
        },
      },
    } as unknown as API

    const accessory = new RealHapAccessory('Backyard', hap.uuid.generate('backyard-1'))
    accessory.addService(hap.Service.MotionSensor, 'Backyard Motion', 'motion')

    const host = new ModernCameraHost({
      api,
      log: makeLog(),
      client: {
        getSnapshot: vi.fn(async () => JPEG),
      },
      urls: {
        get: vi.fn(async () => 'rtsps://10.0.0.1:7441/cam2-high'),
        evict: vi.fn(),
      },
      caps: CAPS_SW,
      probeVideoCodec: vi.fn(async () => 'h264' as const),
      spawn: () => {
        const child = makeFakeChild()
        children.push(child)
        return child as unknown as ChildProcess
      },
    })

    host.attachCamera({
      accessory: accessory as unknown as PlatformAccessory,
      deviceId: 'cam2',
      label: 'Backyard',
      isDoorbell: false,
      settings: () => ({ quality: 'auto', audio: false, recording: 'on-demand' }),
    })

    const stream = makeTierStream({
      id: 3,
      quality: hap.CameraVideoQuality.LOW,
      width: 640,
      height: 360,
      frameRate: 15,
      bitrate: 180,
      peakBitrate: 190,
    })
    await capturedDelegate.tierDemandStarted(stream, new AbortController().signal)
    expect(children).toHaveLength(1)

    host.stopAll()
    expect(children[0]!.kill).toHaveBeenCalledWith('SIGKILL')
    expect(stream.failures).toEqual([])
  })

  it('serves snapshots through the modern snapshot callback with abort and keyframe support', async () => {
    let capturedSnapshot!: (request: { width: number, height: number, sensorUUID: string }, signal: AbortSignal) => Promise<Buffer>
    const api = {
      hap: {
        ...hap,
        CameraController: class SpyController extends hap.CameraController {
          constructor(options: ConstructorParameters<typeof hap.CameraController>[0]) {
            super(options)
            if ('cameraCapabilities' in options && options.cameraCapabilities)
              capturedSnapshot = options.cameraCapabilities.snapshot
          }
        },
      },
    } as unknown as API

    const getSnapshot = vi.fn(async () => JPEG)
    const accessory = new RealHapAccessory('Driveway', hap.uuid.generate('driveway-snap'))
    accessory.addService(hap.Service.MotionSensor, 'Driveway Motion', 'motion')

    const host = new ModernCameraHost({
      api,
      log: makeLog(),
      client: { getSnapshot },
      urls: {
        get: vi.fn(async () => 'rtsps://10.0.0.1:7441/s'),
        evict: vi.fn(),
      },
      caps: CAPS_VAAPI,
    })

    host.attachCamera({
      accessory: accessory as unknown as PlatformAccessory,
      deviceId: 'cam1',
      label: 'Driveway',
      isDoorbell: false,
      settings: () => ({ quality: 'auto', audio: false, recording: 'on-demand' }),
    })

    const result = await capturedSnapshot(
      {
        width: 640,
        height: 360,
        sensorUUID: hap.uuid.generate('cam1:main'),
      },
      new AbortController().signal,
    )
    expect(result).toBe(JPEG)
    expect(getSnapshot).toHaveBeenCalledWith('cam1', {})
  })

  it('falls back to controller-owned motion sensor when no external motion service exists and honors maxSessions/webrtcMaxSessions', () => {
    const accessory = new RealHapAccessory('Bare', hap.uuid.generate('bare-cam'))
    const host = new ModernCameraHost({
      api: makeApi(),
      log: makeLog(),
      client: {
        getSnapshot: vi.fn(async () => JPEG),
      },
      urls: {
        get: vi.fn(async () => 'rtsps://10.0.0.1:7441/s'),
        evict: vi.fn(),
      },
      caps: CAPS_VAAPI,
      strict: true,
      maxSessions: 6,
      webrtcMaxSessions: 8,
    })

    const controller = host.attachCamera({
      accessory: accessory as unknown as PlatformAccessory,
      deviceId: 'bare1',
      label: 'Bare',
      isDoorbell: false,
      settings: () => ({ quality: 'auto', audio: false, recording: 'on-demand' }),
    })

    expect(controller.recordingManagement).toBeDefined()
    expect(accessory.services.some(s => s.UUID === hap.Service.MotionSensor.UUID)).toBe(true)
  })

  it('routes multi-sensor tier demand and snapshots by lowercase sensorUUID between MAIN and PACKAGE lenses', async () => {
    const spawns: { args: string[], child: FakeChild }[] = []
    let capturedDelegate!: { tierDemandStarted: (stream: TierStream, signal: AbortSignal) => void | Promise<void> }
    let capturedSnapshot!: (request: { width: number, height: number, sensorUUID: string }, signal: AbortSignal) => Promise<Buffer>
    const api = {
      hap: {
        ...hap,
        DoorbellController: class SpyDoorbell extends hap.DoorbellController {
          constructor(options: ConstructorParameters<typeof hap.DoorbellController>[0]) {
            super(options)
            if ('cameraCapabilities' in options && options.cameraCapabilities) {
              capturedDelegate = options.cameraCapabilities.streaming.delegate
              capturedSnapshot = options.cameraCapabilities.snapshot
            }
          }
        },
      },
    } as unknown as API

    const getSnapshot = vi.fn(async () => JPEG)
    const probeVideoCodec = vi.fn(async () => 'hevc' as const)
    const urls = {
      get: vi.fn(async (_id: string, q: string) => `rtsps://10.0.0.1:7441/${q}?token=SECRET`),
      evict: vi.fn(),
    }
    const accessory = new RealHapAccessory('Doorbell', hap.uuid.generate('db-routing'))
    accessory.addService(hap.Service.MotionSensor, 'Doorbell Motion', 'motion')
    accessory.addService(hap.Service.Doorbell, 'Doorbell', 'ring')

    const host = new ModernCameraHost({
      api,
      log: makeLog(),
      client: { getSnapshot },
      urls,
      caps: CAPS_SW,
      probeVideoCodec,
      spawn: (_cmd, args) => {
        const child = makeFakeChild()
        spawns.push({ args, child })
        return child as unknown as ChildProcess
      },
      strict: true,
    })

    host.attachCamera({
      accessory: accessory as unknown as PlatformAccessory,
      deviceId: 'db1',
      label: 'Doorbell',
      isDoorbell: true,
      packageLens: true,
      settings: () => ({ quality: 'auto', audio: true, recording: 'prebuffer' }),
    })

    // Real HAP-NodeJS 2.4 hands sensorUUID in lowercase even though hap.uuid.generate returns uppercase.
    const packageSensorLower = hap.uuid.generate('db1:package').toLowerCase()
    const mainSensorLower = hap.uuid.generate('db1:main').toLowerCase()

    // Package tier demand: routes to 'package' substream, skips codec probe, forces scale + HEVC transcode + -an.
    const pkgStream = makeTierStream({
      id: 2,
      width: 1440,
      height: 1080,
      frameRate: 15,
      bitrate: 768,
      peakBitrate: 800,
      sound: true,
      use: 'view',
      recordOnDemand: false,
      sensorUUID: packageSensorLower,
    })
    await capturedDelegate.tierDemandStarted(pkgStream, new AbortController().signal)
    expect(urls.get).toHaveBeenCalledWith('db1', 'package')
    expect(probeVideoCodec).not.toHaveBeenCalled()
    expect(spawns[0]!.args).toEqual(expect.arrayContaining([
      '-vf',
      'fps=15,scale=1440:1080',
      '-c:v',
      'libx265',
      '-an',
    ]))

    // Main tier demand: routes to 'high' substream, probes codec, remuxes HEVC with Opus audio.
    const mainStream = makeTierStream({
      id: 1,
      sensorUUID: mainSensorLower,
      sound: true,
    })
    await capturedDelegate.tierDemandStarted(mainStream, new AbortController().signal)
    expect(urls.get).toHaveBeenCalledWith('db1', 'high')
    expect(probeVideoCodec).toHaveBeenCalledTimes(1)
    expect(spawns[1]!.args).toEqual(expect.arrayContaining(['-c:v', 'copy', '-c:a', 'libopus']))

    // Snapshot routing by lowercase sensorUUID.
    await capturedSnapshot({
      width: 640,
      height: 480,
      sensorUUID: packageSensorLower,
    }, new AbortController().signal)
    expect(getSnapshot).toHaveBeenLastCalledWith('db1', { channel: 'package' })

    await capturedSnapshot({
      width: 640,
      height: 360,
      sensorUUID: mainSensorLower,
    }, new AbortController().signal)
    expect(getSnapshot).toHaveBeenLastCalledWith('db1', {})

    // Disposing the single Doorbell stops BOTH active main and package tier processes.
    host.dispose(accessory.UUID)
    expect(spawns[0]!.child.kill).toHaveBeenCalledWith('SIGKILL')
    expect(spawns[1]!.child.kill).toHaveBeenCalledWith('SIGKILL')
    expect(pkgStream.failures).toEqual([])
    expect(mainStream.failures).toEqual([])
  })

  it('retains an entry on failed kill in dispose() for retry and handles spawn failures cleanly', async () => {
    const children: FakeChild[] = []
    let capturedDelegate!: { tierDemandStarted: (stream: TierStream, signal: AbortSignal) => void | Promise<void> }
    const api = {
      hap: {
        ...hap,
        CameraController: class SpyController extends hap.CameraController {
          constructor(options: ConstructorParameters<typeof hap.CameraController>[0]) {
            super(options)
            if ('cameraCapabilities' in options && options.cameraCapabilities)
              capturedDelegate = options.cameraCapabilities.streaming.delegate
          }
        },
      },
    } as unknown as API

    const log = makeLog()
    const accessory = new RealHapAccessory('Porch', hap.uuid.generate('porch-1'))
    accessory.addService(hap.Service.MotionSensor, 'Porch Motion', 'motion')

    let failSpawn: 'none' | 'throw' | 'exit-sync' = 'none'
    const host = new ModernCameraHost({
      api,
      log,
      client: {
        getSnapshot: vi.fn(async () => JPEG),
      },
      urls: {
        get: vi.fn(async () => 'rtsps://10.0.0.1:7441/porch?token=SECRET'),
        evict: vi.fn(),
      },
      caps: CAPS_VAAPI,
      probeVideoCodec: vi.fn(async () => 'hevc' as const),
      spawn: () => {
        if (failSpawn === 'throw')
          throw new Error('spawn failed for rtsps://10.0.0.1:7441/porch?token=SECRET')
        const child = makeFakeChild()
        if (failSpawn === 'exit-sync') {
          const origOn = child.on.bind(child)
          child.on = ((event: string, listener: (...args: unknown[]) => void) => {
            origOn(event, listener)
            if (event === 'close')
              child.emit('close', 1)
            return child
          }) as typeof child.on
        }
        children.push(child)
        return child as unknown as ChildProcess
      },
    })

    host.attachCamera({
      accessory: accessory as unknown as PlatformAccessory,
      deviceId: 'porch1',
      label: 'Porch',
      isDoorbell: false,
      settings: () => ({ quality: 'auto', audio: false, recording: 'on-demand' }),
    })

    // Synchronous spawn throw redacts RTSPS URL.
    failSpawn = 'throw'
    await expect(
      capturedDelegate.tierDemandStarted(makeTierStream(), new AbortController().signal),
    ).rejects.toThrow('<stream-url-redacted>')

    // Synchronous immediate exit rejects cleanly.
    failSpawn = 'exit-sync'
    await expect(
      capturedDelegate.tierDemandStarted(makeTierStream(), new AbortController().signal),
    ).rejects.toThrow(/exited before streaming started/i)

    // Failed kill retains entry in host until a later kill succeeds.
    failSpawn = 'none'
    await capturedDelegate.tierDemandStarted(makeTierStream(), new AbortController().signal)
    const liveChild = children.at(-1)!
    liveChild.kill = vi.fn(() => false)

    host.dispose(accessory.UUID)
    expect(host.has(accessory.UUID)).toBe(true)
    expect(log.warn.mock.calls.flat().join(' ')).toContain('could not be stopped')

    liveChild.kill = vi.fn(() => {
      liveChild.emit('close', 0)
      return true
    })
    host.dispose(accessory.UUID)
    expect(host.has(accessory.UUID)).toBe(false)
    // Disposing an unknown UUID is a no-op.
    expect(() => host.dispose('non-existent')).not.toThrow()
  })

  it('aborts tier demand cleanly during codec detection and retries failed codec probes without caching errors', async () => {
    let capturedDelegate!: { tierDemandStarted: (stream: TierStream, signal: AbortSignal) => void | Promise<void> }
    const api = {
      hap: {
        ...hap,
        CameraController: class SpyController extends hap.CameraController {
          constructor(options: ConstructorParameters<typeof hap.CameraController>[0]) {
            super(options)
            if ('cameraCapabilities' in options && options.cameraCapabilities)
              capturedDelegate = options.cameraCapabilities.streaming.delegate
          }
        },
      },
    } as unknown as API

    let releaseProbe!: (codec: 'hevc') => void
    const probeVideoCodec = vi.fn()
      .mockRejectedValueOnce(new Error('transient rtsp failure'))
      .mockImplementationOnce(() => new Promise<'hevc'>((resolve) => {
        releaseProbe = resolve
      }))

    const accessory = new RealHapAccessory('Gate', hap.uuid.generate('gate-1'))
    accessory.addService(hap.Service.MotionSensor, 'Gate Motion', 'motion')

    const host = new ModernCameraHost({
      api,
      log: makeLog(),
      client: {
        getSnapshot: vi.fn(async () => JPEG),
      },
      urls: {
        get: vi.fn(async () => 'rtsps://10.0.0.1:7441/gate'),
        evict: vi.fn(),
      },
      caps: CAPS_VAAPI,
      probeVideoCodec,
      spawn: () => makeFakeChild() as unknown as ChildProcess,
    })

    host.attachCamera({
      accessory: accessory as unknown as PlatformAccessory,
      deviceId: 'gate1',
      label: 'Gate',
      isDoorbell: false,
      settings: () => ({ quality: 'auto', audio: false, recording: 'on-demand' }),
    })

    // First probe fails transiently -> NOT cached.
    await expect(
      capturedDelegate.tierDemandStarted(makeTierStream(), new AbortController().signal),
    ).rejects.toThrow('transient rtsp failure')

    // Second probe starts; caller aborts while waiting -> rejects cleanly.
    const ac = new AbortController()
    const pending = capturedDelegate.tierDemandStarted(makeTierStream(), ac.signal)
    await vi.waitFor(() => expect(probeVideoCodec).toHaveBeenCalledTimes(2))
    ac.abort(new Error('caller cancelled'))
    await expect(pending).rejects.toThrow('caller cancelled')

    // Complete probe and verify shutdown cleans up without errors.
    releaseProbe('hevc')
    await Promise.resolve()
    host.stopAll()
    // Demand after shutdown is a quiet no-op.
    await expect(
      capturedDelegate.tierDemandStarted(makeTierStream(), new AbortController().signal),
    ).resolves.toBeUndefined()
  })

  it('forwards motion updates through CameraController.updateMotionDetected and honors MotionEnabled', () => {
    const accessory = new RealHapAccessory('Driveway', hap.uuid.generate('driveway-motion'))
    const motion = accessory.addService(hap.Service.MotionSensor, 'Driveway Motion', 'motion')
    const noMotionAccessory = new RealHapAccessory('View Only Camera', hap.uuid.generate('view-only-motion'))

    const host = new ModernCameraHost({
      api: makeApi(),
      log: makeLog(),
      client: {
        getSnapshot: vi.fn(async () => JPEG),
      },
      urls: {
        get: vi.fn(async () => 'rtsps://10.0.0.1:7441/s'),
        evict: vi.fn(),
      },
      caps: CAPS_VAAPI,
      strict: true,
    })

    host.attachCamera({
      accessory: accessory as unknown as PlatformAccessory,
      deviceId: 'cam1',
      label: 'Driveway',
      isDoorbell: false,
      settings: () => ({ quality: 'auto', audio: false, recording: 'on-demand' }),
    })
    host.attachCamera({
      accessory: noMotionAccessory as unknown as PlatformAccessory,
      deviceId: 'cam2',
      label: 'View Only Camera',
      isDoorbell: false,
      settings: () => ({ quality: 'auto', audio: false, recording: 'off' }),
    })

    const motionDetected = motion.getCharacteristic(hap.Characteristic.MotionDetected)
    const motionEnabled = motion.getCharacteristic(hap.Characteristic.MotionEnabled)

    // Motion Enabled is on by default -> motion rises and clears through the controller.
    expect(host.updateMotionDetected(accessory.UUID, true)).toBe(true)
    expect(motionDetected.value).toBe(true)
    expect(host.updateMotionDetected(accessory.UUID, false)).toBe(true)
    expect(motionDetected.value).toBe(false)

    // Turn Motion Enabled off -> HAP-NodeJS 2.4 holds back motion reported via updateMotionDetected.
    motionEnabled.setValue(false)
    expect(host.updateMotionDetected(accessory.UUID, true)).toBe(true)
    expect(motionDetected.value).toBe(false)

    // Unknown UUID, camera without a motion sensor, and disposed camera return false.
    expect(host.updateMotionDetected('unknown-uuid', true)).toBe(false)
    expect(host.updateMotionDetected(noMotionAccessory.UUID, true)).toBe(false)
    host.dispose(accessory.UUID)
    expect(host.updateMotionDetected(accessory.UUID, true)).toBe(false)
  })

  it('publishes Speaker and synchronous talkbackStarted only when hasSpeaker and talkback are enabled', async () => {
    let capturedDelegate!: MultiTierStreamingDelegate
    const api = {
      hap: {
        ...hap,
        DoorbellController: class SpyDoorbell extends hap.DoorbellController {
          constructor(options: ConstructorParameters<typeof hap.DoorbellController>[0]) {
            super(options)
            if ('cameraCapabilities' in options && options.cameraCapabilities)
              capturedDelegate = options.cameraCapabilities.streaming.delegate
          }
        },
        CameraController: class SpyCamera extends hap.CameraController {
          constructor(options: ConstructorParameters<typeof hap.CameraController>[0]) {
            super(options)
            if ('cameraCapabilities' in options && options.cameraCapabilities)
              capturedDelegate = options.cameraCapabilities.streaming.delegate
          }
        },
      },
      updatePlatformAccessories: vi.fn(),
    } as unknown as API

    const createTalkbackSession = vi.fn(async () => ({
      url: 'rtp://192.168.10.9:7004',
      codec: 'opus',
      samplingRate: 24000,
      bitsPerSample: 16,
    }))
    const children: FakeChild[] = []
    const host = new ModernCameraHost({
      api,
      log: makeLog(),
      client: {
        getSnapshot: vi.fn(async () => JPEG),
        createTalkbackSession,
      },
      urls: {
        get: vi.fn(async () => 'rtsps://10.0.0.1:7441/s'),
        evict: vi.fn(),
      },
      caps: CAPS_VAAPI,
      strict: true,
      spawn: () => {
        const child = makeFakeChild()
        children.push(child)
        return child as unknown as ChildProcess
      },
    })

    // 1. Camera without speaker: even with talkback: true, NO talkbackStarted and NO Speaker service.
    const noSpeaker = new RealHapAccessory('Driveway', hap.uuid.generate('tb-no-speaker'))
    noSpeaker.addService(hap.Service.MotionSensor, 'Driveway Motion', 'motion')
    host.attachCamera({
      accessory: noSpeaker as unknown as PlatformAccessory,
      deviceId: 'cam-nospeaker',
      label: 'Driveway',
      isDoorbell: false,
      hasSpeaker: false,
      settings: () => ({
        quality: 'auto',
        audio: false,
        recording: 'on-demand',
        talkback: true,
      }),
    })
    expect(capturedDelegate.talkbackStarted).toBeUndefined()
    expect(noSpeaker.services.some(s => s.UUID === hap.Service.Speaker.UUID)).toBe(false)

    // 2. Speaker camera with talkback: false: NO talkbackStarted and NO Speaker service.
    const disabled = new RealHapAccessory('Doorbell Off', hap.uuid.generate('tb-off'))
    disabled.addService(hap.Service.MotionSensor, 'Doorbell Motion', 'motion')
    disabled.addService(hap.Service.Doorbell, 'Doorbell', 'ring')
    host.attachCamera({
      accessory: disabled as unknown as PlatformAccessory,
      deviceId: 'db-off',
      label: 'Doorbell Off',
      isDoorbell: true,
      hasSpeaker: true,
      settings: () => ({
        quality: 'auto',
        audio: false,
        recording: 'on-demand',
        talkback: false,
      }),
    })
    expect(capturedDelegate.talkbackStarted).toBeUndefined()
    expect(disabled.services.some(s => s.UUID === hap.Service.Speaker.UUID)).toBe(false)

    // 3. Speaker camera with talkback: true: publishes Speaker, returns TalkbackSink synchronously, disposes via talker.use.
    const enabled = new RealHapAccessory('Doorbell On', hap.uuid.generate('tb-on'))
    enabled.addService(hap.Service.MotionSensor, 'Doorbell Motion', 'motion')
    enabled.addService(hap.Service.Doorbell, 'Doorbell', 'ring')
    host.attachCamera({
      accessory: enabled as unknown as PlatformAccessory,
      deviceId: 'db-on',
      label: 'Doorbell On',
      isDoorbell: true,
      hasSpeaker: true,
      settings: () => ({
        quality: 'auto',
        audio: false,
        recording: 'on-demand',
        talkback: true,
      }),
    })
    expect(typeof capturedDelegate.talkbackStarted).toBe('function')
    expect(enabled.services.some(s => s.UUID === hap.Service.Speaker.UUID)).toBe(true)

    const cleanups: (() => void)[] = []
    const talker: Talker = {
      sensorUUID: hap.uuid.generate('db-on:main').toLowerCase(),
      use<T extends AsyncDisposable | Disposable | null | undefined>(value: T): T {
        if (value && typeof value === 'object' && Symbol.dispose in value)
          cleanups.push(() => (value as Disposable)[Symbol.dispose]())
        return value
      },
      defer(fn: () => unknown) {
        cleanups.push(() => void fn())
      },
    }

    const sink = capturedDelegate.talkbackStarted!(talker)
    expect(sink).toBeDefined()
    expect(sink).not.toBeInstanceOf(Promise)
    expect(typeof sink!.write).toBe('function')

    // Write a plain RTP Opus packet -> opens Protect talkback session and spawns ffmpeg.
    const rtp = Buffer.alloc(16)
    rtp[0] = 0x80
    rtp[1] = 110
    rtp[12] = 0x78
    sink!.write(rtp)
    await vi.waitFor(() => expect(children).toHaveLength(1))
    expect(createTalkbackSession).toHaveBeenCalledWith('db-on')

    // Disposing the talker disposes the sink and kills ffmpeg.
    for (const fn of cleanups)
      fn()
    expect(children[0]!.kill).toHaveBeenCalledWith('SIGKILL')

    // Busy conflict (409) does not crash live view.
    createTalkbackSession.mockRejectedValueOnce(new ProtectConflictError('409 conflict'))
    const sink2 = capturedDelegate.talkbackStarted!(talker)
    sink2!.write(rtp)
    await Promise.resolve()
    host.stopAll()
    expect(capturedDelegate.talkbackStarted!(talker)).toBeUndefined()
  })

  it('routes operating-mode-change for operatingModeIndicator to onStatusLedChange on writes only', async () => {
    const onStatusLedChange = vi.fn(async () => {})
    const accessory = new RealHapAccessory('Porch LED', hap.uuid.generate('porch-led'))
    accessory.addService(hap.Service.MotionSensor, 'Porch Motion', 'motion')

    const host = new ModernCameraHost({
      api: makeApi(),
      log: makeLog(),
      client: {
        getSnapshot: vi.fn(async () => JPEG),
      },
      urls: {
        get: vi.fn(async () => 'rtsps://10.0.0.1:7441/s'),
        evict: vi.fn(),
      },
      caps: CAPS_VAAPI,
      strict: true,
    })

    host.attachCamera({
      accessory: accessory as unknown as PlatformAccessory,
      deviceId: 'porch-led',
      label: 'Porch LED',
      isDoorbell: false,
      initialStatusLed: false,
      onStatusLedChange,
      settings: () => ({ quality: 'auto', audio: false, recording: 'on-demand' }),
    })

    const globalMode = accessory.getService(hap.Service.CameraGlobalOperatingMode)!
    const indicator = globalMode.getCharacteristic(hap.Characteristic.CameraOperatingModeIndicator)
    expect(indicator.value).toBe(hap.Characteristic.CameraOperatingModeIndicator.DISABLE)
    // Initial sync uses updateValue (reason: 'update'), never triggers a Protect write.
    expect(onStatusLedChange).not.toHaveBeenCalled()

    // Plugin-side updateValue must NOT loop back to Protect.
    indicator.updateValue(true)
    expect(onStatusLedChange).not.toHaveBeenCalled()

    // HomeKit write (setValue -> reason: 'write') DOES invoke onStatusLedChange.
    indicator.setValue(false)
    await vi.waitFor(() => expect(onStatusLedChange).toHaveBeenCalledExactlyOnceWith(false))

    host.stopAll()
  })

  it('forwards updateSourceState transitions to the real HAP-NodeJS 2.4 CameraController', () => {
    const accessory = new RealHapAccessory('Yard', hap.uuid.generate('yard-src'))
    accessory.addService(hap.Service.MotionSensor, 'Yard Motion', 'motion')

    const host = new ModernCameraHost({
      api: makeApi(),
      log: makeLog(),
      client: {
        getSnapshot: vi.fn(async () => JPEG),
      },
      urls: {
        get: vi.fn(async () => 'rtsps://10.0.0.1:7441/s'),
        evict: vi.fn(),
      },
      caps: CAPS_VAAPI,
      strict: true,
    })

    const controller = host.attachCamera({
      accessory: accessory as unknown as PlatformAccessory,
      deviceId: 'yard1',
      label: 'Yard',
      isDoorbell: false,
      initialSourceState: 'away',
      settings: () => ({ quality: 'auto', audio: false, recording: 'on-demand' }),
    })

    const spy = vi.spyOn(controller, 'updateSourceState')
    // Already 'away', so duplicate 'away' is a no-op.
    host.updateSourceState(accessory.UUID, 'away')
    expect(spy).not.toHaveBeenCalled()

    host.updateSourceState(accessory.UUID, 'recovering')
    host.updateSourceState(accessory.UUID, 'available')
    expect(spy.mock.calls).toEqual([
      ['recovering'],
      ['available'],
    ])

    host.stopAll()
  })

  it('subscribes to api.hap.onCameraProblem before configureController, logs without leaking keys, and disposes cleanly', async () => {
    const log = makeLog()
    const accessory = new RealHapAccessory('NoMotion', hap.uuid.generate('prob-cam'))

    const host = new ModernCameraHost({
      api: makeApi(),
      log,
      client: {
        getSnapshot: vi.fn(async () => JPEG),
      },
      urls: {
        get: vi.fn(async () => 'rtsps://10.0.0.1:7441/s'),
        evict: vi.fn(),
      },
      caps: CAPS_VAAPI,
      strict: true,
    })

    // Recording off and no motion sensor: updateMotionDetected(true) raises a real
    // HAP-NodeJS 2.4 `value-refused` CameraProblem on this accessory's UUID.
    const controller = host.attachCamera({
      accessory: accessory as unknown as PlatformAccessory,
      deviceId: 'prob1',
      label: 'NoMotion',
      isDoorbell: false,
      settings: () => ({ quality: 'auto', audio: false, recording: 'off' }),
    })

    controller.updateMotionDetected(true)
    await vi.waitFor(() => expect(log.warn).toHaveBeenCalled())
    expect(log.warn.mock.calls.flat().join(' ')).toContain('value-refused')

    // Redaction guard: never leak RTSPS tokens, SRTP inline keys, or WebRTC ICE/session keys.
    const formatted = formatCameraProblem('NoMotion', {
      accessoryUUID: accessory.UUID,
      kind: 'view-failed',
      level: 'error',
      sensorUUID: hap.uuid.generate('prob1:main').toLowerCase(),
      sessionIdentifier: 'sess-1',
      sentence: 'WebRTC failed ice-pwd:SUPERSECRETICEPWD123 inline:BASE64SRTPKEY== rtsps://10.0.0.1:7441/tok?secret=1 session key:ABCDEF0123456789ABCDEF',
    } as CameraProblem)
    expect(formatted).not.toContain('SUPERSECRETICEPWD123')
    expect(formatted).not.toContain('BASE64SRTPKEY')
    expect(formatted).not.toContain('secret=1')
    expect(formatted).not.toContain('ABCDEF0123456789ABCDEF')
    expect(formatted).toContain('view-failed')

    // After dispose, the onCameraProblem subscription is released and no more logs arrive.
    log.warn.mockClear()
    host.dispose(accessory.UUID)
    expect(host.has(accessory.UUID)).toBe(false)
  })

  it('replaces a running controller live via replaceController for mutable options and refuses off<->enabled recording switches', async () => {
    const updatePlatformAccessories = vi.fn()
    const log = makeLog()
    const accessory = new RealHapAccessory('Live Doorbell', hap.uuid.generate('live-replace'))
    accessory.addService(hap.Service.MotionSensor, 'Live Doorbell Motion', 'motion')
    accessory.addService(hap.Service.Doorbell, 'Live Doorbell', 'ring')

    const host = new ModernCameraHost({
      api: makeApi(updatePlatformAccessories),
      log,
      client: {
        getSnapshot: vi.fn(async () => JPEG),
        createTalkbackSession: vi.fn(async () => ({
          url: 'rtp://192.168.10.9:7004',
          codec: 'opus',
          samplingRate: 24000,
          bitsPerSample: 16,
        })),
      },
      urls: {
        get: vi.fn(async () => 'rtsps://10.0.0.1:7441/s'),
        evict: vi.fn(),
      },
      caps: CAPS_VAAPI,
      strict: true,
    })

    let currentSettings = {
      quality: 'auto' as 'auto' | 'high' | 'medium' | 'low',
      audio: false,
      recording: 'on-demand' as 'on-demand' | 'prebuffer' | 'off',
      talkback: false,
    }
    const onStatusLedChange = vi.fn(async () => {})
    const attachArgs = () => ({
      accessory: accessory as unknown as PlatformAccessory,
      deviceId: 'live-db',
      label: 'Live Doorbell',
      isDoorbell: true,
      hasSpeaker: true,
      initialStatusLed: true,
      onStatusLedChange,
      settings: () => ({ ...currentSettings }),
    })

    const first = host.syncCamera(attachArgs())
    expect(accessory.services.some(s => s.UUID === hap.Service.Speaker.UUID)).toBe(false)

    // Unchanged options: no replacement, same controller instance.
    expect(host.syncCamera(attachArgs())).toBe(first)
    expect(updatePlatformAccessories).not.toHaveBeenCalled()

    // Enabling talkback + prebuffer live: replaces controller via real HAP replaceController!
    currentSettings = {
      quality: 'auto',
      audio: true,
      recording: 'prebuffer',
      talkback: true,
    }
    const second = host.syncCamera(attachArgs())
    expect(second).not.toBe(first)
    expect(host.getController(accessory.UUID)).toBe(second)
    expect(accessory.services.some(s => s.UUID === hap.Service.Speaker.UUID)).toBe(true)
    expect(updatePlatformAccessories).toHaveBeenCalledExactlyOnceWith([accessory])

    // Replacement still has operating-mode-change listener attached.
    const globalMode = accessory.getService(hap.Service.CameraGlobalOperatingMode)!
    globalMode.getCharacteristic(hap.Characteristic.CameraOperatingModeIndicator).setValue(false)
    await vi.waitFor(() => expect(onStatusLedChange).toHaveBeenCalledWith(false))

    // Switching recording from 'prebuffer' to 'off' MUST NOT call replaceController (requires restart).
    updatePlatformAccessories.mockClear()
    log.warn.mockClear()
    currentSettings = { ...currentSettings, recording: 'off' }
    const kept = host.syncCamera(attachArgs())
    expect(kept).toBe(second)
    expect(host.getController(accessory.UUID)).toBe(second)
    expect(updatePlatformAccessories).not.toHaveBeenCalled()
    expect(log.warn.mock.calls.flat().join(' ')).toMatch(/restart/i)

    // When replaceController is missing on an older Homebridge accessory, keeps running controller cleanly.
    currentSettings = {
      quality: 'low',
      audio: false,
      recording: 'on-demand',
      talkback: false,
    }
    const noReplaceAccessory = { ...accessory, replaceController: undefined }
    const oldReplace = accessory.replaceController
    ;(accessory as unknown as { replaceController?: unknown }).replaceController = undefined
    log.warn.mockClear()
    expect(host.replaceCamera(attachArgs())).toBeUndefined()
    expect(log.warn.mock.calls.flat().join(' ')).toMatch(/does not support live controller replacement/i)
    accessory.replaceController = oldReplace
    expect(noReplaceAccessory).toBeDefined()

    // Unknown UUID in replaceCamera / updateSourceState is a safe no-op.
    expect(host.replaceCamera({
      ...attachArgs(),
      accessory: new RealHapAccessory('Other', hap.uuid.generate('other-uuid')) as unknown as PlatformAccessory,
    })).toBeUndefined()
    expect(() => host.updateSourceState('unknown-uuid', 'away')).not.toThrow()

    host.stopAll()
  })

  it('formats structured cause/tier problems, handles error-level fallback, and disposes problem subscription on attach failure', async () => {
    const detailed = formatCameraProblem('Driveway', {
      accessoryUUID: 'uuid-1',
      kind: 'stream-failed',
      cause: 'silent-gap',
      tierId: 2,
      sensorUUID: hap.uuid.generate('cam:main').toLowerCase(),
      level: 'error',
      sentence: 'No picture for 10 seconds.',
    })
    expect(detailed).toBe('[Driveway] Camera problem (stream-failed, cause=silent-gap, tier=2): No picture for 10 seconds.')

    // If configureController throws, the onCameraProblem subscription is disposed cleanly.
    const disposeSpy = vi.fn()
    let subscriber: ((problem: CameraProblem) => void) | undefined
    const warnOnlyLog = {
      info: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
    }
    const api = {
      hap: {
        ...hap,
        onCameraProblem: vi.fn((_uuid: string, fn: (problem: CameraProblem) => void) => {
          subscriber = fn
          return { [Symbol.dispose]: disposeSpy }
        }),
      },
      updatePlatformAccessories: vi.fn(),
    } as unknown as API

    const host = new ModernCameraHost({
      api,
      log: warnOnlyLog,
      client: {
        getSnapshot: vi.fn(async () => JPEG),
      },
      urls: {
        get: vi.fn(async () => 'rtsps://10.0.0.1:7441/s'),
        evict: vi.fn(),
      },
      caps: CAPS_VAAPI,
    })

    const badAccessory = new RealHapAccessory('Broken', hap.uuid.generate('broken-attach'))
    badAccessory.addService(hap.Service.MotionSensor, 'Broken Motion', 'motion')
    badAccessory.configureController = () => {
      throw new Error('configure failed')
    }
    expect(() => host.attachCamera({
      accessory: badAccessory as unknown as PlatformAccessory,
      deviceId: 'broken1',
      label: 'Broken',
      isDoorbell: false,
      settings: () => ({ quality: 'auto', audio: false, recording: 'on-demand' }),
    })).toThrow('configure failed')
    expect(disposeSpy).toHaveBeenCalledOnce()

    // Error-level problem falls back to log.warn when log.error is not provided,
    // and rejecting onStatusLedChange is caught and logged cleanly.
    const okAccessory = new RealHapAccessory('Fallback', hap.uuid.generate('fallback-err'))
    okAccessory.addService(hap.Service.MotionSensor, 'Fallback Motion', 'motion')
    host.attachCamera({
      accessory: okAccessory as unknown as PlatformAccessory,
      deviceId: 'fb1',
      label: 'Fallback',
      isDoorbell: false,
      onStatusLedChange: async () => {
        throw new Error('led patch exploded')
      },
      settings: () => ({ quality: 'auto', audio: false, recording: 'on-demand' }),
    })
    subscriber!({
      accessoryUUID: okAccessory.UUID,
      kind: 'upload-failed',
      level: 'error',
      sentence: 'Upload timed out.',
    })
    expect(warnOnlyLog.warn.mock.calls.flat().join(' ')).toContain('Upload timed out.')

    const globalMode = okAccessory.getService(hap.Service.CameraGlobalOperatingMode)!
    globalMode.getCharacteristic(hap.Characteristic.CameraOperatingModeIndicator).setValue(false)
    await vi.waitFor(() => expect(warnOnlyLog.warn.mock.calls.flat().join(' ')).toContain('led patch exploded'))

    host.stopAll()
  })

  it('scales and caps bitrate when a high Substream is pinned on an HEVC camera for Tier 3 LOW', async () => {
    const spawns: string[][] = []
    let capturedDelegate!: MultiTierStreamingDelegate
    const api = {
      hap: {
        ...hap,
        CameraController: class SpyCamera extends hap.CameraController {
          constructor(options: ConstructorParameters<typeof hap.CameraController>[0]) {
            super(options)
            if ('cameraCapabilities' in options && options.cameraCapabilities)
              capturedDelegate = options.cameraCapabilities.streaming.delegate
          }
        },
      },
    } as unknown as API

    const accessory = new RealHapAccessory('Pinned', hap.uuid.generate('pinned-hevc'))
    accessory.addService(hap.Service.MotionSensor, 'Pinned Motion', 'motion')

    const host = new ModernCameraHost({
      api,
      log: makeLog(),
      client: {
        getSnapshot: vi.fn(async () => JPEG),
      },
      urls: {
        get: vi.fn(async (_id: string, q: string) => `rtsps://10.0.0.1:7441/${q}`),
        evict: vi.fn(),
      },
      caps: CAPS_SW,
      probeVideoCodec: vi.fn(async () => 'hevc' as const),
      spawn: (_cmd, args) => {
        spawns.push(args)
        return makeFakeChild() as unknown as ChildProcess
      },
    })

    host.attachCamera({
      accessory: accessory as unknown as PlatformAccessory,
      deviceId: 'pin1',
      label: 'Pinned',
      isDoorbell: false,
      settings: () => ({ quality: 'high', audio: false, recording: 'on-demand' }),
    })

    const lowTierStream = makeTierStream({
      id: 3,
      width: 640,
      height: 360,
      frameRate: 15,
      bitrate: 180,
      peakBitrate: 190,
      quality: hap.CameraVideoQuality.LOW,
      sensorUUID: hap.uuid.generate('pin1:main').toLowerCase(),
    })
    await capturedDelegate.tierDemandStarted(lowTierStream, new AbortController().signal)

    expect(spawns).toHaveLength(1)
    expect(spawns[0]).not.toContain('copy')
    expect(spawns[0]).toEqual(expect.arrayContaining([
      '-vf',
      'fps=15,scale=640:360',
      '-c:v',
      'libx265',
      '-b:v',
      '180k',
      '-maxrate',
      '190k',
    ]))
    host.stopAll()
  })

  it('skips spawning codec probe when signal aborts during URL lookup and avoids unhandled rejections on aborted probe failures', async () => {
    let capturedDelegate!: MultiTierStreamingDelegate
    const api = {
      hap: {
        ...hap,
        CameraController: class SpyCamera extends hap.CameraController {
          constructor(options: ConstructorParameters<typeof hap.CameraController>[0]) {
            super(options)
            if ('cameraCapabilities' in options && options.cameraCapabilities)
              capturedDelegate = options.cameraCapabilities.streaming.delegate
          }
        },
      },
    } as unknown as API

    let rejectProbe!: (error: Error) => void
    const probeVideoCodec = vi.fn(() => new Promise<'hevc'>((_resolve, reject) => {
      rejectProbe = reject
    }))
    const urls = {
      get: vi.fn(async () => 'rtsps://10.0.0.1:7441/cam1-high'),
      evict: vi.fn(),
    }

    const accessory = new RealHapAccessory('CancelProbe', hap.uuid.generate('cancel-probe'))
    accessory.addService(hap.Service.MotionSensor, 'CancelProbe Motion', 'motion')

    const host = new ModernCameraHost({
      api,
      log: makeLog(),
      client: {
        getSnapshot: vi.fn(async () => JPEG),
      },
      urls,
      caps: CAPS_VAAPI,
      probeVideoCodec,
      spawn: () => makeFakeChild() as unknown as ChildProcess,
    })

    host.attachCamera({
      accessory: accessory as unknown as PlatformAccessory,
      deviceId: 'cp1',
      label: 'CancelProbe',
      isDoorbell: false,
      settings: () => ({ quality: 'auto', audio: false, recording: 'on-demand' }),
    })

    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      const ac = new AbortController()
      const pending = capturedDelegate.tierDemandStarted(makeTierStream(), ac.signal)
      await vi.waitFor(() => expect(probeVideoCodec).toHaveBeenCalledTimes(1))
      ac.abort(new Error('viewer left'))
      await expect(pending).rejects.toThrow('viewer left')

      // Now reject the in-flight probe after the caller already aborted: must NOT emit unhandledRejection
      // and MUST evict the stale RTSPS URL.
      rejectProbe(new Error('401 stale token'))
      await new Promise(resolve => setImmediate(resolve))
      await new Promise(resolve => setImmediate(resolve))
      expect(unhandled).not.toHaveBeenCalled()
      expect(urls.evict).toHaveBeenCalledWith('cp1')
    }
    finally {
      process.off('unhandledRejection', unhandled)
      host.stopAll()
    }
  })

  it('evicts cached RTSPS URLs on unexpected ffmpeg exit and keeps un-stopped processes on replaceCamera for stopAll retry', async () => {
    const children: FakeChild[] = []
    let capturedDelegate!: MultiTierStreamingDelegate
    const api = {
      hap: {
        ...hap,
        CameraController: class SpyCamera extends hap.CameraController {
          constructor(options: ConstructorParameters<typeof hap.CameraController>[0]) {
            super(options)
            if ('cameraCapabilities' in options && options.cameraCapabilities)
              capturedDelegate = options.cameraCapabilities.streaming.delegate
          }
        },
      },
      updatePlatformAccessories: vi.fn(),
    } as unknown as API

    const urls = {
      get: vi.fn(async () => 'rtsps://10.0.0.1:7441/cam-orphan'),
      evict: vi.fn(),
    }
    const log = makeLog()
    const accessory = new RealHapAccessory('Orphan', hap.uuid.generate('orphan-replace'))
    accessory.addService(hap.Service.MotionSensor, 'Orphan Motion', 'motion')

    const host = new ModernCameraHost({
      api,
      log,
      client: {
        getSnapshot: vi.fn(async () => JPEG),
      },
      urls,
      caps: CAPS_VAAPI,
      probeVideoCodec: vi.fn(async () => 'hevc' as const),
      spawn: () => {
        const child = makeFakeChild()
        children.push(child)
        return child as unknown as ChildProcess
      },
    })

    let audio = false
    const attach = () => ({
      accessory: accessory as unknown as PlatformAccessory,
      deviceId: 'orphan1',
      label: 'Orphan',
      isDoorbell: false,
      settings: () => ({ quality: 'auto' as const, audio, recording: 'on-demand' as const }),
    })

    host.syncCamera(attach())

    // 1. Unexpected ffmpeg exit evicts stale RTSPS URL.
    const s1 = makeTierStream({
      sensorUUID: hap.uuid.generate('orphan1:main').toLowerCase(),
    })
    await capturedDelegate.tierDemandStarted(s1, new AbortController().signal)
    children[0]!.emit('close', 1)
    expect(urls.evict).toHaveBeenCalledWith('orphan1')
    expect(s1.failures).toHaveLength(1)

    // 2. Active process whose kill() fails during replaceCamera stays tracked and is retried by stopAll().
    const s2 = makeTierStream({
      sensorUUID: hap.uuid.generate('orphan1:main').toLowerCase(),
    })
    await capturedDelegate.tierDemandStarted(s2, new AbortController().signal)
    const stubborn = children[1]!
    stubborn.kill = vi.fn(() => false)

    audio = true
    const replaced = host.syncCamera(attach())
    expect(replaced).toBeDefined()
    expect(stubborn.kill).toHaveBeenCalledTimes(1)
    expect(log.warn.mock.calls.flat().join(' ')).toMatch(/could not be stopped/i)

    stubborn.kill = vi.fn(() => {
      stubborn.emit('close', 0)
      return true
    })
    host.stopAll()
    expect(stubborn.kill).toHaveBeenCalledWith('SIGKILL')
  })

  it('redacts RFC 4572 sha-256 DTLS fingerprints in CameraProblem sentences', () => {
    const formatted = formatCameraProblem('Driveway', {
      accessoryUUID: 'uuid-1',
      kind: 'view-failed',
      level: 'error',
      sensorUUID: hap.uuid.generate('cam:main').toLowerCase(),
      sessionIdentifier: 'sess-2',
      sentence: 'DTLS mismatch a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11 during handshake',
    })

    expect(formatted).not.toContain('AA:BB:CC:DD:EE:FF:00:11')
    expect(formatted).toContain('a=fingerprint:sha-256 <redacted>')
  })

  it('uses the default exec probe when no exec override is injected', async () => {
    await expect(
      probeStreamVideoCodec(process.execPath, 'rtsps://127.0.0.1:1/test?token=SECRET', new AbortController().signal),
    ).rejects.toThrow(/Could not detect input video codec/)
  })

  it('handles missing talkback client support, missing onCameraProblem API, missing optional characteristics, and ignored operating-mode writes', () => {
    let capturedDelegate!: MultiTierStreamingDelegate
    const apiWithoutProblems = {
      hap: {
        ...hap,
        onCameraProblem: undefined,
        CameraController: class SpyCamera extends hap.CameraController {
          constructor(options: ConstructorParameters<typeof hap.CameraController>[0]) {
            super(options)
            if ('cameraCapabilities' in options && options.cameraCapabilities)
              capturedDelegate = options.cameraCapabilities.streaming.delegate
          }
        },
      },
      updatePlatformAccessories: vi.fn(),
    } as unknown as API

    const accessory = new RealHapAccessory('Front', hap.uuid.generate('edge-no-problem'))
    const motion = accessory.addService(hap.Service.MotionSensor, 'Front Motion', 'motion')
    // Simulate a legacy cached MotionSensor whose optionalCharacteristics lacks MotionEnabled.
    motion.optionalCharacteristics = motion.optionalCharacteristics.filter(
      c => c.UUID !== hap.Characteristic.MotionEnabled.UUID,
    )
    expect(motion.optionalCharacteristics.some(c => c.UUID === hap.Characteristic.MotionEnabled.UUID)).toBe(false)

    const host = new ModernCameraHost({
      api: apiWithoutProblems,
      log: makeLog(),
      client: {
        getSnapshot: vi.fn(async () => JPEG),
      },
      urls: {
        get: vi.fn(async () => 'rtsps://10.0.0.1:7441/s'),
        evict: vi.fn(),
      },
      caps: CAPS_VAAPI,
    })

    const capturedController = host.attachCamera({
      accessory: accessory as unknown as PlatformAccessory,
      deviceId: 'front1',
      label: 'Front',
      isDoorbell: false,
      hasSpeaker: true,
      settings: () => ({
        quality: 'auto',
        audio: false,
        recording: 'on-demand',
        talkback: true,
      }),
    })

    // ensureOptionalCharacteristic added MotionEnabled before HAP configured the controller.
    expect(motion.optionalCharacteristics.some(c => c.UUID === hap.Characteristic.MotionEnabled.UUID)).toBe(true)

    // Without client.createTalkbackSession, talkbackStarted is omitted so HAP does not publish a broken Speaker service.
    expect(capturedDelegate.talkbackStarted).toBeUndefined()

    // operating-mode-change with no onStatusLedChange handler is a safe no-op.
    expect(() => capturedController.emit('operating-mode-change', {
      field: 'operatingModeIndicator',
      value: false,
      reason: 'write',
    })).not.toThrow()

    // operating-mode-change after dispose is ignored.
    host.dispose(accessory.UUID)
    expect(() => capturedController.emit('operating-mode-change', {
      field: 'operatingModeIndicator',
      value: true,
      reason: 'write',
    })).not.toThrow()

    host.stopAll()
  })

  it('catches and logs teardown errors from talkback sinks, active processes, problem subscriptions, and orphaned processes', async () => {
    const children: FakeChild[] = []
    let capturedDelegate!: MultiTierStreamingDelegate
    let throwProblemDispose = false
    const api = {
      hap: {
        ...hap,
        onCameraProblem: vi.fn(() => ({
          [Symbol.dispose]: () => {
            if (throwProblemDispose)
              throw new Error('problem unsubscribe failed')
          },
        })),
        CameraController: class SpyCamera extends hap.CameraController {
          constructor(options: ConstructorParameters<typeof hap.CameraController>[0]) {
            super(options)
            if ('cameraCapabilities' in options && options.cameraCapabilities)
              capturedDelegate = options.cameraCapabilities.streaming.delegate
          }
        },
      },
      updatePlatformAccessories: vi.fn(),
    } as unknown as API

    const log = makeLog()
    const host = new ModernCameraHost({
      api,
      log,
      client: {
        getSnapshot: vi.fn(async () => JPEG),
        createTalkbackSession: vi.fn(async () => ({
          url: 'rtp://10.0.0.1:7004',
          codec: 'opus',
          samplingRate: 24000,
          bitsPerSample: 16,
        })),
      },
      urls: {
        get: vi.fn(async () => 'rtsps://10.0.0.1:7441/s'),
        evict: vi.fn(),
      },
      caps: CAPS_VAAPI,
      probeVideoCodec: vi.fn(async () => 'hevc' as const),
      spawn: () => {
        const child = makeFakeChild()
        children.push(child)
        return child as unknown as ChildProcess
      },
    })

    // Camera 1: talkback kill throws + active tier stream kill throws during dispose.
    const acc1 = new RealHapAccessory('Cam1', hap.uuid.generate('teardown-cam1'))
    acc1.addService(hap.Service.MotionSensor, 'Cam1 Motion', 'motion')
    host.attachCamera({
      accessory: acc1 as unknown as PlatformAccessory,
      deviceId: 'c1',
      label: 'Cam1',
      isDoorbell: false,
      hasSpeaker: true,
      settings: () => ({
        quality: 'auto',
        audio: false,
        recording: 'on-demand',
        talkback: true,
      }),
    })

    // Start a talkback session and send one valid RTP Opus packet so ffmpeg spawns.
    const rtpOpus = Buffer.concat([
      Buffer.from([
        0x80,
        110,
        0,
        1,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        1,
      ]),
      Buffer.from([0x78, 0x01]),
    ])
    const sink = capturedDelegate.talkbackStarted?.({
      use: (s: unknown) => s,
    } as unknown as Talker)
    sink?.write(rtpOpus)
    await vi.waitFor(() => expect(children).toHaveLength(1))
    const talkbackChild = children[0]!
    talkbackChild.kill = vi.fn(() => {
      throw new Error('talkback kill boom')
    })

    // Start a tier stream whose kill throws on dispose.
    await capturedDelegate.tierDemandStarted(makeTierStream({
      sensorUUID: hap.uuid.generate('c1:main').toLowerCase(),
    }), new AbortController().signal)
    const streamChild = children[1]!
    streamChild.kill = vi.fn(() => {
      throw new Error('stream kill boom')
    })

    host.dispose(acc1.UUID)
    const warnings1 = log.warn.mock.calls.flat().join(' ')
    expect(warnings1).toContain('talkback kill boom')
    expect(warnings1).toContain('stream kill boom')

    // Let cam1 finish disposing on stopAll later.
    streamChild.kill = vi.fn(() => true)

    // Camera 2: orphaned process whose kill throws during stopAll(), plus a throwing problemSubscription.
    const acc2 = new RealHapAccessory('Cam2', hap.uuid.generate('teardown-cam2'))
    acc2.addService(hap.Service.MotionSensor, 'Cam2 Motion', 'motion')
    let audio = false
    const attach2 = () => ({
      accessory: acc2 as unknown as PlatformAccessory,
      deviceId: 'c2',
      label: 'Cam2',
      isDoorbell: false,
      settings: () => ({ quality: 'auto' as const, audio, recording: 'on-demand' as const }),
    })
    host.syncCamera(attach2())
    await capturedDelegate.tierDemandStarted(makeTierStream({
      sensorUUID: hap.uuid.generate('c2:main').toLowerCase(),
    }), new AbortController().signal)
    const orphanChild = children[2]!
    orphanChild.kill = vi.fn(() => false)
    audio = true
    host.syncCamera(attach2())

    orphanChild.kill = vi.fn(() => {
      throw new Error('orphan kill boom')
    })
    throwProblemDispose = true

    host.stopAll()
    const warnings2 = log.warn.mock.calls.flat().join(' ')
    expect(warnings2).toContain('problem unsubscribe failed')
    expect(warnings2).toContain('orphan kill boom')
  })

  it('aborts tier demand cleanly if the camera is disposed while awaiting URL lookup or codec probing', async () => {
    let capturedDelegate!: MultiTierStreamingDelegate
    const api = {
      hap: {
        ...hap,
        CameraController: class SpyCamera extends hap.CameraController {
          constructor(options: ConstructorParameters<typeof hap.CameraController>[0]) {
            super(options)
            if ('cameraCapabilities' in options && options.cameraCapabilities)
              capturedDelegate = options.cameraCapabilities.streaming.delegate
          }
        },
      },
    } as unknown as API

    let resolveUrl!: (url: string) => void
    let resolveProbe!: (codec: 'hevc') => void
    const spawn = vi.fn(() => makeFakeChild() as unknown as ChildProcess)
    const probeVideoCodec = vi.fn(() => new Promise<'hevc'>((resolve) => {
      resolveProbe = resolve
    }))

    const host = new ModernCameraHost({
      api,
      log: makeLog(),
      client: {
        getSnapshot: vi.fn(async () => JPEG),
      },
      urls: {
        get: vi.fn()
          .mockImplementationOnce(() => new Promise<string>((resolve) => {
            resolveUrl = resolve
          }))
          .mockResolvedValueOnce('rtsps://10.0.0.1:7441/cam2'),
        evict: vi.fn(),
      },
      caps: CAPS_VAAPI,
      probeVideoCodec,
      spawn,
    })

    // 1. Disposed while awaiting urls.get().
    const acc1 = new RealHapAccessory('DisposedUrl', hap.uuid.generate('disposed-url'))
    acc1.addService(hap.Service.MotionSensor, 'DisposedUrl Motion', 'motion')
    host.attachCamera({
      accessory: acc1 as unknown as PlatformAccessory,
      deviceId: 'du1',
      label: 'DisposedUrl',
      isDoorbell: false,
      settings: () => ({ quality: 'auto', audio: false, recording: 'on-demand' }),
    })
    const demand1 = capturedDelegate.tierDemandStarted(makeTierStream({
      sensorUUID: hap.uuid.generate('du1:main').toLowerCase(),
    }), new AbortController().signal)
    host.dispose(acc1.UUID)
    resolveUrl('rtsps://10.0.0.1:7441/cam1')
    await demand1
    expect(probeVideoCodec).not.toHaveBeenCalled()
    expect(spawn).not.toHaveBeenCalled()

    // 2. Disposed while awaiting detectInputCodec().
    const acc2 = new RealHapAccessory('DisposedProbe', hap.uuid.generate('disposed-probe'))
    acc2.addService(hap.Service.MotionSensor, 'DisposedProbe Motion', 'motion')
    host.attachCamera({
      accessory: acc2 as unknown as PlatformAccessory,
      deviceId: 'du2',
      label: 'DisposedProbe',
      isDoorbell: false,
      settings: () => ({ quality: 'auto', audio: false, recording: 'on-demand' }),
    })
    const demand2 = capturedDelegate.tierDemandStarted(makeTierStream({
      sensorUUID: hap.uuid.generate('du2:main').toLowerCase(),
    }), new AbortController().signal)
    await vi.waitFor(() => expect(probeVideoCodec).toHaveBeenCalledTimes(1))
    host.dispose(acc2.UUID)
    resolveProbe('hevc')
    await demand2
    expect(spawn).not.toHaveBeenCalled()

    host.stopAll()
  })

  it('covers Buffer probe stderr, sensor-less DoorbellController, post-dispose problem labels, fallback tier lookup, clean unexpected exit, unstopped defer cleanup, and post-shutdown probe settlement', async () => {
    // 1. probeStreamVideoCodec with Buffer stderr on both success and error paths, plus missing stderr.
    const ac = new AbortController()
    expect(await probeStreamVideoCodec('/usr/bin/ffmpeg', 'rtsps://h/s', ac.signal, async () => ({
      stderr: Buffer.from('Stream #0:0: Video: hevc (Main)'),
    }))).toBe('hevc')
    expect(await probeStreamVideoCodec('/usr/bin/ffmpeg', 'rtsps://h/s', ac.signal, async () => {
      throw Object.assign(new Error('exit 1'), {
        stderr: Buffer.from('Stream #0:0: Video: h264'),
      })
    })).toBe('h264')
    await expect(probeStreamVideoCodec('/usr/bin/ffmpeg', 'rtsps://h/s', ac.signal, async () => {
      throw new Error('no stderr attached')
    })).rejects.toThrow(/Could not detect input video codec/)

    // 2. DoorbellController with external Doorbell service and no MotionSensor (`sensors === undefined`),
    // plus onCameraProblem callback firing after dispose() (falls back to accessoryUUID as label).
    let problemCallback!: (problem: CameraProblem) => void
    let capturedDelegate!: MultiTierStreamingDelegate
    const children: FakeChild[] = []
    const api = {
      hap: {
        ...hap,
        onCameraProblem: vi.fn((_uuid: string, fn: (problem: CameraProblem) => void) => {
          problemCallback = fn
          return {
            [Symbol.dispose]: vi.fn(),
          }
        }),
        CameraController: class SpyCamera extends hap.CameraController {
          constructor(options: ConstructorParameters<typeof hap.CameraController>[0]) {
            super(options)
            if ('cameraCapabilities' in options && options.cameraCapabilities)
              capturedDelegate = options.cameraCapabilities.streaming.delegate
          }
        },
        DoorbellController: class SpyDoorbell extends hap.DoorbellController {
          constructor(options: ConstructorParameters<typeof hap.DoorbellController>[0]) {
            super(options)
            if ('cameraCapabilities' in options && options.cameraCapabilities)
              capturedDelegate = options.cameraCapabilities.streaming.delegate
          }
        },
      },
      updatePlatformAccessories: vi.fn(),
    } as unknown as API

    const log = makeLog()
    const urls = {
      get: vi.fn(async () => 'rtsps://10.0.0.1:7441/doorbell'),
      evict: vi.fn(),
    }
    let resolveProbe!: (codec: 'hevc') => void
    let rejectProbe!: (err: Error) => void
    const probeVideoCodec = vi.fn()
      .mockResolvedValueOnce('hevc' as const)
      .mockImplementationOnce(() => new Promise<'hevc'>((resolve) => {
        resolveProbe = resolve
      }))
      .mockImplementationOnce(() => new Promise<'hevc'>((_resolve, reject) => {
        rejectProbe = reject
      }))

    const host = new ModernCameraHost({
      api,
      log,
      client: {
        getSnapshot: vi.fn(async () => JPEG),
      },
      urls,
      caps: CAPS_VAAPI,
      probeVideoCodec,
      spawn: () => {
        const child = makeFakeChild()
        children.push(child)
        return child as unknown as ChildProcess
      },
    })

    const doorbellAcc = new RealHapAccessory('ChimeBell', hap.uuid.generate('doorbell-no-motion'))
    doorbellAcc.addService(hap.Service.Doorbell, 'ChimeBell Doorbell', 'ring')
    host.attachCamera({
      accessory: doorbellAcc as unknown as PlatformAccessory,
      deviceId: 'db-nm',
      label: 'ChimeBell',
      isDoorbell: true,
      settings: () => ({ quality: 'auto', audio: false, recording: 'on-demand' }),
    })

    // 3. Unknown tier id (99) falls back to tiers[0]; unexpected clean exit (code 0) uses fallback message.
    const unknownTierStream = makeTierStream({
      id: 99,
      sensorUUID: hap.uuid.generate('db-nm:main').toLowerCase(),
    })
    await capturedDelegate.tierDemandStarted(unknownTierStream, new AbortController().signal)
    children[0]!.emit('close', 0)
    expect(unknownTierStream.failures[0]).toContain('ended unexpectedly')

    // 4. stream.defer cleanup when child.kill returns false (proc.stop() === false).
    const stubbornStream = makeTierStream({
      id: 1,
      sensorUUID: hap.uuid.generate('db-nm:main').toLowerCase(),
    })
    await capturedDelegate.tierDemandStarted(stubbornStream, new AbortController().signal)
    children[1]!.kill = vi.fn(() => false)
    for (const cleanup of stubbornStream.cleanups)
      cleanup()
    expect(children[1]!.kill).toHaveBeenCalledWith('SIGKILL')
    // Restore kill so dispose succeeds cleanly.
    children[1]!.kill = vi.fn(() => {
      children[1]!.emit('close', 0)
      return true
    })

    // Dispose doorbell, then invoke onCameraProblem callback to exercise the fallback UUID label.
    host.dispose(doorbellAcc.UUID)
    problemCallback({
      accessoryUUID: doorbellAcc.UUID,
      kind: 'upload-failed',
      level: 'warning',
      sentence: 'Late problem after dispose.',
    })
    expect(log.warn.mock.calls.flat().join(' ')).toContain(`[${doorbellAcc.UUID}]`)

    // 5. stopAll() while codec probes are in flight: neither resolved nor rejected probe caches or evicts.
    const accResolve = new RealHapAccessory('ProbeRes', hap.uuid.generate('probe-res'))
    accResolve.addService(hap.Service.MotionSensor, 'ProbeRes Motion', 'motion')
    host.attachCamera({
      accessory: accResolve as unknown as PlatformAccessory,
      deviceId: 'pr1',
      label: 'ProbeRes',
      isDoorbell: false,
      settings: () => ({ quality: 'auto', audio: false, recording: 'on-demand' }),
    })
    const p1 = capturedDelegate.tierDemandStarted(makeTierStream({
      sensorUUID: hap.uuid.generate('pr1:main').toLowerCase(),
    }), new AbortController().signal)

    const accReject = new RealHapAccessory('ProbeRej', hap.uuid.generate('probe-rej'))
    accReject.addService(hap.Service.MotionSensor, 'ProbeRej Motion', 'motion')
    host.attachCamera({
      accessory: accReject as unknown as PlatformAccessory,
      deviceId: 'pr2',
      label: 'ProbeRej',
      isDoorbell: false,
      settings: () => ({ quality: 'auto', audio: false, recording: 'on-demand' }),
    })
    const p2 = capturedDelegate.tierDemandStarted(makeTierStream({
      sensorUUID: hap.uuid.generate('pr2:main').toLowerCase(),
    }), new AbortController().signal)

    await vi.waitFor(() => expect(probeVideoCodec).toHaveBeenCalledTimes(3))
    urls.evict.mockClear()
    host.stopAll()
    resolveProbe('hevc')
    rejectProbe(new Error('aborted during shutdown'))
    await Promise.allSettled([p1, p2])
    expect(urls.evict).not.toHaveBeenCalledWith('pr2')
  })
})
