import type { CameraCapabilitiesOptions, TierStream } from '@homebridge/hap-nodejs'
import type { ProtectPluginConfig } from '../src/config.js'
import type { FfmpegCapabilities, SpawnFn } from '../src/protect/ffmpeg.js'
import type { ConsoleTrust } from '../src/protect/trust.js'
import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ModernCameraHost } from '../src/accessories/modern-camera.js'
import { safeText, sanitizingLog, UniFiProtectPlatform, watchConfigFile } from '../src/platform.js'
import { fingerprintOf } from '../src/protect/cert.js'
import { ProtectAuthError, ProtectUnavailableError } from '../src/protect/errors.js'
import { StreamUrls } from '../src/protect/stream.js'
import { C, emitFakeCameraProblem, FakeAccessory, fakeCameraProblemListenerCount, FakeDoorbellController, hap, resetFakeCameraProblems, S } from './fake-hap.js'
import { makeSelfSigned } from './support/tls.js'

const log = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  success: vi.fn(),
}

/** The five real cameras captured off the live console. */
const cameras = JSON.parse(readFileSync('test/fixtures/cameras.json', 'utf8')) as Record<string, unknown>[]
function camera(name: string) {
  return cameras.find(c => c.name === name)!
}
const lights = JSON.parse(readFileSync('test/fixtures/lights.json', 'utf8')) as Record<string, unknown>[]
const chimes = JSON.parse(readFileSync('test/fixtures/chimes.json', 'utf8')) as Record<string, unknown>[]

function frames(file: string): unknown[] {
  return (JSON.parse(readFileSync(`test/fixtures/events/${file}.json`, 'utf8')) as { payload: unknown }[]).map(f => f.payload)
}

function deviceUpdates(file: string): { type: string, item: Record<string, unknown> }[] {
  return JSON.parse(readFileSync(`test/fixtures/events/${file}.json`, 'utf8'))
}

class FakePlatformAccessory extends FakeAccessory {
  context: Record<string, unknown> = {}
  constructor(public displayName: string, public UUID: string) {
    super()
  }
}

function makeApi(overrides: Record<string, unknown> = {}) {
  const api = new EventEmitter() as never as Record<string, unknown> & EventEmitter
  Object.assign(api, {
    hap: {
      ...hap,
      uuid: {
        generate: (s: string) => `uuid-${s}`,
      },
    },
    platformAccessory: FakePlatformAccessory,
    registerPlatformAccessories: vi.fn(),
    unregisterPlatformAccessories: vi.fn(),
    updatePlatformAccessories: vi.fn(),
    publishExternalAccessories: vi.fn(),
    isHapEnabled: () => true,
    isHapExternalsOnly: () => false,
    ...overrides,
  })
  return api
}

const validConfig = {
  platform: 'UniFiProtect',
  name: 'UniFi Protect',
  host: '10.0.0.1',
  apiKey: 'k',
}

function makeClient(devices: unknown[]) {
  const of = (modelKey: string) => devices.filter(d => (d as { modelKey?: string })?.modelKey === modelKey)
  return {
    getMetaInfo: vi.fn(async () => ({ applicationVersion: '7.2.105' })),
    getCameras: vi.fn(async () => of('camera')),
    getLights: vi.fn(async () => of('light')),
    getSensors: vi.fn(async () => of('sensor')),
    getChimes: vi.fn(async () => of('chime')),
    getViewers: vi.fn(async () => of('viewer')),
    patchCamera: vi.fn(async (_id: string, _patch: Record<string, unknown>) => ({})),
    patchLight: vi.fn(async (_id: string, _patch: Record<string, unknown>) => ({})),
    patchChime: vi.fn(async (_id: string, _patch: Record<string, unknown>) => ({})),
    createRtspsStream: vi.fn(async (id: string, qualities: string[]) =>
      Object.fromEntries(qualities.map(q => [q, `rtsps://10.0.0.1:7441/${id}-${q}?token=SECRET`]))),
    getRtspsStream: vi.fn(async (_id: string) => ({})),
    createTalkbackSession: vi.fn(async (_id: string) => ({
      url: 'rtp://10.0.0.1:7004',
      codec: 'opus',
      samplingRate: 24000,
      bitsPerSample: 16,
    })),
    getSnapshot: vi.fn(async (_id: string, _opts?: unknown) => Buffer.from([0xFF, 0xD8, 0xFF, 0xE0])),
  }
}

type FakeClient = ReturnType<typeof makeClient>

function makeBus() {
  return Object.assign(new EventEmitter(), {
    start: vi.fn(),
    stop: vi.fn(),
  })
}

const CERT_A = makeSelfSigned('console-a').cert
const CERT_B = makeSelfSigned('console-b').cert
const FP_A = fingerprintOf(CERT_A)
const FP_B = fingerprintOf(CERT_B)

const FFMPEG_CAPS: FfmpegCapabilities = {
  path: '/usr/bin/ffmpeg',
  hevcEncoder: 'hevc_vaapi',
  hevcHwaccel: 'vaapi',
  hasOpus: true,
}

const FFMPEG_CAPS_VIDEO_ONLY: FfmpegCapabilities = {
  ...FFMPEG_CAPS,
  hasOpus: false,
}

interface MakePlatformOptions {
  config?: unknown
  devices?: unknown[]
  presented?: string
  readConsoleCert?: (host: string) => Promise<{ pem: string, fingerprint: string }>
  probeFfmpeg?: () => Promise<FfmpegCapabilities>
  caps?: FfmpegCapabilities
  probeVideoCodec?: () => Promise<'hevc' | 'h264' | 'other'>
  spawnFfmpeg?: SpawnFn
  confirmRemovalAfterMs?: number
  now?: () => number
  watchConfig?: (configPath: string, onChange: () => void) => { close: () => void } | undefined
  configReloadDebounceMs?: number
  apiOverrides?: Record<string, unknown>
}

function makePlatform(options: MakePlatformOptions = {}) {
  const api = makeApi(options.apiOverrides)
  const bus = makeBus()
  let activeClient = makeClient(options.devices ?? [])
  const clientProxy: FakeClient = {
    getMetaInfo: vi.fn(() => activeClient.getMetaInfo()),
    getCameras: vi.fn(() => activeClient.getCameras()),
    getLights: vi.fn(() => activeClient.getLights()),
    getSensors: vi.fn(() => activeClient.getSensors()),
    getChimes: vi.fn(() => activeClient.getChimes()),
    getViewers: vi.fn(() => activeClient.getViewers()),
    patchCamera: vi.fn((id: string, patch: Record<string, unknown>) => activeClient.patchCamera(id, patch)),
    patchLight: vi.fn((id: string, patch: Record<string, unknown>) => activeClient.patchLight(id, patch)),
    patchChime: vi.fn((id: string, patch: Record<string, unknown>) => activeClient.patchChime(id, patch)),
    createRtspsStream: vi.fn((id: string, qualities: string[]) => activeClient.createRtspsStream(id, qualities)),
    getRtspsStream: vi.fn((id: string) => activeClient.getRtspsStream(id)),
    createTalkbackSession: vi.fn((id: string) => activeClient.createTalkbackSession(id)),
    getSnapshot: vi.fn((id: string, opts?: unknown) => activeClient.getSnapshot(id, opts)),
  }
  const probe = vi.fn(options.probeFfmpeg ?? (async () => options.caps ?? FFMPEG_CAPS))
  const presented = options.presented ?? CERT_A
  const readConsoleCert = vi.fn(options.readConsoleCert ?? (async () => ({
    pem: presented,
    fingerprint: fingerprintOf(presented),
  })))

  let liveConfig: ProtectPluginConfig | undefined
  let clientTrust: ConsoleTrust | undefined
  let eventsTrust: ConsoleTrust | undefined
  let streamUrls: StreamUrls | undefined

  const platform = new UniFiProtectPlatform(
    log as never,
    (options.config ?? validConfig) as never,
    api as never,
    {
      readConsoleCert,
      probeFfmpeg: probe as never,
      probeVideoCodec: options.probeVideoCodec,
      spawnFfmpeg: options.spawnFfmpeg,
      confirmRemovalAfterMs: options.confirmRemovalAfterMs,
      now: options.now,
      watchConfig: options.watchConfig,
      configReloadDebounceMs: options.configReloadDebounceMs,
      createClient: ({ config, trust }) => {
        liveConfig = config
        clientTrust = trust
        return clientProxy as never
      },
      createEvents: ({ trust }) => {
        eventsTrust = trust
        return bus as never
      },
      createStreamUrls: (client) => {
        streamUrls = new StreamUrls(client)
        return streamUrls
      },
    },
  )

  return {
    api,
    platform,
    bus,
    probe,
    readConsoleCert,
    client: clientProxy,
    get liveConfig() {
      return liveConfig!
    },
    get clientTrust() {
      return clientTrust
    },
    get eventsTrust() {
      return eventsTrust
    },
    get streamUrls() {
      return streamUrls!
    },
    setClient(next: FakeClient) {
      activeClient = next
    },
    setDevices(next: unknown[]) {
      activeClient = makeClient(next)
    },
  }
}

describe('uniFiProtectPlatform', () => {
  beforeEach(() => vi.clearAllMocks())

  it('refuses to start on an invalid config', async () => {
    const { api, platform } = makePlatform({
      config: { platform: 'UniFiProtect' },
    })
    await platform.discover()

    expect(log.error).toHaveBeenCalled()
    expect(JSON.stringify(log.error.mock.calls)).toContain('host')
    expect(api.registerPlatformAccessories).not.toHaveBeenCalled()
  })

  it('skips startup when HAP is disabled on the bridge', async () => {
    const { api, platform, bus, probe } = makePlatform({
      devices: [
        { id: 'cam1', name: 'Doorbell', modelKey: 'camera' },
      ],
      apiOverrides: {
        isHapEnabled: () => false,
      },
    })

    api.emit('didFinishLaunching')
    await platform.discover()

    expect(log.warn).toHaveBeenCalled()
    expect(JSON.stringify(log.warn.mock.calls)).toContain('HAP')
    expect(probe).not.toHaveBeenCalled()
    expect(api.registerPlatformAccessories).not.toHaveBeenCalled()
    expect(bus.start).not.toHaveBeenCalled()
  })

  it('skips startup when HAP is configured as externalsOnly on the bridge', async () => {
    const { api, platform, bus, probe } = makePlatform({
      devices: [
        { id: 'cam1', name: 'Doorbell', modelKey: 'camera' },
      ],
      apiOverrides: {
        isHapEnabled: () => true,
        isHapExternalsOnly: () => true,
      },
    })

    api.emit('didFinishLaunching')
    await platform.discover()

    expect(log.warn).toHaveBeenCalled()
    expect(JSON.stringify(log.warn.mock.calls)).toContain('HAP')
    expect(probe).not.toHaveBeenCalled()
    expect(api.registerPlatformAccessories).not.toHaveBeenCalled()
    expect(bus.start).not.toHaveBeenCalled()
  })

  it('starts normally when the API omits isHapEnabled and isHapExternalsOnly', async () => {
    const { platform } = makePlatform({
      devices: [
        { id: 'cam1', name: 'Doorbell', modelKey: 'camera' },
      ],
      apiOverrides: { isHapEnabled: undefined, isHapExternalsOnly: undefined },
    })

    await platform.discover()

    expect(platform.accessories.has('uuid-cam1')).toBe(true)
  })

  it('discovers when Homebridge emits didFinishLaunching', async () => {
    const { api, platform } = makePlatform({
      devices: [
        { id: 'cam1', name: 'Doorbell', modelKey: 'camera' },
      ],
    })

    api.emit('didFinishLaunching')

    await vi.waitFor(() => expect(platform.accessories.has('uuid-cam1')).toBe(true))
  })

  it('swallows a rejecting discovery and schedules a retry instead of dying', async () => {
    const { api, platform } = makePlatform({
      devices: [
        { id: 'cam1', name: 'Doorbell', modelKey: 'camera' },
      ],
      apiOverrides: {
        registerPlatformAccessories: vi.fn(() => {
          throw new Error('hap exploded')
        }),
      },
    })
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)

    try {
      api.emit('didFinishLaunching')
      await vi.waitFor(() => expect(log.error).toHaveBeenCalled())
      await new Promise(resolve => setImmediate(resolve))

      expect(unhandled).not.toHaveBeenCalled()
      expect(JSON.stringify(log.error.mock.calls)).toContain('hap exploded')
      expect(JSON.stringify(log.info.mock.calls)).toContain('Retrying discovery')
    }
    finally {
      process.off('unhandledRejection', unhandled)
      platform.accessories.clear()
      api.emit('shutdown')
    }
  })

  it('registers one bridged accessory per exposed device and skips excluded ones', async () => {
    const { api, platform } = makePlatform({
      config: {
        ...validConfig,
        devices: {
          cam2: { expose: false },
        },
      },
      devices: [
        { id: 'cam1', name: 'Doorbell', modelKey: 'camera' },
        { id: 'cam2', name: 'Hidden', modelKey: 'camera' },
      ],
    })

    await platform.discover()

    expect(api.registerPlatformAccessories).toHaveBeenCalledTimes(1)
    expect(api.publishExternalAccessories).not.toHaveBeenCalled()
    expect(platform.accessories.has('uuid-cam1')).toBe(true)
    expect(platform.accessories.has('uuid-cam2')).toBe(false)
  })

  it('strips control characters out of every console-supplied field that reaches a log line', async () => {
    const forged = {
      id: 'cam1\u2028\u001B[2Jid',
      name: 'Cam\nera\u001B]0;pwned\u0007',
      modelKey: 'camera',
    }
    const { platform } = makePlatform({
      devices: [forged],
    })

    await platform.discover()

    const label = 'Cam era ]0;pwned'
    expect(platform.accessories.get(`uuid-${forged.id}`)!.displayName).toBe(label)
    const added = log.info.mock.calls.flat().filter(line => typeof line === 'string' && line.startsWith('Added'))
    expect(added).toEqual([`Added camera "${label}".`])
    const services = log.debug.mock.calls.flat().filter(line => typeof line === 'string' && line.includes('service to'))
    expect(services).toEqual([`Added motion service to "${label}".`])
    const everything = [
      ...log.info.mock.calls,
      ...log.debug.mock.calls,
      ...log.warn.mock.calls,
    ].flat()
    for (const line of everything.filter(v => typeof v === 'string'))
      // eslint-disable-next-line no-control-regex -- control characters are the point.
      expect(line).not.toMatch(/[\u0000-\u001F\u007F-\u009F\u2028\u2029\u202A-\u202E\u2066-\u2069]/)
  })

  it('keeps ordinary names untouched and sanitises generated fallback names', async () => {
    expect(safeText('Front Door 2')).toBe('Front Door 2')
    expect(safeText('Gate\u202Ereverse\u2066d\u2069\u2028name next')).toBe('Gate reverse d name next')
    const forged = { id: 'cam1\u001B]0;x', name: '\u001B\u001B', modelKey: 'camera\nreboot' }
    const ctx = makePlatform()
    const client = makeClient([])
    client.getCameras = vi.fn(async () => [forged])
    ctx.setClient(client)

    await ctx.platform.discover()

    expect(ctx.platform.accessories.get(`uuid-${forged.id}`)!.displayName).toBe('Protect camera reboot cam1 ]0;x')
    const added = log.info.mock.calls.flat().filter(line => typeof line === 'string' && line.startsWith('Added'))
    expect(added).toEqual(['Added camera reboot "Protect camera reboot cam1 ]0;x".'])
  })

  it('forgets a removed camera cached stream urls after confirmation', async () => {
    const survivor = { id: 'cam2', name: 'Garage', modelKey: 'camera' }
    const ctx = makePlatform({
      devices: [
        { id: 'cam1', name: 'Doorbell', modelKey: 'camera' },
        survivor,
      ],
      confirmRemovalAfterMs: 0,
    })

    await ctx.platform.discover()
    const evict = vi.spyOn(ctx.streamUrls, 'evict')

    ctx.setDevices([survivor])
    await ctx.platform.discover()
    expect(ctx.api.unregisterPlatformAccessories).not.toHaveBeenCalled()
    expect(ctx.platform.accessories.has('uuid-cam1')).toBe(true)

    await ctx.platform.discover()
    expect(ctx.api.unregisterPlatformAccessories).toHaveBeenCalledTimes(1)
    expect(ctx.platform.accessories.has('uuid-cam1')).toBe(false)
    expect(evict).toHaveBeenCalledWith('cam1')
    expect(evict).not.toHaveBeenCalledWith('cam2')
  })

  it('wires InventoryReconciler monotonic confirmation window with injectable clock', async () => {
    let nowMs = 1_000
    const survivor = { id: 'cam2', name: 'Garage', modelKey: 'camera' }
    const ctx = makePlatform({
      devices: [
        { id: 'cam1', name: 'Doorbell', modelKey: 'camera' },
        survivor,
      ],
      now: () => nowMs,
    })
    await ctx.platform.discover()

    ctx.setDevices([survivor])
    await ctx.platform.discover()
    expect(ctx.api.unregisterPlatformAccessories).not.toHaveBeenCalled()

    nowMs += 30_000
    await ctx.platform.discover()
    expect(ctx.api.unregisterPlatformAccessories).not.toHaveBeenCalled()

    nowMs += 31_000
    await ctx.platform.discover()
    expect(ctx.api.unregisterPlatformAccessories).toHaveBeenCalledTimes(1)
    expect(ctx.platform.accessories.has('uuid-cam1')).toBe(false)
  })

  it('reconciles lights, sensors, chimes and viewers, not only cameras', async () => {
    const { platform } = makePlatform({
      devices: [
        { id: 'cam1', name: 'Doorbell', modelKey: 'camera' },
        { id: 'light1', name: 'Floodlight', modelKey: 'light' },
        { id: 'sensor1', name: 'Door', modelKey: 'sensor' },
        { id: 'chime1', name: 'Hallway', modelKey: 'chime' },
        { id: 'viewer1', name: 'Wall', modelKey: 'viewer' },
      ],
    })

    await platform.discover()

    expect([
      ...platform.accessories.keys(),
    ].sort()).toEqual([
      'uuid-cam1',
      'uuid-chime1',
      'uuid-light1',
      'uuid-sensor1',
      'uuid-viewer1',
    ])
  })

  it('unregisters a device immediately when excluded by config', async () => {
    const device = { id: 'cam1', name: 'Doorbell', modelKey: 'camera' }
    const excluded = makePlatform({
      config: {
        ...validConfig,
        devices: {
          cam1: { expose: false },
        },
      },
      devices: [device],
    })
    excluded.platform.configureAccessory(new FakePlatformAccessory('Doorbell', 'uuid-cam1') as never)

    await excluded.platform.discover()

    expect(excluded.api.unregisterPlatformAccessories).toHaveBeenCalledTimes(1)
    expect(excluded.platform.accessories.size).toBe(0)
  })

  it('clears tracker-owned sensors on cached camera accessories at startup', () => {
    const { platform } = makePlatform()
    const cam = new FakePlatformAccessory('Driveway', 'uuid-cam1')
    cam.context.device = { id: 'cam1', modelKey: 'camera' }
    const motion = cam.addService(S.MotionSensor, 'Motion', 'motion').setCharacteristic(C.MotionDetected, true)
    const person = cam.addService(S.MotionSensor, 'Person', 'detect-person').setCharacteristic(C.MotionDetected, true)
    const smoke = cam.addService(S.SmokeSensor, 'Smoke', 'audio-alrmSmoke').setCharacteristic(C.SmokeDetected, C.SmokeDetected.SMOKE_DETECTED)
    const light = new FakePlatformAccessory('Porch', 'uuid-light1')
    light.context.device = { id: 'light1', modelKey: 'light' }
    const pir = light.addService(S.MotionSensor, 'Motion', 'light-motion').setCharacteristic(C.MotionDetected, true)

    platform.configureAccessory(cam as never)
    platform.configureAccessory(light as never)

    expect(motion.valueOf_(C.MotionDetected)).toBe(false)
    expect(person.valueOf_(C.MotionDetected)).toBe(false)
    expect(smoke.valueOf_(C.SmokeDetected)).toBe(C.SmokeDetected.SMOKE_NOT_DETECTED)
    expect(pir.valueOf_(C.MotionDetected)).toBe(true)
    expect(platform.accessories.size).toBe(2)
  })

  it('keeps a cached camera whose sensors cannot be cleared, with a warning', () => {
    const { platform } = makePlatform()
    const damaged = {
      UUID: 'uuid-damaged',
      displayName: 'Damaged',
      context: {
        device: { id: 'cam9', modelKey: 'camera' },
      },
      get services(): never {
        throw new Error('corrupt cache entry')
      },
    }
    log.warn.mockClear()

    expect(() => platform.configureAccessory(damaged as never)).not.toThrow()

    expect(platform.accessories.get('uuid-damaged')).toBe(damaged)
    expect(JSON.stringify(log.warn.mock.calls)).toContain('Damaged')
    expect(JSON.stringify(log.warn.mock.calls)).toContain('corrupt cache entry')
  })

  it('keeps accessories when discovery returns empty or id-less inventory or when console is unreachable', async () => {
    const ctx = makePlatform({
      devices: [
        { id: 'cam1', name: 'Doorbell', modelKey: 'camera' },
      ],
    })
    await ctx.platform.discover()
    expect(ctx.platform.accessories.size).toBe(1)

    ctx.setDevices([])
    await ctx.platform.discover()
    expect(ctx.api.unregisterPlatformAccessories).not.toHaveBeenCalled()
    expect(ctx.platform.accessories.size).toBe(1)

    ctx.setDevices([
      { name: 'Nameless', modelKey: 'camera' },
    ])
    await ctx.platform.discover()
    expect(ctx.api.unregisterPlatformAccessories).not.toHaveBeenCalled()
    expect(ctx.platform.accessories.size).toBe(1)

    const failing = makeClient([])
    failing.getCameras = vi.fn(async () => {
      throw new ProtectUnavailableError('down')
    })
    ctx.setClient(failing)
    await ctx.platform.discover()
    expect(ctx.api.unregisterPlatformAccessories).not.toHaveBeenCalled()
  })

  it('follows renames across discovery and deviceUpdate without re-registering', async () => {
    const ctx = makePlatform({
      devices: [
        { name: 'Nameless', modelKey: 'camera' },
        { id: 'cam1', name: 'Original', modelKey: 'camera' },
      ],
    })
    await ctx.platform.discover()
    expect(ctx.api.registerPlatformAccessories).toHaveBeenCalledTimes(1)
    const original = ctx.platform.accessories.get('uuid-cam1')!

    ctx.setDevices([
      {
        id: 'cam1',
        name: 'D'.repeat(80),
        modelKey: 'camera',
      },
    ])
    await ctx.platform.discover()
    expect(ctx.api.registerPlatformAccessories).toHaveBeenCalledTimes(1)
    expect(ctx.api.updatePlatformAccessories).toHaveBeenCalled()
    expect(original.displayName).toBe('D'.repeat(64))

    ctx.bus.emit('deviceUpdate', {
      type: 'update',
      item: {
        id: 'cam1',
        name: 'E'.repeat(80),
        modelKey: 'camera',
      },
    })
    expect(original.displayName).toBe('E'.repeat(64))
    expect(ctx.platform.accessories.get('uuid-cam1')).toBe(original)
  })

  it('does not start the event bus when the api key is rejected', async () => {
    const ctx = makePlatform()
    const rejecting = makeClient([])
    rejecting.getMetaInfo = vi.fn(async () => {
      throw new ProtectAuthError('bad key')
    })
    ctx.setClient(rejecting)

    await ctx.platform.discover()

    expect(ctx.bus.start).not.toHaveBeenCalled()
    expect(JSON.stringify(log.error.mock.calls)).toContain('Site Manager')
  })

  it('starts the event bus once, handles resyncs, coalesces concurrent runs, and retries with backoff', async () => {
    const ctx = makePlatform({
      devices: [
        { id: 'cam1', name: 'Doorbell', modelKey: 'camera' },
      ],
    })
    await ctx.platform.discover()
    await ctx.platform.discover()
    expect(ctx.bus.start).toHaveBeenCalledTimes(1)

    const second = makeClient([
      { id: 'cam1', name: 'Doorbell', modelKey: 'camera' },
    ])
    ctx.setClient(second)
    ctx.bus.emit('resyncRequired', 'devices')
    await vi.waitFor(() => expect(second.getCameras).toHaveBeenCalled())

    const third = makeClient([])
    ctx.setClient(third)
    await Promise.all([
      ctx.platform.discover(),
      ctx.platform.discover(),
      ctx.platform.discover(),
    ])
    expect(third.getMetaInfo).toHaveBeenCalledTimes(2)
  })

  it('retries discovery after the console was unreachable', async () => {
    vi.useFakeTimers()
    try {
      const ctx = makePlatform()
      const down = makeClient([])
      down.getMetaInfo = vi.fn(async () => {
        throw new ProtectUnavailableError('down')
      })
      ctx.setClient(down)
      await ctx.platform.discover()

      const up = makeClient([])
      ctx.setClient(up)
      await vi.advanceTimersByTimeAsync(20_000)

      expect(up.getMetaInfo).toHaveBeenCalled()
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('restarts a latched bus on later discovery and backs off between websocket auth failures', async () => {
    vi.useFakeTimers()
    try {
      const ctx = makePlatform()
      await ctx.platform.discover()
      expect(ctx.bus.start).toHaveBeenCalledTimes(1)

      ctx.bus.emit('authFailed', new ProtectAuthError('ws 401'))
      await vi.advanceTimersByTimeAsync(15_000)
      expect(ctx.bus.start).toHaveBeenCalledTimes(2)
      expect(ctx.bus.listenerCount('deviceUpdate')).toBe(1)

      ctx.bus.emit('authFailed', new ProtectAuthError('ws 401'))
      await vi.advanceTimersByTimeAsync(20_000)
      expect(ctx.bus.start).toHaveBeenCalledTimes(2)

      await vi.advanceTimersByTimeAsync(15_000)
      expect(ctx.bus.start).toHaveBeenCalledTimes(3)
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('does not register or restart the bus when a discovery settles after shutdown', async () => {
    vi.useFakeTimers()
    try {
      const ctx = makePlatform()
      let resolveMeta!: (v: { applicationVersion: string }) => void
      const slow = makeClient([
        { id: 'cam1', name: 'Doorbell', modelKey: 'camera' },
      ])
      slow.getMetaInfo = vi.fn(() => new Promise<{ applicationVersion: string }>((resolve) => {
        resolveMeta = resolve
      }))
      ctx.setClient(slow)

      const inFlight = ctx.platform.discover()
      await vi.waitFor(() => expect(slow.getMetaInfo).toHaveBeenCalled())
      ctx.api.emit('shutdown')
      resolveMeta({ applicationVersion: '7.2.105' })
      await inFlight

      expect(ctx.bus.stop).toHaveBeenCalled()
      expect(ctx.bus.start).not.toHaveBeenCalled()
      expect(ctx.api.registerPlatformAccessories).not.toHaveBeenCalled()
      expect(ctx.platform.accessories.size).toBe(0)

      // Also verify a rejecting in-flight discovery after shutdown schedules no retry.
      const ctx2 = makePlatform()
      let fail!: (err: unknown) => void
      const hanging = makeClient([])
      hanging.getMetaInfo = vi.fn(() => new Promise<never>((_, reject) => {
        fail = reject
      }))
      ctx2.setClient(hanging)

      const inFlight2 = ctx2.platform.discover()
      await vi.waitFor(() => expect(hanging.getMetaInfo).toHaveBeenCalled())
      ctx2.api.emit('shutdown')
      fail(new ProtectUnavailableError('down'))
      await inFlight2

      const after = makeClient([])
      ctx2.setClient(after)
      await vi.advanceTimersByTimeAsync(600_000)
      expect(after.getMetaInfo).not.toHaveBeenCalled()
      expect(ctx2.bus.start).not.toHaveBeenCalled()
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('survives malformed device update frames and drops unknown operations', async () => {
    const ctx = makePlatform({
      devices: [
        { id: 'cam1', name: 'Doorbell', modelKey: 'camera' },
      ],
    })
    await ctx.platform.discover()

    for (const frame of [
      {
        type: 'update',
        item: { id: 'cam1', modelKey: 'camera' },
      },
      {
        type: 'update',
        item: { id: 'cam1' },
      },
      {
        type: 'update',
        item: { id: 42, modelKey: 'camera' },
      },
      null,
      {
        type: 'update',
        item: { modelKey: 'unicorn' },
      },
      ...[
        'constructor',
        'toString',
        'valueOf',
        'hasOwnProperty',
        '__proto__',
      ].map(modelKey => ({
        type: 'update',
        item: { id: 'cam1', modelKey },
      })),
    ])
      expect(() => ctx.bus.emit('deviceUpdate', frame)).not.toThrow()

    const refresh = vi.spyOn(ctx.platform, 'discover')
    for (const type of [undefined, 'unknown']) {
      ctx.bus.emit('deviceUpdate', {
        type,
        item: { id: 'cam1', modelKey: 'camera', name: 'Wrong' },
      })
    }
    expect(refresh).not.toHaveBeenCalled()
    expect(ctx.platform.accessories.get('uuid-cam1')?.displayName).toBe('Doorbell')
    expect(log.debug).toHaveBeenCalledWith('Ignoring a device frame with a missing or unknown operation.')
  })

  // -------------------------------------------------------------------------
  // Event pipeline, BridgedAccessory, and ModernCameraHost integration
  // -------------------------------------------------------------------------

  const DOORBELL = camera('Doorbell').id as string
  const DRIVEWAY = camera('Driveway').id as string
  const GARAGE = camera('Garage').id as string

  async function withCameras(
    devices: unknown[] = cameras,
    options: Omit<MakePlatformOptions, 'devices'> = {},
  ) {
    const ctx = makePlatform({ ...options, devices })
    await ctx.platform.discover()
    const sensor = (id: string, subtype: string) =>
      (ctx.platform.accessories.get(`uuid-${id}`) as unknown as FakeAccessory).getServiceById(S.MotionSensor, subtype)
    const detected = (id: string, subtype: string) => sensor(id, subtype)?.valueOf_(C.MotionDetected)
    const accessories = [
      ...ctx.platform.accessories.values(),
    ] as unknown as FakePlatformAccessory[]
    return {
      ...ctx,
      sensor,
      detected,
      accessories,
      log,
    }
  }

  const doorbellOf = (accessories: FakePlatformAccessory[]) => accessories.find(a => a.UUID === `uuid-${DOORBELL}`)!
  const sensorSubtypes = (accessory: FakeAccessory) =>
    accessory.services
      .filter(s => s.type !== S.CameraMultiTierRTPStreamManagement && s.type !== S.CameraWebRTCStreamManagement && s.type !== S.CameraRTPStreamManagement)
      .map(s => s.subtype)
      .filter(Boolean)
      .sort()

  it('builds and rebuilds camera sensor services and floors removals on degraded discovery', async () => {
    const ctx = await withCameras()
    const doorbell = ctx.platform.accessories.get(`uuid-${DOORBELL}`) as unknown as FakeAccessory
    expect(sensorSubtypes(doorbell)).toEqual([
      'detect-animal',
      'detect-package',
      'detect-person',
      'detect-vehicle',
      'led',
      'motion',
      'ring',
    ])
    const sidegate = ctx.platform.accessories.get(`uuid-${camera('Sidegate').id}`) as unknown as FakeAccessory
    expect(sensorSubtypes(sidegate)).toEqual(['detect-person', 'motion'])

    const driveway = ctx.platform.accessories.get(`uuid-${DRIVEWAY}`) as unknown as FakeAccessory
    ctx.setDevices(cameras.map(c =>
      c.id === DRIVEWAY
        ? {
            ...c,
            smartDetectSettings: {
              objectTypes: ['person'],
              audioTypes: [],
            },
          }
        : c,
    ))
    await ctx.platform.discover()
    expect(driveway.getServiceById(S.MotionSensor, 'detect-vehicle')).toBeUndefined()
    expect(driveway.getServiceById(S.MotionSensor, 'detect-person')).toBeDefined()

    const before = [...doorbell.services]
    ctx.setDevices(cameras.map(c => ({ id: c.id, name: c.name, modelKey: 'camera' })))
    await ctx.platform.discover()
    expect(doorbell.services).toEqual(before)
  })

  it('drives motion via CameraController.updateMotionDetected, falls back without ffmpeg, and logs motion start at info', async () => {
    const { bus, detected, accessories } = await withCameras()
    const [start, end] = frames('motion')
    const controller = doorbellOf(accessories).controllers[0]!
    log.info.mockClear()
    log.debug.mockClear()

    bus.emit('protectEvent', start)
    expect(detected(DOORBELL, 'motion')).toBe(true)
    expect(controller.motionUpdates).toEqual([
      { detected: true, sensorUUIDs: undefined },
    ])
    expect(log.info.mock.calls.flat().join(' ')).toContain('Motion detected')
    expect(log.info.mock.calls.flat().join(' ')).toContain(camera('Doorbell').name as string)

    log.info.mockClear()
    bus.emit('protectEvent', end)
    expect(detected(DOORBELL, 'motion')).toBe(false)
    expect(log.info).not.toHaveBeenCalled()
    expect(log.debug.mock.calls.flat().join(' ')).toContain('is now clear')

    const noFfmpeg = await withCameras(cameras, {
      probeFfmpeg: async () => {
        throw new Error('no ffmpeg')
      },
    })
    noFfmpeg.bus.emit('protectEvent', start)
    expect(noFfmpeg.detected(DOORBELL, 'motion')).toBe(true)
    noFfmpeg.bus.emit('protectEvent', end)
    expect(noFfmpeg.detected(DOORBELL, 'motion')).toBe(false)
  })

  it('routes smart-detect, ring, unknown devices, malformed frames, resync, failsafe, and shutdown through EventPipeline', async () => {
    vi.useFakeTimers()
    try {
      const ctx = await withCameras()
      const smart = frames('smart-detect')

      ctx.bus.emit('protectEvent', smart[0])
      expect(ctx.detected(DRIVEWAY, 'detect-person')).toBe(true)
      expect(ctx.detected(DOORBELL, 'detect-person')).toBeFalsy()

      ctx.bus.emit('protectEvent', smart[2])
      expect(ctx.detected(DOORBELL, 'detect-person')).toBe(true)
      for (const frame of smart.slice(4, 7))
        ctx.bus.emit('protectEvent', frame)
      expect(ctx.detected(DOORBELL, 'detect-person')).toBe(false)

      // Doorbell ring press and late end.
      const ring = doorbellOf(ctx.accessories).getServiceById(S.Doorbell, 'ring')!
      const [press, lateEnd] = frames('ring')
      ctx.bus.emit('protectEvent', press)
      expect(ring.valueOf_(C.ProgrammableSwitchEvent)).toBe(C.ProgrammableSwitchEvent.SINGLE_PRESS)
      ring.updateCharacteristic(C.ProgrammableSwitchEvent, null)
      ctx.bus.emit('protectEvent', lateEnd)
      expect(ring.valueOf_(C.ProgrammableSwitchEvent)).toBeNull()

      // Unknown device tracks no timers; malformed frames never throw.
      const [motionStart] = frames('motion')
      ctx.bus.emit('resyncRequired', 'events')
      await vi.advanceTimersByTimeAsync(0)
      vi.clearAllMocks()
      expect(() => ctx.bus.emit('protectEvent', {
        ...(motionStart as object),
        item: { ...(motionStart as { item: object }).item, device: 'nope' },
      })).not.toThrow()
      expect(vi.getTimerCount()).toBe(0)
      expect(() => ctx.bus.emit('protectEvent', null)).not.toThrow()

      // Failsafe clears stranded sensor; shutdown cancels timers cleanly.
      ctx.bus.emit('protectEvent', motionStart)
      expect(ctx.detected(DOORBELL, 'motion')).toBe(true)
      await vi.advanceTimersByTimeAsync(121_000)
      expect(ctx.detected(DOORBELL, 'motion')).toBe(false)

      // Survives a throw in applyChanges on both failsafe and resync paths without leaking cause.
      const boom = Object.assign(new Error('HAP exploded'), {
        cause: { apiKey: 'sk-live-DO-NOT-LOG' },
      })
      doorbellOf(ctx.accessories).controllers[0]!.updateMotionDetected = () => {
        throw boom
      }
      ctx.bus.emit('protectEvent', motionStart)
      await vi.advanceTimersByTimeAsync(121_000)
      expect(JSON.stringify(log.warn.mock.calls)).toContain('HAP exploded')
      expect(JSON.stringify(log.warn.mock.calls)).not.toContain('sk-live-DO-NOT-LOG')

      ctx.bus.emit('protectEvent', motionStart)
      expect(vi.getTimerCount()).toBeGreaterThan(0)
      ctx.api.emit('shutdown')
      expect(vi.getTimerCount()).toBe(0)
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('handles deviceUpdate add, remove, bulk-id coalescing, and ignores updates after shutdown', async () => {
    const ctx = makePlatform({
      devices: [
        { id: 'cam1', name: 'Keep', modelKey: 'camera' },
        { id: 'cam2', name: 'Remove', modelKey: 'camera' },
      ],
      confirmRemovalAfterMs: 0,
    })
    await ctx.platform.discover()

    // Remove triggers discovery without merging the remove payload.
    ctx.setDevices([
      { id: 'cam1', name: 'Keep', modelKey: 'camera' },
    ])
    const refresh = vi.spyOn(ctx.platform, 'discover')
    ctx.bus.emit('deviceUpdate', {
      type: 'remove',
      item: { id: 'cam2', modelKey: 'camera', name: 'Must not merge' },
    })
    await refresh.mock.results[0]!.value
    expect(ctx.platform.accessories.get('uuid-cam2')?.displayName).toBe('Remove')
    await ctx.platform.discover()
    expect(ctx.platform.accessories.has('uuid-cam2')).toBe(false)

    // Bulk-id update refreshes without merging.
    ctx.bus.emit('deviceUpdate', {
      type: 'update',
      item: {
        id: ['cam1'],
        modelKey: 'camera',
        name: 'Wrong',
      },
    })
    await refresh.mock.results[refresh.mock.results.length - 1]!.value
    expect(ctx.platform.accessories.get('uuid-cam1')?.displayName).toBe('Keep')

    // Burst of membership frames coalesces into in-flight + one trailing pass.
    let release!: () => void
    const slow = makeClient([
      { id: 'cam1', name: 'Keep', modelKey: 'camera' },
    ])
    slow.getMetaInfo.mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve({ applicationVersion: '7.3.70' })
    }))
    ctx.setClient(slow)
    ctx.bus.emit('deviceUpdate', {
      type: 'add',
      item: { id: 'cam3' },
    })
    await vi.waitFor(() => expect(slow.getMetaInfo).toHaveBeenCalledTimes(1))
    ctx.bus.emit('deviceUpdate', {
      type: 'add',
      item: { id: 'cam4' },
    })
    ctx.bus.emit('deviceUpdate', {
      type: 'remove',
      item: { id: 'cam4' },
    })
    release()
    await vi.waitFor(() => expect(slow.getCameras).toHaveBeenCalledTimes(2))
    expect(slow.getMetaInfo).toHaveBeenCalledTimes(2)

    // Ignored after shutdown.
    ctx.api.emit('shutdown')
    refresh.mockClear()
    ctx.bus.emit('deviceUpdate', {
      type: 'add',
      item: { id: 'cam5' },
    })
    expect(refresh).not.toHaveBeenCalled()
  })

  it('syncs camera LED writes, deviceUpdate deltas, Write Grace, degraded cache floor, and throw safety', async () => {
    const ctx = await withCameras()
    const garage = ctx.platform.accessories.get(`uuid-${GARAGE}`) as unknown as FakeAccessory
    const garageOn = garage.getServiceById(S.Switch, 'led')!.getCharacteristic(C.On)
    expect(garageOn.value).toBe(false)

    const [ledOn, ledOff] = deviceUpdates('device-update-led')
    ctx.bus.emit('deviceUpdate', ledOn)
    expect(garageOn.value).toBe(true)
    ctx.bus.emit('deviceUpdate', ledOff)
    expect(garageOn.value).toBe(false)

    // Write + Write Grace across both discovery and deviceUpdate echoes.
    const doorbell = ctx.platform.accessories.get(`uuid-${DOORBELL}`) as unknown as FakePlatformAccessory
    const doorbellOn = doorbell.getServiceById(S.Switch, 'led')!.getCharacteristic(C.On)
    await doorbellOn.setHandler!(true)
    doorbellOn.value = true
    expect(ctx.client.patchCamera).toHaveBeenCalledWith(DOORBELL, {
      ledSettings: { isEnabled: true },
    })

    await ctx.platform.discover()
    expect(doorbellOn.value).toBe(true)

    ctx.bus.emit('deviceUpdate', {
      type: 'update',
      item: {
        id: DOORBELL,
        modelKey: 'camera',
        ledSettings: { isEnabled: false, welcomeLed: false, floodLed: false },
      },
    })
    expect(doorbellOn.value).toBe(true)

    // Degraded cache floors service removal on subsequent valid deltas.
    const before = [...doorbell.services]
    doorbell.context.device = { ...(doorbell.context.device as Record<string, unknown>), smartDetectSettings: undefined, featureFlags: undefined }
    ctx.bus.emit('deviceUpdate', {
      type: 'update',
      item: {
        id: DOORBELL,
        modelKey: 'camera',
        ledSettings: { isEnabled: true, welcomeLed: true, floodLed: true },
      },
    })
    expect(doorbell.services).toEqual(before)

    // Throw inside CameraAccessory.sync never escapes into the socket.
    const boom = Object.assign(new Error('HAP exploded'), {
      cause: { apiKey: 'sk-live-DO-NOT-LOG' },
    })
    doorbell.getServiceById = () => {
      throw boom
    }
    expect(() => ctx.bus.emit('deviceUpdate', {
      type: 'update',
      item: {
        id: DOORBELL,
        modelKey: 'camera',
        ledSettings: { isEnabled: true, welcomeLed: true, floodLed: true },
      },
    })).not.toThrow()
    expect(JSON.stringify(log.warn.mock.calls)).toContain('HAP exploded')
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain('sk-live-DO-NOT-LOG')
  })

  it('wires LightAccessory, ChimeAccessory, and non-camera Viewer accessories cleanly', async () => {
    const light = lights[0]!
    const chime = chimes[0]!
    const viewer = { id: 'viewer1', name: 'Hallway', modelKey: 'viewer' }
    const ctx = await withCameras([light, chime, viewer])

    // Light: on/off, brightness, PIR update, Write Grace.
    const lightAcc = ctx.platform.accessories.get(`uuid-${light.id}`) as unknown as FakeAccessory
    expect(lightAcc.controllers).toHaveLength(0)
    const lightOn = lightAcc.getServiceById(S.Lightbulb, 'light')!.getCharacteristic(C.On)
    await lightOn.setHandler!(true)
    expect(ctx.client.patchLight).toHaveBeenCalledWith(light.id, { isLightForceEnabled: true })
    ctx.bus.emit('deviceUpdate', {
      type: 'update',
      item: {
        id: light.id,
        modelKey: 'light',
        isLightOn: false,
        isPirMotionDetected: true,
      },
    })
    expect(lightOn.value).toBe(true)
    expect(lightAcc.getServiceById(S.MotionSensor, 'light-motion')!.valueOf_(C.MotionDetected)).toBe(true)

    await lightAcc.getServiceById(S.Lightbulb, 'light')!.getCharacteristic(C.Brightness).setHandler!(100)
    expect(ctx.client.patchLight).toHaveBeenCalledWith(light.id, {
      lightDeviceSettings: { ledLevel: 6 },
    })

    // Chime: volume, mute/unmute, Write Grace.
    const chimeAcc = ctx.platform.accessories.get(`uuid-${chime.id}`) as unknown as FakeAccessory
    const chimeBulb = chimeAcc.getServiceById(S.Lightbulb, 'chime-volume')!
    expect(chimeBulb.getCharacteristic(C.Brightness).value).toBe(80)
    await chimeBulb.getCharacteristic(C.Brightness).setHandler!(40)
    expect(ctx.client.patchChime).toHaveBeenCalledWith(chime.id, {
      ringSettings: [
        { cameraId: '1caae4537220700882c792db', repeatTimes: 1, volume: 40 },
      ],
    })
    ctx.bus.emit('deviceUpdate', {
      type: 'update',
      item: {
        id: chime.id,
        modelKey: 'chime',
        ringSettings: [
          { cameraId: '1caae4537220700882c792db', repeatTimes: 1, volume: 80 },
        ],
      },
    })
    expect(chimeBulb.getCharacteristic(C.Brightness).value).toBe(40)

    // Viewer: no services or controllers on discovery or update.
    const viewerAcc = ctx.platform.accessories.get('uuid-viewer1') as unknown as FakePlatformAccessory
    expect(viewerAcc.controllers).toEqual([])
    expect(viewerAcc.services).toEqual([])
    ctx.bus.emit('deviceUpdate', {
      type: 'update',
      item: { id: 'viewer1', modelKey: 'viewer', name: 'Hallway View' },
    })
    expect(viewerAcc.displayName).toBe('Hallway View')
    expect(viewerAcc.services).toEqual([])
  })

  // -------------------------------------------------------------------------
  // Modern iOS 27 camera host & Package Lens wiring
  // -------------------------------------------------------------------------

  const controllerOf = (accessory: FakePlatformAccessory) => accessory.controllers[0]!
  const capabilitiesOf = (accessory: FakePlatformAccessory) =>
    controllerOf(accessory).options.cameraCapabilities as CameraCapabilitiesOptions

  function makeFakeChild() {
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter
      stderr: EventEmitter
      stdin: EventEmitter & { end: () => void, write: () => void }
      kill: () => boolean
      killed: boolean
    }
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.stdin = Object.assign(new EventEmitter(), {
      end: () => {},
      write: () => {},
    })
    child.killed = false
    child.kill = () => {
      child.killed = true
      child.emit('close', 0)
      return true
    }
    return child
  }

  function makeTierStream(sensorUUID: string, id = 1, overrides: Partial<TierStream['tier']> = {}): TierStream & { failures: string[] } {
    const failures: string[] = []
    return {
      tier: Object.freeze({
        id,
        width: 2688,
        height: 1512,
        frameRate: 30,
        bitrate: 3000,
        peakBitrate: 3000,
        quality: hap.CameraVideoQuality.HIGH,
        keepRunning: false,
        use: 'both',
        recordOnDemand: true,
        sensorUUID,
        sound: true,
        ...overrides,
      }),
      reason: 'view',
      failures,
      write() {},
      discontinuity() {},
      fail(reason: string) {
        failures.push(reason)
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
        return value
      },
      defer() {},
    }
  }

  it('probes ffmpeg once, wires DoorbellController + linked motion + recording modes + maxStreams, and handles probe failure', async () => {
    const probe = vi.fn(async () => FFMPEG_CAPS)
    const { api, platform, accessories } = await withCameras(cameras, {
      config: {
        ...validConfig,
        maxStreams: 7,
        devices: {
          [DOORBELL]: { recording: 'prebuffer' },
          [DRIVEWAY]: { hksv: true },
          [GARAGE]: { recording: 'off' },
        },
      },
      probeFfmpeg: probe,
    })

    expect(probe).toHaveBeenCalledTimes(1)
    await platform.discover()
    expect(probe).toHaveBeenCalledTimes(1)
    expect(api.publishExternalAccessories).not.toHaveBeenCalled()

    const doorbell = doorbellOf(accessories)
    expect(controllerOf(doorbell)).toBeInstanceOf(FakeDoorbellController)
    expect(controllerOf(doorbell).options.externalDoorbellService).toBe(doorbell.getServiceById(S.Doorbell, 'ring'))
    expect(capabilitiesOf(doorbell).recording).toEqual({ prebuffer: true })
    expect(capabilitiesOf(doorbell).streaming.maxSessions).toBe(7)
    expect(capabilitiesOf(doorbell).webrtc?.maxSessions).toBe(7)

    const driveway = accessories.find(a => a.UUID === `uuid-${DRIVEWAY}`)!
    const motion = driveway.getServiceById(S.MotionSensor, 'motion')!
    expect(controllerOf(driveway).options.sensors).toEqual({ motion })
    expect(capabilitiesOf(driveway).recording).toEqual({ prebuffer: true })
    expect(capabilitiesOf(accessories.find(a => a.UUID === `uuid-${GARAGE}`)!).recording).toBe(false)

    // Probe failure keeps sensors working without leaking error causes.
    const boom = Object.assign(new Error('no usable ffmpeg'), {
      cause: { apiKey: 'sk-live-DO-NOT-LOG' },
    })
    const failed = await withCameras(cameras, {
      probeFfmpeg: async () => {
        throw boom
      },
    })
    expect(doorbellOf(failed.accessories).controllers).toEqual([])
    expect(doorbellOf(failed.accessories).getServiceById(S.Doorbell, 'ring')).toBeDefined()
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain('sk-live-DO-NOT-LOG')
  })

  it('does not connect or start the bus when shutdown lands during the ffmpeg probe', async () => {
    let release!: (caps: FfmpegCapabilities) => void
    const ctx = makePlatform({
      devices: cameras,
      probeFfmpeg: () => new Promise<FfmpegCapabilities>((resolve) => {
        release = resolve
      }),
    })

    const inFlight = ctx.platform.discover()
    await vi.waitFor(() => expect(ctx.probe).toHaveBeenCalled())
    ctx.api.emit('shutdown')
    release(FFMPEG_CAPS)
    await inFlight

    expect(ctx.readConsoleCert).not.toHaveBeenCalled()
    expect(ctx.bus.stop).toHaveBeenCalled()
    expect(ctx.bus.start).not.toHaveBeenCalled()
  })

  it('stops active camera tier streams on shutdown and on accessory removal', async () => {
    const children: ReturnType<typeof makeFakeChild>[] = []
    const ctx = await withCameras(cameras, {
      confirmRemovalAfterMs: 0,
      probeVideoCodec: async () => 'hevc',
      spawnFfmpeg: () => {
        const child = makeFakeChild()
        children.push(child)
        return child as never
      },
    })

    const doorbell = doorbellOf(ctx.accessories)
    const caps = capabilitiesOf(doorbell)
    const stream1 = makeTierStream(caps.videoSensors[0]!.uuid, 1)
    await caps.streaming.delegate.tierDemandStarted(stream1, new AbortController().signal)
    expect(children).toHaveLength(1)

    // Removing the Doorbell stops its active tier stream cleanly.
    ctx.setDevices(cameras.filter(c => c.id !== DOORBELL))
    await ctx.platform.discover()
    await ctx.platform.discover()
    expect(ctx.platform.accessories.has(`uuid-${DOORBELL}`)).toBe(false)
    expect(children[0]!.killed).toBe(true)

    // Shutdown stops remaining cameras' active tier streams and clears cached RTSPS URLs.
    const clearSpy = vi.spyOn(ctx.streamUrls, 'clear')
    const drivewayCaps = capabilitiesOf(ctx.accessories.find(a => a.UUID === `uuid-${DRIVEWAY}`)!)
    const stream2 = makeTierStream(drivewayCaps.videoSensors[0]!.uuid, 1)
    await drivewayCaps.streaming.delegate.tierDemandStarted(stream2, new AbortController().signal)
    ctx.api.emit('shutdown')
    expect(children[1]!.killed).toBe(true)
    expect(clearSpy).toHaveBeenCalledOnce()
  })

  it('re-reads live config per tier demand and warns once when ffmpeg lacks libopus', async () => {
    const spawns: string[][] = []
    const ctx = await withCameras(cameras, {
      config: {
        ...validConfig,
        devices: {
          [DOORBELL]: { quality: 'low', audio: false },
        },
      },
      probeVideoCodec: async () => 'hevc',
      spawnFfmpeg: (_cmd, args) => {
        spawns.push(args)
        return makeFakeChild() as never
      },
    })

    const caps = capabilitiesOf(doorbellOf(ctx.accessories))
    await caps.streaming.delegate.tierDemandStarted(makeTierStream(caps.videoSensors[0]!.uuid, 1), new AbortController().signal)
    expect(spawns[0]).toContain('-an')
    expect(spawns[0]![spawns[0]!.indexOf('-i') + 1]).toContain('-low?')

    ctx.liveConfig.devices[DOORBELL] = { quality: 'high', audio: true }
    await caps.streaming.delegate.tierDemandStarted(makeTierStream(caps.videoSensors[0]!.uuid, 1), new AbortController().signal)
    expect(spawns[1]).toContain('libopus')
    expect(spawns[1]![spawns[1]!.indexOf('-i') + 1]).toContain('-high?')

    const videoOnly = await withCameras(cameras, {
      config: {
        ...validConfig,
        devices: {
          [DOORBELL]: { audio: true },
        },
      },
      caps: FFMPEG_CAPS_VIDEO_ONLY,
      probeVideoCodec: async () => 'hevc',
      spawnFfmpeg: () => makeFakeChild() as never,
    })
    const voCaps = capabilitiesOf(doorbellOf(videoOnly.accessories))
    await voCaps.streaming.delegate.tierDemandStarted(makeTierStream(voCaps.videoSensors[0]!.uuid, 1), new AbortController().signal)
    await voCaps.streaming.delegate.tierDemandStarted(makeTierStream(voCaps.videoSensors[0]!.uuid, 2), new AbortController().signal)
    const audioWarns = log.warn.mock.calls.flat().filter(m => typeof m === 'string' && m.includes('libopus'))
    expect(audioWarns).toHaveLength(1)
  })

  it('publishes MAIN and view-only PACKAGE sensors on Doorbell and sweeps legacy v1.x package accessory safely', async () => {
    const spawns: string[][] = []
    const ctx = makePlatform({
      config: {
        ...validConfig,
        devices: {
          [DOORBELL]: { packageCamera: true, recording: 'prebuffer', audio: true },
        },
      },
      devices: cameras,
      confirmRemovalAfterMs: 0,
      probeVideoCodec: async () => 'hevc',
      spawnFfmpeg: (_cmd, args) => {
        spawns.push(args)
        return makeFakeChild() as never
      },
    })
    const legacyPackage = new FakePlatformAccessory('Doorbell Package Camera', `uuid-${DOORBELL}-package`)
    legacyPackage.context.device = camera('Doorbell')
    ctx.platform.configureAccessory(legacyPackage as never)

    await ctx.platform.discover()
    const doorbell = ctx.platform.accessories.get(`uuid-${DOORBELL}`) as unknown as FakePlatformAccessory
    const caps = capabilitiesOf(doorbell)
    expect(caps.videoSensors).toHaveLength(2)
    expect(caps.videoSensors[0]!.intent).toBe(hap.CameraSensorIntent.MAIN)
    expect(caps.videoSensors[1]!.intent).toBe(hap.CameraSensorIntent.PACKAGE)
    expect(caps.videoSensors[1]!.tiers.every(t => t.use === 'view')).toBe(true)

    const evictSpy = vi.spyOn(ctx.streamUrls, 'evict')
    await ctx.platform.discover()
    expect(ctx.platform.accessories.has(legacyPackage.UUID)).toBe(false)
    expect(ctx.platform.accessories.has(`uuid-${DOORBELL}`)).toBe(true)
    expect(evictSpy).not.toHaveBeenCalledWith(DOORBELL)

    await caps.snapshot({ width: 640, height: 480, sensorUUID: caps.videoSensors[1]!.uuid }, new AbortController().signal)
    expect(ctx.client.getSnapshot).toHaveBeenLastCalledWith(DOORBELL, { channel: 'package' })
  })
  // -------------------------------------------------------------------------
  // Ticket #95: modern talkback, source state, status LED indicator, problem
  // logging, and live replaceController without restart.
  // -------------------------------------------------------------------------

  it('wires talkback only on speaker cameras with talkback enabled and replaces controller live when toggled', async () => {
    const { api, platform, liveConfig, accessories } = await withCameras(cameras, {
      config: {
        ...validConfig,
        devices: {
          [DOORBELL]: { talkback: false },
          [DRIVEWAY]: { talkback: true }, // no speaker!
        },
      },
    })
    const doorbell = doorbellOf(accessories)
    const driveway = accessories.find(a => a.displayName === 'Driveway')!

    expect(capabilitiesOf(doorbell).streaming.delegate.talkbackStarted).toBeUndefined()
    expect(doorbell.getService(S.Speaker)).toBeUndefined()
    expect(capabilitiesOf(driveway).streaming.delegate.talkbackStarted).toBeUndefined()
    expect(driveway.getService(S.Speaker)).toBeUndefined()

    // Toggle talkback ON for Doorbell and reconcile -> replaces controller live!
    const oldController = doorbell.controllers[0]!
    liveConfig.devices[DOORBELL] = { talkback: true }
    await platform.discover()

    const newController = doorbell.controllers[0]!
    expect(newController).not.toBe(oldController)
    expect(doorbell.replacedControllers).toHaveLength(1)
    expect(typeof capabilitiesOf(doorbell).streaming.delegate.talkbackStarted).toBe('function')
    expect(doorbell.getService(S.Speaker)).toBeDefined()
    expect(api.updatePlatformAccessories).toHaveBeenCalledWith([doorbell])

    // Toggle recording off <-> on-demand -> MUST NOT call replaceController (requires restart).
    log.warn.mockClear()
    liveConfig.devices[DOORBELL] = { talkback: true, recording: 'off' }
    await platform.discover()
    expect(doorbell.controllers[0]).toBe(newController)
    expect(doorbell.replacedControllers).toHaveLength(1)
    expect(log.warn.mock.calls.flat().join(' ')).toMatch(/restart/i)

    // Toggle packageCamera -> changes video sensors, MUST NOT call replaceController (requires restart).
    log.warn.mockClear()
    liveConfig.devices[DOORBELL] = { talkback: true, packageCamera: true }
    await platform.discover()
    expect(doorbell.controllers[0]).toBe(newController)
    expect(doorbell.replacedControllers).toHaveLength(1)
    expect(log.warn.mock.calls.flat().join(' ')).toMatch(/video sensors.*restart/i)
  })

  it('drives CameraController.updateSourceState from camera state and Console WS/REST connectivity', async () => {
    const { platform, bus, client, accessories } = await withCameras(cameras)
    const doorbell = doorbellOf(accessories)
    const driveway = accessories.find(a => a.displayName === 'Driveway')!
    const dbController = doorbell.controllers[0]!
    const dwController = driveway.controllers[0]!

    // Camera goes CONNECTING -> recovering, DISCONNECTED -> away, CONNECTED -> available.
    bus.emit('deviceUpdate', {
      type: 'update',
      item: { id: DOORBELL, modelKey: 'camera', state: 'CONNECTING' },
    })
    bus.emit('deviceUpdate', {
      type: 'update',
      item: { id: DOORBELL, modelKey: 'camera', state: 'DISCONNECTED' },
    })
    bus.emit('deviceUpdate', {
      type: 'update',
      item: { id: DOORBELL, modelKey: 'camera', state: 'CONNECTED' },
    })
    expect(dbController.sourceStates).toEqual(['recovering', 'away', 'available'])
    expect(dwController.sourceStates).toEqual([])

    // Console WebSocket disconnects -> all available cameras move to recovering.
    bus.emit('disconnected', 'devices')
    expect(dbController.sourceStates.at(-1)).toBe('recovering')
    expect(dwController.sourceStates.at(-1)).toBe('recovering')

    // Console REST fails -> all cameras move to away.
    client.getMetaInfo.mockRejectedValueOnce(new ProtectUnavailableError('console rebooting'))
    await platform.discover()
    expect(dbController.sourceStates.at(-1)).toBe('away')
    expect(dwController.sourceStates.at(-1)).toBe('away')

    // Console recovers with Doorbell still DISCONNECTED -> Driveway available, Doorbell stays away!
    client.getCameras.mockResolvedValueOnce(cameras.map(c => (c.id === DOORBELL
      ? { ...c, state: 'DISCONNECTED' }
      : c)))
    await platform.discover()
    expect(dwController.sourceStates.at(-1)).toBe('available')
    expect(dbController.sourceStates.at(-1)).toBe('away')
  })

  it('does not reset consoleSourceState to available on an empty-inventory discovery response', async () => {
    const { platform, bus, client, accessories } = await withCameras(cameras)
    const doorbell = doorbellOf(accessories)
    const driveway = accessories.find(a => a.displayName === 'Driveway')!
    const dbController = doorbell.controllers[0]!
    const dwController = driveway.controllers[0]!

    // Console REST fails -> consoleSourceState is 'away'.
    client.getMetaInfo.mockRejectedValueOnce(new ProtectUnavailableError('console rebooting'))
    await platform.discover()
    expect(dbController.sourceStates.at(-1)).toBe('away')
    expect(dwController.sourceStates.at(-1)).toBe('away')

    // Next discovery answers with empty inventory (rebooting console): accessories are preserved,
    // and consoleSourceState must NOT be flipped to 'available' behind cameras' backs.
    client.getCameras.mockResolvedValueOnce([])
    await platform.discover()
    expect(dbController.sourceStates.at(-1)).toBe('away')
    expect(dwController.sourceStates.at(-1)).toBe('away')

    // A camera state delta arriving right after empty inventory must still combine with 'away' console state.
    bus.emit('deviceUpdate', {
      type: 'update',
      item: { id: DOORBELL, modelKey: 'camera', state: 'CONNECTED' },
    })
    expect(dbController.sourceStates.at(-1)).toBe('away')

    // Once real inventory returns, setConsoleSourceState('available') brings cameras back to 'available'.
    await platform.discover()
    expect(dbController.sourceStates.at(-1)).toBe('available')
    expect(dwController.sourceStates.at(-1)).toBe('available')
  })

  it('syncs native CameraOperatingModeIndicator writes to Protect status LED with Write Grace', async () => {
    const { bus, client, accessories } = await withCameras(cameras)
    const doorbell = doorbellOf(accessories)
    const controller = doorbell.controllers[0]!
    const globalMode = doorbell.getService(S.CameraGlobalOperatingMode)!
    const indicator = globalMode.getCharacteristic(C.CameraOperatingModeIndicator)
    const ledSwitch = doorbell.getServiceById(S.Switch, 'led')!.getCharacteristic(C.On)

    // Native Apple Home operating-mode-change write updates Protect and LED switch.
    controller.emit('operating-mode-change', { field: 'operatingModeIndicator', value: false, reason: 'write' })
    await vi.waitFor(() => expect(client.patchCamera).toHaveBeenCalledWith(DOORBELL, {
      ledSettings: { isEnabled: false },
    }))
    expect(ledSwitch.value).toBe(false)

    // Stale WebSocket echo inside Write Grace does not revert either indicator.
    bus.emit('deviceUpdate', {
      type: 'update',
      item: {
        id: DOORBELL,
        modelKey: 'camera',
        ledSettings: { isEnabled: true },
      },
    })
    expect(ledSwitch.value).toBe(false)
    expect(indicator.value).toBe(false)

    // Reason 'restore' or 'update' must NOT write back to Protect.
    client.patchCamera.mockClear()
    controller.emit('operating-mode-change', { field: 'operatingModeIndicator', value: true, reason: 'restore' })
    controller.emit('operating-mode-change', { field: 'operatingModeIndicator', value: true, reason: 'update' })
    await Promise.resolve()
    expect(client.patchCamera).not.toHaveBeenCalled()
  })

  it('routes structured HAP-NodeJS camera problems through the platform logger without leaking keys and disposes on shutdown', async () => {
    resetFakeCameraProblems()
    const { api, accessories } = await withCameras(cameras)
    const doorbell = doorbellOf(accessories)

    expect(fakeCameraProblemListenerCount(doorbell.UUID)).toBe(1)

    emitFakeCameraProblem(doorbell.UUID, {
      accessoryUUID: doorbell.UUID,
      kind: 'view-failed',
      level: 'error',
      sensorUUID: `uuid-${DOORBELL}:main`,
      sessionIdentifier: 'sess-9',
      sentence: 'WebRTC failed ice-pwd:TOPSECRET999 session key:DEADBEEF0011223344',
    })
    expect(log.error).toHaveBeenCalled()
    const errText = log.error.mock.calls.flat().join(' ')
    expect(errText).toContain('view-failed')
    expect(errText).not.toContain('TOPSECRET999')
    expect(errText).not.toContain('DEADBEEF0011223344')

    api.emit('shutdown')
    expect(fakeCameraProblemListenerCount(doorbell.UUID)).toBe(0)
  })
})

describe('console certificate trust wiring', () => {
  const cam = { id: 'cam1', name: 'Doorbell', modelKey: 'camera' }
  let dir: string
  let configPath: string

  beforeEach(() => {
    vi.clearAllMocks()
    dir = mkdtempSync(join(tmpdir(), 'protect-platform-test-'))
    configPath = join(dir, 'config.json')
    writeFileSync(configPath, JSON.stringify({
      bridge: { name: 'Homebridge' },
      platforms: [
        { ...validConfig },
      ],
    }, null, 4))
  })

  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const userConfigApi = () => ({
    user: {
      configPath: () => configPath,
    },
  })

  it('injects the exact same ConsoleTrust instance into both client and events and trusts on first use', async () => {
    const ctx = makePlatform({
      devices: [cam],
      presented: CERT_A,
      apiOverrides: userConfigApi(),
    })

    expect(ctx.clientTrust).toBeDefined()
    expect(ctx.clientTrust).toBe(ctx.eventsTrust)
    expect(ctx.clientTrust!.getCert()).toBeUndefined()

    await ctx.platform.discover()

    expect(ctx.clientTrust!.getCert()).toBe(CERT_A)
    expect(JSON.stringify(log.info.mock.calls)).toContain(FP_A)
    const saved = JSON.parse(readFileSync(configPath, 'utf8'))
    expect(saved.platforms[0].consoleCert).toBe(CERT_A)
    expect(saved.bridge).toEqual({ name: 'Homebridge' })
  })

  it('pins silently when stored consoleCert matches presented cert', async () => {
    const ctx = makePlatform({
      config: { ...validConfig, consoleCert: CERT_A },
      devices: [cam],
      presented: CERT_A,
      apiOverrides: userConfigApi(),
    })

    await ctx.platform.discover()

    expect(ctx.clientTrust!.getCert()).toBe(CERT_A)
    expect(ctx.platform.accessories.has('uuid-cam1')).toBe(true)
    expect(JSON.parse(readFileSync(configPath, 'utf8')).platforms[0].consoleCert).toBeUndefined()
    expect(JSON.stringify(log.info.mock.calls)).not.toContain('Trusting')
  })

  it('fails closed on certificate mismatch without contacting REST or starting events', async () => {
    const ctx = makePlatform({
      config: { ...validConfig, consoleCert: CERT_A },
      devices: [cam],
      presented: CERT_B,
      apiOverrides: userConfigApi(),
    })

    await ctx.platform.discover()
    await ctx.platform.discover()

    expect(ctx.client.getMetaInfo).not.toHaveBeenCalled()
    expect(ctx.bus.start).not.toHaveBeenCalled()
    expect(ctx.clientTrust!.getCert()).toBeUndefined()
    const errors = JSON.stringify(log.error.mock.calls)
    expect(errors).toContain(FP_A)
    expect(errors).toContain(FP_B)
    expect(errors).toContain('Trust this certificate')
  })

  it('retries rather than proceeding when the certificate cannot be read', async () => {
    const ctx = makePlatform({
      devices: [cam],
      readConsoleCert: async () => {
        throw new Error('ECONNREFUSED')
      },
      apiOverrides: userConfigApi(),
    })

    await ctx.platform.discover()

    expect(ctx.client.getMetaInfo).not.toHaveBeenCalled()
    expect(JSON.stringify(log.info.mock.calls)).toContain('Retrying discovery')
    ctx.api.emit('shutdown')
  })

  it('still works for the session when config.json cannot be written', async () => {
    const ctx = makePlatform({
      devices: [cam],
      presented: CERT_A,
    })

    await ctx.platform.discover()

    expect(ctx.clientTrust!.getCert()).toBe(CERT_A)
    expect(ctx.platform.accessories.has('uuid-cam1')).toBe(true)
    expect(JSON.stringify(log.warn.mock.calls)).toContain('could not save it to config.json')
  })
})

describe('live config.json reload', () => {
  const DOORBELL = camera('Doorbell').id as string
  let dir: string
  let configPath: string

  beforeEach(() => {
    vi.clearAllMocks()
    dir = mkdtempSync(join(tmpdir(), 'protect-live-reload-'))
    configPath = join(dir, 'config.json')
  })

  afterEach(() => {
    vi.useRealTimers()
    rmSync(dir, { recursive: true, force: true })
  })

  function writeDiskConfig(platformBlock: Record<string, unknown>) {
    writeFileSync(configPath, JSON.stringify({
      bridge: { name: 'Homebridge' },
      platforms: [platformBlock],
    }, null, 4))
  }

  it('reloads config.json on debounced file change and replaces the controller live for audio, talkback, and recording changes', async () => {
    vi.useFakeTimers()
    const initialBlock = {
      ...validConfig,
      consoleCert: CERT_A,
      devices: {
        [DOORBELL]: { audio: false, talkback: false, recording: 'on-demand' },
      },
    }
    writeDiskConfig(initialBlock)

    let triggerWatch: (() => void) | undefined
    const closeWatcher = vi.fn()
    const ctx = makePlatform({
      config: initialBlock,
      devices: cameras,
      presented: CERT_A,
      apiOverrides: {
        user: {
          configPath: () => configPath,
        },
      },
      watchConfig: (_path, onChange) => {
        triggerWatch = onChange
        return { close: closeWatcher }
      },
      configReloadDebounceMs: 100,
    })

    await ctx.platform.discover()
    const doorbell = ctx.platform.accessories.get(`uuid-${DOORBELL}`) as unknown as FakePlatformAccessory
    const firstController = doorbell.controllers[0]!
    expect((firstController.options.cameraCapabilities as CameraCapabilitiesOptions).recording).toEqual({ prebuffer: false })
    expect(doorbell.getService(S.Speaker)).toBeUndefined()

    // Edit config.json on disk (WITHOUT mutating any internal test reference) — toggle audio, talkback, and recording.
    // Also attempt to alter immutable startup fields (host, apiKey) to prove they are preserved.
    writeDiskConfig({
      ...initialBlock,
      host: '10.99.99.99',
      apiKey: 'mutated-key',
      devices: {
        [DOORBELL]: { audio: true, talkback: true, recording: 'prebuffer' },
      },
    })

    // Fire multiple rapid watch events -> debounced into a single reload + replaceController.
    triggerWatch!()
    triggerWatch!()
    expect(doorbell.replacedControllers).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(100)
    expect(doorbell.replacedControllers).toHaveLength(1)
    const secondController = doorbell.controllers[0]!
    expect(secondController).not.toBe(firstController)
    expect((secondController.options.cameraCapabilities as CameraCapabilitiesOptions).recording).toEqual({ prebuffer: true })
    expect(doorbell.getService(S.Speaker)).toBeDefined()

    // Invalid config.json edit logs a warning and keeps the running controller intact.
    log.warn.mockClear()
    writeDiskConfig({
      ...initialBlock,
      host: 'not a valid host/path',
    })
    triggerWatch!()
    await vi.advanceTimersByTimeAsync(100)
    expect(doorbell.controllers[0]).toBe(secondController)
    expect(log.warn).toHaveBeenCalled()

    // Discovery reconcile also reloads config.json even without a watcher event.
    writeDiskConfig({
      ...initialBlock,
      devices: {
        [DOORBELL]: { audio: true, talkback: false, recording: 'on-demand' },
      },
    })
    await ctx.platform.discover()
    expect(doorbell.replacedControllers).toHaveLength(2)
    expect((doorbell.controllers[0]!.options.cameraCapabilities as CameraCapabilitiesOptions).recording).toEqual({ prebuffer: false })
    expect(doorbell.getService(S.Speaker)).toBeUndefined()

    // Shutdown closes the config watcher and cancels any pending debounce timer cleanly.
    triggerWatch!()
    ctx.api.emit('shutdown')
    expect(closeWatcher).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(200)
    expect(doorbell.replacedControllers).toHaveLength(2)
  })

  it('handles missing, unreadable, or block-less config.json and default fs.watch failures safely', () => {
    // Non-existent config path: default fs.watch fails safely without throwing.
    const missingPath = join(dir, 'no-such-dir', 'config.json')
    const missingCtx = makePlatform({
      config: { ...validConfig, consoleCert: CERT_A },
      apiOverrides: {
        user: {
          configPath: () => missingPath,
        },
      },
    })
    expect(missingCtx.platform.reloadConfig()).toBe(false)
    missingCtx.api.emit('shutdown')

    // Valid directory with malformed JSON and then empty platforms array.
    writeFileSync(configPath, '{not json')
    const realWatchCtx = makePlatform({
      config: { ...validConfig, consoleCert: CERT_A },
      apiOverrides: {
        user: {
          configPath: () => configPath,
        },
      },
    })
    expect(realWatchCtx.platform.reloadConfig()).toBe(false)
    writeFileSync(configPath, JSON.stringify({ platforms: [] }))
    expect(realWatchCtx.platform.reloadConfig()).toBe(false)
    writeFileSync(configPath, JSON.stringify({ platforms: 'not-an-array' }))
    expect(realWatchCtx.platform.reloadConfig()).toBe(false)
    realWatchCtx.api.emit('shutdown')
    // After shutdown (stopped) or on an invalid-config platform, reloadConfig returns false.
    expect(realWatchCtx.platform.reloadConfig()).toBe(false)

    const invalidCtx = makePlatform({
      config: { platform: 'UniFiProtect' },
    })
    expect(invalidCtx.platform.reloadConfig()).toBe(false)
  })

  it('watchConfigFile filters filenames, reports watcher errors, and handles startup/shutdown error paths', async () => {
    // 1. watchConfigFile filters filenames and logs watcher errors cleanly.
    const fakeWatcher = Object.assign(new EventEmitter(), {
      close: vi.fn(),
      unref: vi.fn(),
    })
    let watchCb!: (eventType: string, filename: string | null) => void
    const onChange = vi.fn()
    const handle = watchConfigFile(
      configPath,
      onChange,
      log as never,
      ((_dir: unknown, _opts: unknown, cb: (eventType: string, filename: string | null) => void) => {
        watchCb = cb
        return fakeWatcher
      }) as never,
    )
    expect(handle).toBeDefined()
    watchCb('change', 'other.json')
    expect(onChange).not.toHaveBeenCalled()
    watchCb('change', 'config.json')
    watchCb('rename', null)
    expect(onChange).toHaveBeenCalledTimes(2)
    fakeWatcher.emit('error', new Error('EMFILE'))
    expect(log.debug.mock.calls.flat().join(' ')).toContain('EMFILE')
    handle!.close()
    expect(fakeWatcher.close).toHaveBeenCalledOnce()

    // 2. startConfigWatcher catches throwing deps.watchConfig cleanly.
    const throwWatchCtx = makePlatform({
      config: { ...validConfig, consoleCert: CERT_A },
      apiOverrides: {
        user: {
          configPath: () => configPath,
        },
      },
      watchConfig: () => {
        throw new Error('watcher init boom')
      },
    })
    expect(log.debug.mock.calls.flat().join(' ')).toContain('watcher init boom')
    throwWatchCtx.api.emit('shutdown')

    // 3. Post-shutdown watch callbacks are ignored; shutdown catches watcher.close() and cameras.stopAll() errors.
    let triggerAfterStop!: () => void
    const stopErrCtx = makePlatform({
      config: { ...validConfig, consoleCert: CERT_A },
      devices: cameras,
      presented: CERT_A,
      apiOverrides: {
        user: {
          configPath: () => configPath,
        },
      },
      watchConfig: (_p, cb) => {
        triggerAfterStop = cb
        return {
          close: () => {
            throw new Error('watcher close boom')
          },
        }
      },
    })
    await stopErrCtx.platform.discover()
    const stopAllSpy = vi.spyOn(ModernCameraHost.prototype, 'stopAll').mockImplementationOnce(() => {
      throw new Error('stopAll boom')
    })
    try {
      stopErrCtx.api.emit('shutdown')
    }
    finally {
      stopAllSpy.mockRestore()
    }
    expect(log.debug.mock.calls.flat().join(' ')).toContain('watcher close boom')
    expect(log.warn.mock.calls.flat().join(' ')).toContain('stopAll boom')
    expect(() => triggerAfterStop()).not.toThrow()
  })

  it('survives controller attach/dispose errors, ignores unknown device updates, and skips sensor clears for removed accessories', async () => {
    const cam1 = camera('Doorbell')
    const cam2 = camera('Garage')
    let now = 1_000
    let deviceList = [cam1, cam2]
    const ctx = makePlatform({
      config: { ...validConfig, consoleCert: CERT_A },
      devices: deviceList,
      presented: CERT_A,
      confirmRemovalAfterMs: 1_000,
      now: () => now,
    })
    ctx.client.getCameras.mockImplementation(async () => deviceList)

    // 1. configureController throwing during attachStreaming logs a warning without crashing discovery.
    const origConfigure = FakePlatformAccessory.prototype.configureController
    FakePlatformAccessory.prototype.configureController = function (controller) {
      if (this.UUID === `uuid-${cam2.id}`)
        throw new Error('configure boom')
      return origConfigure.call(this, controller)
    }
    try {
      await ctx.platform.discover()
    }
    finally {
      FakePlatformAccessory.prototype.configureController = origConfigure
    }
    expect(log.warn.mock.calls.flat().join(' ')).toContain('configure boom')

    // 2. Valid deviceUpdate frame for an unknown camera ID is ignored safely.
    ctx.bus.emit('deviceUpdate', {
      type: 'update',
      item: {
        id: 'unknown-camera-id',
        modelKey: 'camera',
        name: 'Ghost',
      },
    })
    expect(ctx.platform.accessories.has('uuid-unknown-camera-id')).toBe(false)

    // 3. Start motion on cam1, remove cam1 (with cameras.dispose throwing to exercise its catch path),
    // then emit resyncRequired so eventPipeline.clearAll() dispatches a change for the removed accessory.
    ctx.bus.emit('protectEvent', {
      type: 'add',
      item: {
        id: 'evt-motion-removed',
        modelKey: 'event',
        type: 'motion',
        start: 1000,
        end: null,
        device: cam1.id,
      },
    })

    deviceList = [cam2]
    await ctx.platform.discover()
    now = 3_000
    const disposeSpy = vi.spyOn(ModernCameraHost.prototype, 'dispose').mockImplementationOnce(() => {
      throw new Error('dispose boom')
    })
    try {
      await ctx.platform.discover()
    }
    finally {
      disposeSpy.mockRestore()
    }
    expect(log.warn.mock.calls.flat().join(' ')).toContain('dispose boom')
    expect(ctx.platform.accessories.has(`uuid-${cam1.id}`)).toBe(false)

    // resyncRequired clears active events -> applyChanges skips the removed cam1 accessory safely.
    expect(() => ctx.bus.emit('resyncRequired')).not.toThrow()
    ctx.api.emit('shutdown')
  })

  it('covers sanitizingLog params, root config issues, default dependencies, non-camera reload skip, default debounce, shutdown during cert trust, unbridged camera reload, and repeated disconnects', async () => {
    // 1. sanitizingLog cleans string params and passes non-string params through untouched.
    const rawLog = Object.assign(vi.fn(), {
      prefix: 'UniFiProtect',
      info: vi.fn(),
      success: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      log: vi.fn(),
    })
    const wrapped = sanitizingLog(rawLog as never)
    const obj = { ok: true }
    wrapped('hello %s %o', 'bad\r\nline', obj)
    wrapped.info('info %s %o', 'a\nb', obj)
    expect(rawLog).toHaveBeenCalledWith('hello %s %o', 'bad line', obj)
    expect(rawLog.info).toHaveBeenCalledWith('info %s %o', 'a b', obj)

    // 2. Non-object config triggers root-level `(root)` issue formatting.
    const rootInvalid = makePlatform({ config: 'not-an-object' })
    expect(rootInvalid.platform.reloadConfig()).toBe(false)
    expect(log.error.mock.calls.flat().join(' ')).toContain('(root)')

    // 3. Default ProtectClient, ProtectEvents, and probeFfmpeg wiring when deps omit them.
    const defaultApi = makeApi()
    const defaultPlatform = new UniFiProtectPlatform(
      log as never,
      {
        ...validConfig,
        ffmpegPath: '/nonexistent/homebridge-protect-ffmpeg',
      } as never,
      defaultApi as never,
      {
        readConsoleCert: async () => {
          throw new Error('offline')
        },
      },
    )
    await defaultPlatform.discover()
    defaultApi.emit('shutdown')

    // 4. Shutdown while ensureTrusted() is pending produces `cancelled` (not `mismatch`).
    let resolveCert!: (cert: { pem: string, fingerprint: string }) => void
    const cancelTrustCtx = makePlatform({
      config: validConfig,
      readConsoleCert: () => new Promise((resolve) => {
        resolveCert = resolve
      }),
    })
    const pendingDiscover = cancelTrustCtx.platform.discover()
    await vi.waitFor(() => expect(resolveCert).toBeDefined())
    cancelTrustCtx.api.emit('shutdown')
    resolveCert({ pem: CERT_A, fingerprint: FP_A })
    await pendingDiscover

    // 5. Default debounce delay, non-camera accessory skipped on reload, unbridged cached camera reload,
    // and repeated `disconnected` events when consoleSourceState is already recovering.
    vi.useFakeTimers()
    writeDiskConfig({
      ...validConfig,
      consoleCert: CERT_A,
    })
    let triggerWatch!: () => void
    const mixedCtx = makePlatform({
      config: { ...validConfig, consoleCert: CERT_A },
      devices: [
        camera('Doorbell'),
        lights[0]!,
      ],
      presented: CERT_A,
      apiOverrides: {
        user: {
          configPath: () => configPath,
        },
      },
      watchConfig: (_p, cb) => {
        triggerWatch = cb
        return {
          close: vi.fn(),
        }
      },
    })
    await mixedCtx.platform.discover()

    // Add a cached camera not yet synced into bridgedAccessories -> exercises attachStreaming without CameraAccessory.
    const cachedCam = new FakePlatformAccessory('CachedCam', `uuid-${camera('Garage').id as string}`)
    cachedCam.context.device = camera('Garage')
    mixedCtx.platform.configureAccessory(cachedCam as never)

    triggerWatch()
    await vi.advanceTimersByTimeAsync(250)
    expect(cachedCam.controllers).toHaveLength(1)

    // Repeated disconnected events: first transitions available -> recovering; second is ignored.
    mixedCtx.bus.emit('disconnected', 'devices')
    mixedCtx.bus.emit('disconnected', 'events')

    mixedCtx.api.emit('shutdown')
  })
})
