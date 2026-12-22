import type {
  CameraBufferRecordingOptions,
  CameraCapabilitiesOptions,
  CameraProblem,
  CameraSnapshotRequest,
  CameraSourceState,
  CameraVideoSensor,
  CameraVideoTier,
  MultiTierStreamingDelegate,
  OperatingModeChange,
  TalkbackSink,
  Talker,
  TierStream,
} from '@homebridge/hap-nodejs'
import type { API, CameraController, PlatformAccessory, Service } from 'homebridge'
import type { QualityPreference, RecordingMode } from '../config.js'
import type { ProtectClient } from '../protect/client.js'
import type { FfmpegCapabilities, SpawnFn } from '../protect/ffmpeg.js'
import type { ChannelQuality } from '../protect/schemas.js'
import type { StreamUrls } from '../protect/stream.js'
import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { abortError, raceWithAbort } from '../protect/abort.js'
import { errorMessage } from '../protect/errors.js'
import { FfmpegProcess, redactStreamUrls } from '../protect/ffmpeg.js'
import { SnapshotCache } from '../protect/snapshot-cache.js'
import { ModernTalkbackSink } from '../protect/talkback.js'
import { sensorServiceType } from './sensors.js'

const execFileAsync = promisify(execFile)

export type InputVideoCodec = 'hevc' | 'h264' | 'other'
export type ProbeVideoCodecFn = (ffmpegPath: string, url: string, signal: AbortSignal) => Promise<InputVideoCodec>

export interface ModernCameraSettings {
  quality: QualityPreference
  audio: boolean
  recording: RecordingMode
  talkback?: boolean
}

export interface TierSpec {
  id: number
  substream: ChannelQuality
  quality: 'HIGH' | 'MEDIUM' | 'LOW'
  width: number
  height: number
  frameRate: number
  bitrate: number
  peakBitrate: number
}

/**
 * Three HEVC video Tiers offered by a main Protect camera sensor, mapped 1:1 to
 * Protect's `high`, `medium`, and `low` Substreams. The LOW tier stays at
 * 180 kbps average / 190 kbps peak so Apple Watch away views open reliably.
 */
export const MAIN_CAMERA_TIERS: readonly TierSpec[] = [
  {
    id: 1,
    substream: 'high',
    quality: 'HIGH',
    width: 2688,
    height: 1512,
    frameRate: 30,
    bitrate: 3000,
    peakBitrate: 3000,
  },
  {
    id: 2,
    substream: 'medium',
    quality: 'MEDIUM',
    width: 1280,
    height: 720,
    frameRate: 30,
    bitrate: 768,
    peakBitrate: 800,
  },
  {
    id: 3,
    substream: 'low',
    quality: 'LOW',
    width: 640,
    height: 360,
    frameRate: 15,
    bitrate: 180,
    peakBitrate: 190,
  },
]

/**
 * Three view-only 4:3 HEVC video Tiers for the Doorbell's Package Lens
 * (native 1600x1200 at 2 fps on the Console), each scaled and frame-padded to
 * Apple's 4:3 resolution classes with peak bitrates within spec caps.
 */
export const PACKAGE_CAMERA_TIERS: readonly TierSpec[] = [
  {
    id: 1,
    substream: 'package',
    quality: 'HIGH',
    width: 1600,
    height: 1200,
    frameRate: 15,
    bitrate: 1700,
    peakBitrate: 1800,
  },
  {
    id: 2,
    substream: 'package',
    quality: 'MEDIUM',
    width: 1440,
    height: 1080,
    frameRate: 15,
    bitrate: 768,
    peakBitrate: 800,
  },
  {
    id: 3,
    substream: 'package',
    quality: 'LOW',
    width: 640,
    height: 480,
    frameRate: 15,
    bitrate: 180,
    peakBitrate: 190,
  },
]

export interface ModernFfmpegArgsOptions {
  url: string
  caps: FfmpegCapabilities
  tier: Pick<TierStream['tier'], 'width' | 'height' | 'frameRate' | 'bitrate' | 'peakBitrate' | 'sound'>
  inputCodec: InputVideoCodec
  includeAudio: boolean
  forceTranscode?: boolean
  scaleToTier?: boolean
}

export interface ModernCameraHostOptions {
  api: API
  log: {
    info: (message: string) => void
    warn: (message: string) => void
    error?: (message: string) => void
    debug: (message: string) => void
  }
  client: Pick<ProtectClient, 'getSnapshot'> & Partial<Pick<ProtectClient, 'createTalkbackSession'>>
  urls: Pick<StreamUrls, 'get' | 'evict'>
  caps: FfmpegCapabilities
  spawn?: SpawnFn
  probeVideoCodec?: ProbeVideoCodecFn
  snapshots?: SnapshotCache
  strict?: boolean
  maxSessions?: number
  webrtcMaxSessions?: number
}

export interface AttachCameraOptions {
  accessory: PlatformAccessory
  deviceId: string
  label: string
  isDoorbell: boolean
  hasSpeaker?: boolean
  /**
   * When true, publishes a secondary view-only `PACKAGE` video sensor on the
   * same Bridged Accessory controller so Apple Home switches lenses inside one
   * Doorbell tile without doubling continuous recording load.
   */
  packageLens?: boolean
  initialSourceState?: CameraSourceState
  initialStatusLed?: boolean
  onStatusLedChange?: (on: boolean) => Promise<void> | void
  settings: () => ModernCameraSettings
}

interface AppliedCameraOptions {
  quality: QualityPreference
  audio: boolean
  recording: RecordingMode
  talkbackEnabled: boolean
  isDoorbell: boolean
  sensorUuids: string[]
}
interface ManagedCameraEntry {
  uuid: string
  deviceId: string
  label: string
  /** Normalized lowercase UUID of the secondary `PACKAGE` video sensor, when enabled. */
  packageSensorUuid?: string
  hasMotionSensor?: boolean
  controller: CameraController
  activeProcesses: Set<FfmpegProcess>
  activeTalkbacks: Set<ModernTalkbackSink>
  problemSubscription?: Disposable
  sourceState: CameraSourceState
  appliedOptions?: AppliedCameraOptions
  onStatusLedChange?: (on: boolean) => Promise<void> | void
  disposed: boolean
  warnedMissingOpus: boolean
}

/**
 * Redacts stream URLs, SRTP keys, WebRTC ICE/DTLS credentials, and session
 * key material from a HAP-NodeJS `CameraProblem` sentence before logging.
 */
export function redactCameraProblemText(text: string): string {
  return redactStreamUrls(text)
    .replace(/(ice-pwd[:=]\s*|ice-pwd\s+)\S+/gi, '$1<redacted>')
    .replace(/(a=crypto:\s*\d+\s+\S+\s+)\S+/gi, '$1<redacted>')
    .replace(/((?:session|sframe|media|srtp|dtls)[ _-]?key(?:[:=]\s*|\s+))\S+/gi, '$1<redacted>')
    .replace(/(fingerprint(?:[:=]\s*|\s+)(?:sha-\d+\s+)?)[0-9a-f:]{16,}/gi, '$1<redacted>')
}

/**
 * Formats a structured HAP-NodeJS 2.4 `CameraProblem` into a single safe log
 * line without serializing raw error objects or leaking WebRTC session keys.
 */
export function formatCameraProblem(label: string, problem: CameraProblem): string {
  const details: string[] = [problem.kind]
  if ('cause' in problem && typeof problem.cause === 'string')
    details.push(`cause=${problem.cause}`)
  if ('tierId' in problem && typeof problem.tierId === 'number')
    details.push(`tier=${problem.tierId}`)
  return `[${label}] Camera problem (${details.join(', ')}): ${redactCameraProblemText(problem.sentence)}`
}

function sameAppliedOptions(a: AppliedCameraOptions, b: AppliedCameraOptions): boolean {
  return a.quality === b.quality
    && a.audio === b.audio
    && a.recording === b.recording
    && a.talkbackEnabled === b.talkbackEnabled
    && a.isDoorbell === b.isDoorbell
    && a.sensorUuids.length === b.sensorUuids.length
    && a.sensorUuids.every((uuid, index) => uuid === b.sensorUuids[index])
}

function sameSensorUuids(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((uuid, index) => uuid === b[index])
}

/** Parses the input video codec from ffmpeg stream inspection output. */
export function parseVideoCodec(output: string): InputVideoCodec {
  const match = /Video:\s*(\w+)/i.exec(output)
  const codec = match?.[1]?.toLowerCase()
  if (codec === 'hevc' || codec === 'h265')
    return 'hevc'
  if (codec === 'h264' || codec === 'avc' || codec === 'avc1')
    return 'h264'
  return 'other'
}

export type ExecFfmpegProbe = (
  ffmpegPath: string,
  args: string[],
  options: { timeout: number, signal: AbortSignal },
) => Promise<{ stderr: string | Buffer }>

const defaultExecProbe: ExecFfmpegProbe = (ffmpegPath, args, options) =>
  execFileAsync(ffmpegPath, args, options)

/**
 * Inspects a Protect RTSPS Substream using ffmpeg itself (no separate ffprobe
 * binary required) to learn whether its video track is native HEVC or H.264.
 */
export async function probeStreamVideoCodec(
  ffmpegPath: string,
  url: string,
  signal: AbortSignal,
  exec: ExecFfmpegProbe = defaultExecProbe,
): Promise<InputVideoCodec> {
  const args = [
    '-hide_banner',
    '-loglevel',
    'info',
    '-rtsp_transport',
    'tcp',
    '-i',
    url,
  ]
  try {
    const { stderr } = await exec(ffmpegPath, args, { timeout: 10_000, signal })
    const text = typeof stderr === 'string'
      ? stderr
      : stderr.toString('utf8')
    return parseVideoCodec(text)
  }
  catch (error) {
    if (signal.aborted)
      throw error
    const rawStderr = (error as { stderr?: unknown })?.stderr
    const stderr = typeof rawStderr === 'string'
      ? rawStderr
      : Buffer.isBuffer(rawStderr)
        ? rawStderr.toString('utf8')
        : ''
    if (/Video:\s*\w+/i.test(stderr))
      return parseVideoCodec(stderr)
    throw new Error(`Could not detect input video codec: ${redactStreamUrls(errorMessage(error))}`)
  }
}

/**
 * Builds the ffmpeg argument list for a modern HAP-NodeJS 2.4 Tier stream:
 * - Zero-transcode `-c:v copy` for native HEVC Substreams
 * - Automatic probed HEVC encoding (`hevc_qsv`, `hevc_vaapi`, or `libx265`)
 *   with 1-second keyframe cadence and bitrate/peak caps for H.264 or scaled inputs
 * - Low-delay mono 48 kHz 24 kbps Opus audio when `includeAudio` is true (`-an` otherwise)
 * - Fragmented MP4 (`empty_moov+default_base_moof`, per-frame `-frag_duration`,
 *   `-write_prft wallclock`) written to `pipe:1`
 */
export function buildModernFfmpegArgs(options: ModernFfmpegArgsOptions): string[] {
  const { url, caps, tier, inputCodec, includeAudio, forceTranscode = false, scaleToTier = false } = options
  const copyVideo = !forceTranscode && !scaleToTier && inputCodec === 'hevc'
  const input: string[] = ['-hide_banner', '-loglevel', 'warning']

  if (!copyVideo) {
    if (!caps.hevcEncoder) {
      throw new Error(`No HEVC encoder (hevc_qsv, hevc_vaapi, or libx265) is available in ffmpeg at ${caps.path} to transcode non-HEVC video.`)
    }
    if (scaleToTier) {
      if (caps.hevcHwaccel === 'vaapi')
        input.push('-vaapi_device', '/dev/dri/renderD128')
      else if (caps.hevcHwaccel === 'qsv')
        input.push('-init_hw_device', 'qsv=hw', '-filter_hw_device', 'hw')
    }
    else if (caps.hevcHwaccel === 'vaapi') {
      input.push('-hwaccel', 'vaapi', '-hwaccel_device', '/dev/dri/renderD128', '-hwaccel_output_format', 'vaapi')
    }
    else if (caps.hevcHwaccel === 'qsv') {
      input.push('-hwaccel', 'qsv', '-hwaccel_output_format', 'qsv')
    }
  }

  input.push('-rtsp_transport', 'tcp', '-i', url)

  const video: string[] = ['-map', '0:v:0']
  if (copyVideo) {
    video.push('-c:v', 'copy')
  }
  else {
    const encoder = caps.hevcEncoder!
    if (scaleToTier) {
      const baseFilter = `fps=${tier.frameRate},scale=${tier.width}:${tier.height}`
      if (caps.hevcHwaccel === 'vaapi')
        video.push('-vf', `${baseFilter},format=nv12,hwupload`)
      else if (caps.hevcHwaccel === 'qsv')
        video.push('-vf', `${baseFilter},format=nv12,hwupload=extra_hw_frames=64`)
      else
        video.push('-vf', baseFilter)
    }

    if (encoder === 'libx265') {
      video.push(
        '-c:v',
        'libx265',
        '-preset',
        'ultrafast',
        '-tune',
        'zerolatency',
        '-forced-idr',
        '1',
        '-x265-params',
        `keyint=${tier.frameRate}:min-keyint=${tier.frameRate}:scenecut=0:log-level=error`,
      )
    }
    else if (encoder === 'hevc_qsv') {
      video.push(
        '-c:v',
        'hevc_qsv',
        '-preset',
        'veryfast',
        '-g',
        String(tier.frameRate),
        '-keyint_min',
        String(tier.frameRate),
        '-bf',
        '0',
      )
    }
    else {
      video.push(
        '-c:v',
        'hevc_vaapi',
        '-g',
        String(tier.frameRate),
        '-keyint_min',
        String(tier.frameRate),
        '-bf',
        '0',
      )
    }

    video.push(
      '-b:v',
      `${tier.bitrate}k`,
      '-maxrate',
      `${tier.peakBitrate}k`,
      '-bufsize',
      `${tier.peakBitrate}k`,
    )
  }

  const audio = includeAudio
    ? [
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
      ]
    : ['-an']

  const fragDurationUs = Math.round(1_000_000 / tier.frameRate)
  const output = [
    '-f',
    'mp4',
    '-movflags',
    'empty_moov+default_base_moof',
    '-frag_duration',
    String(fragDurationUs),
    '-write_prft',
    'wallclock',
    'pipe:1',
  ]

  return [
    ...input,
    ...video,
    ...audio,
    ...output,
  ]
}

function recordingOptionFor(mode: RecordingMode): CameraBufferRecordingOptions | false {
  if (mode === 'off')
    return false
  if (mode === 'prebuffer')
    return { prebuffer: true }
  return { prebuffer: false }
}

/**
 * Deep host module owning modern iOS 27 `CameraController` / `DoorbellController`
 * lifecycles across all Bridged Accessories: 3-tier HEVC video (copy or probed
 * fallback), Opus audio, WebRTC away views, HKSV3 recording modes, cached input
 * codec detection, and abort-aware snapshots.
 */
export class ModernCameraHost {
  private readonly entries = new Map<string, ManagedCameraEntry>()
  private readonly orphanedProcesses = new Set<FfmpegProcess>()
  private readonly codecCache = new Map<string, InputVideoCodec>()
  private readonly codecInFlight = new Map<string, Promise<InputVideoCodec>>()
  private readonly probeControllers = new Set<AbortController>()
  private readonly stoppedByUs = new WeakSet<FfmpegProcess>()
  private readonly snapshots: SnapshotCache
  private readonly probeCodec: ProbeVideoCodecFn
  private maxSessions?: number
  private webrtcMaxSessions?: number
  private shuttingDown = false

  constructor(private readonly options: ModernCameraHostOptions) {
    this.maxSessions = options.maxSessions
    this.webrtcMaxSessions = options.webrtcMaxSessions
    this.snapshots = options.snapshots ?? new SnapshotCache({
      client: options.client,
      log: options.log,
      ffmpegPath: options.caps.path,
      spawn: options.spawn,
    })
    this.probeCodec = options.probeVideoCodec ?? probeStreamVideoCodec
  }

  /** Updates the per-camera session cap applied to newly built or replaced controllers. */
  setMaxSessions(maxSessions: number | undefined): void {
    this.maxSessions = maxSessions
    this.webrtcMaxSessions = maxSessions
  }

  has(uuid: string): boolean {
    return this.entries.has(uuid)
  }

  getController(uuid: string): CameraController | undefined {
    return this.entries.get(uuid)?.controller
  }

  /**
   * Reports camera motion through HAP-NodeJS 2.4's `CameraController.updateMotionDetected`
   * so HomeKit's Motion Enabled setting and per-sensor attribution are honored.
   * Returns `false` when no motion-capable modern controller is attached for `uuid`.
   */
  updateMotionDetected(uuid: string, detected: boolean, sensorUUIDs?: string[]): boolean {
    const entry = this.entries.get(uuid)
    if (!entry || entry.disposed || !entry.hasMotionSensor)
      return false
    entry.controller.updateMotionDetected(detected, sensorUUIDs)
    return true
  }

  attachCamera(attach: AttachCameraOptions): CameraController {
    const { accessory, label, initialSourceState = 'available', initialStatusLed } = attach
    const problemSubscription = this.subscribeProblems(accessory.UUID)
    try {
      const { controller, entry } = this.buildCameraController(attach, initialSourceState, problemSubscription)
      accessory.configureController(controller)
      this.entries.set(accessory.UUID, entry)
      this.syncInitialStatusLed(accessory, initialStatusLed)
      const packageNote = entry.packageSensorUuid ? ', Package Lens: view-only' : ''
      this.options.log.info(`Enabled modern iOS 27 camera for "${label}" (recording: ${entry.appliedOptions!.recording}${packageNote}).`)
      return controller
    }
    catch (error) {
      problemSubscription?.[Symbol.dispose]()
      throw error
    }
  }

  /**
   * Attaches a camera on first encounter or replaces its running controller
   * live via Homebridge 2.6 `accessory.replaceController(...)` when mutable
   * camera options change.
   */
  syncCamera(attach: AttachCameraOptions): CameraController {
    const existing = this.entries.get(attach.accessory.UUID)
    if (!existing)
      return this.attachCamera(attach)

    existing.label = attach.label
    existing.onStatusLedChange = attach.onStatusLedChange

    const nextOptions = this.resolveAppliedOptions(attach)
    if (existing.appliedOptions && sameAppliedOptions(existing.appliedOptions, nextOptions))
      return existing.controller

    return this.replaceCamera(attach) ?? existing.controller
  }

  /**
   * Replaces a running camera's `CameraController` live without a Homebridge
   * restart when mutable options (`audio`, `talkback`, `quality`, `recording`
   * `on-demand` <-> `prebuffer`, or speaker/doorbell status) change. Refuses
   * transitions HAP-NodeJS 2.4 leaves to a restart (`recording` off <-> enabled
   * or adding/removing video sensors) and leaves the running controller intact
   * if construction or replacement throws.
   */
  replaceCamera(attach: AttachCameraOptions): CameraController | undefined {
    const { accessory, label, initialStatusLed } = attach
    const existing = this.entries.get(accessory.UUID)
    if (!existing)
      return undefined

    const nextOptions = this.resolveAppliedOptions(attach)
    if (existing.appliedOptions) {
      if ((existing.appliedOptions.recording === 'off') !== (nextOptions.recording === 'off')) {
        this.options.log.warn(`Changing recording between off and enabled for "${label}" requires a Homebridge restart. Keeping the current camera controller until restart.`)
        return undefined
      }
      if (!sameSensorUuids(existing.appliedOptions.sensorUuids, nextOptions.sensorUuids)) {
        this.options.log.warn(`Adding or removing video sensors for "${label}" requires a Homebridge restart. Keeping the current camera controller until restart.`)
        return undefined
      }
    }

    if (typeof accessory.replaceController !== 'function') {
      this.options.log.warn(`Homebridge does not support live controller replacement for "${label}". Changes will take effect after a restart.`)
      return undefined
    }

    // Build replacement completely first and attach listeners + source state
    // BEFORE calling `replaceController` per the HAP-NodeJS 2.4 contract.
    const { controller: replacement, entry: nextEntry } = this.buildCameraController(
      attach,
      existing.sourceState,
      existing.problemSubscription,
    )

    accessory.replaceController(existing.controller, replacement)

    // Replacement succeeded: retire the old entry cleanly and commit the new one.
    existing.disposed = true
    if (!this.stopEntryResources(existing)) {
      for (const proc of existing.activeProcesses)
        this.orphanedProcesses.add(proc)
      this.options.log.warn(`One or more previous tier streams for "${label}" could not be stopped during live reload and will be retried on shutdown.`)
    }
    this.entries.set(accessory.UUID, nextEntry)
    this.options.api.updatePlatformAccessories?.([accessory])
    this.syncInitialStatusLed(accessory, initialStatusLed)
    this.options.log.info(`Updated modern iOS 27 camera "${label}" live without restarting Homebridge (recording: ${nextOptions.recording}, talkback: ${nextOptions.talkbackEnabled ? 'on' : 'off'}).`)
    return replacement
  }

  /**
   * Reports Console or camera source reachability (`'available'`,
   * `'recovering'`, or `'away'`) to HAP-NodeJS 2.4 for one Bridged Accessory.
   */
  updateSourceState(uuid: string, state: CameraSourceState): void {
    const entry = this.entries.get(uuid)
    if (!entry || entry.disposed)
      return
    if (entry.sourceState === state)
      return
    entry.sourceState = state
    entry.controller.updateSourceState(state)
  }

  private resolveAppliedOptions(attach: AttachCameraOptions): AppliedCameraOptions {
    const currentSettings = attach.settings()
    const hasSpeaker = attach.hasSpeaker ?? attach.isDoorbell
    const talkbackEnabled = hasSpeaker && currentSettings.talkback === true && typeof this.options.client.createTalkbackSession === 'function'
    const mainSensorUuid = this.options.api.hap.uuid.generate(`${attach.deviceId}:main`)
    const packageSensorUuid = attach.packageLens
      ? this.options.api.hap.uuid.generate(`${attach.deviceId}:package`)
      : undefined
    return {
      quality: currentSettings.quality,
      audio: currentSettings.audio,
      recording: currentSettings.recording,
      talkbackEnabled,
      isDoorbell: attach.isDoorbell,
      sensorUuids: packageSensorUuid
        ? [mainSensorUuid, packageSensorUuid]
        : [mainSensorUuid],
    }
  }

  private buildCameraController(
    attach: AttachCameraOptions,
    sourceState: CameraSourceState,
    problemSubscription?: Disposable,
  ): { controller: CameraController, entry: ManagedCameraEntry } {
    const { api } = this.options
    const { accessory, deviceId, label, isDoorbell, settings, onStatusLedChange } = attach
    const applied = this.resolveAppliedOptions(attach)
    const recording = recordingOptionFor(applied.recording)

    const mainSensorUuid = applied.sensorUuids[0]!
    const packageSensorUuid = applied.sensorUuids[1]
    const packageSensorUuidLower = packageSensorUuid?.toLowerCase()
    const videoSensors: CameraVideoSensor[] = [
      {
        uuid: mainSensorUuid,
        dimensions: { width: 2688, height: 1512 },
        intent: api.hap.CameraSensorIntent.MAIN,
        audio: { bitrate: 24, source: 'tier' },
        tiers: MAIN_CAMERA_TIERS.map((tier): CameraVideoTier => ({
          id: tier.id,
          width: tier.width,
          height: tier.height,
          frameRate: tier.frameRate,
          bitrate: tier.bitrate,
          peakBitrate: tier.peakBitrate,
          quality: api.hap.CameraVideoQuality[tier.quality],
          use: recording === false
            ? 'view'
            : 'both',
        })),
      },
      ...(packageSensorUuid
        ? [
            {
              uuid: packageSensorUuid,
              dimensions: { width: 1600, height: 1200 },
              intent: api.hap.CameraSensorIntent.PACKAGE,
              audio: { bitrate: 24, source: 'tier' as const },
              tiers: PACKAGE_CAMERA_TIERS.map((tier): CameraVideoTier => ({
                id: tier.id,
                width: tier.width,
                height: tier.height,
                frameRate: tier.frameRate,
                bitrate: tier.bitrate,
                peakBitrate: tier.peakBitrate,
                quality: api.hap.CameraVideoQuality[tier.quality],
                use: 'view' as const,
              })),
            },
          ]
        : []),
    ]

    const entry: ManagedCameraEntry = {
      uuid: accessory.UUID,
      deviceId,
      label,
      packageSensorUuid: packageSensorUuidLower,
      controller: undefined as unknown as CameraController,
      activeProcesses: new Set(),
      activeTalkbacks: new Set(),
      problemSubscription,
      sourceState,
      appliedOptions: applied,
      onStatusLedChange,
      disposed: false,
      warnedMissingOpus: false,
    }

    const delegate: MultiTierStreamingDelegate = {
      tierDemandStarted: async (stream, signal) => {
        await this.handleTierDemand(entry, stream, signal, settings)
      },
    }

    // HAP-NodeJS 2.4 publishes the Speaker service strictly when `talkbackStarted`
    // exists on the delegate. Attach it ONLY when the camera has a speaker AND
    // talkback is enabled in plugin settings.
    if (applied.talkbackEnabled) {
      delegate.talkbackStarted = (talker: Talker): TalkbackSink | undefined => {
        if (this.shuttingDown || entry.disposed)
          return undefined
        const createTalkbackSession = this.options.client.createTalkbackSession
        if (!createTalkbackSession)
          return undefined
        const sink = new ModernTalkbackSink({
          deviceId: entry.deviceId,
          label: entry.label,
          ffmpegPath: this.options.caps.path,
          hasOpus: this.options.caps.hasOpus,
          createTalkbackSession: id => createTalkbackSession.call(this.options.client, id),
          log: this.options.log,
          spawn: this.options.spawn,
          onDispose: () => {
            entry.activeTalkbacks.delete(sink)
          },
        })
        entry.activeTalkbacks.add(sink)
        return talker.use(sink)
      }
    }

    const cameraCapabilities: CameraCapabilitiesOptions = {
      videoSensors,
      streaming: {
        delegate,
        ...(this.maxSessions !== undefined
          ? { maxSessions: this.maxSessions }
          : {}),
      },
      webrtc: this.webrtcMaxSessions !== undefined
        ? { maxSessions: this.webrtcMaxSessions }
        : {},
      recording,
      snapshot: (request: CameraSnapshotRequest, signal: AbortSignal) => {
        const isPackageSensor = packageSensorUuidLower !== undefined
          && request.sensorUUID.toLowerCase() === packageSensorUuidLower
        return this.snapshots.getSnapshot({
          deviceId,
          label: isPackageSensor
            ? `${entry.label} Package Lens`
            : entry.label,
          ...(isPackageSensor
            ? { channel: 'package' as const }
            : {}),
          width: request.width,
          height: request.height,
          keyframe: request.keyframe,
          signal,
        })
      },
      ...(this.options.strict
        ? { strict: true }
        : {}),
    }

    const motionService = accessory.getServiceById(sensorServiceType(api, 'motion'), 'motion')
    if (motionService) {
      ensureOptionalCharacteristic(motionService, api.hap.Characteristic.MotionEnabled)
      ensureOptionalCharacteristic(motionService, api.hap.Characteristic.ContributingSensors)
    }
    const ringService = isDoorbell
      ? accessory.getServiceById(sensorServiceType(api, 'ring'), 'ring')
      : undefined
    const sensors = motionService
      ? { motion: motionService }
      : (recording !== false && !ringService
          ? { motion: true }
          : undefined)
    entry.hasMotionSensor = sensors !== undefined

    const controller = ringService
      ? new api.hap.DoorbellController({
          cameraCapabilities,
          ...(sensors
            ? { sensors }
            : {}),
          externalDoorbellService: ringService,
        })
      : new api.hap.CameraController({
          cameraCapabilities,
          ...(sensors
            ? { sensors }
            : {}),
        })

    // Attach listeners and source state BEFORE configureController / replaceController.
    controller.on('operating-mode-change', (change: OperatingModeChange) => {
      if (entry.disposed || this.shuttingDown)
        return
      if (change.field !== 'operatingModeIndicator' || change.reason !== 'write')
        return
      const handler = entry.onStatusLedChange
      if (!handler)
        return
      Promise.resolve(handler(change.value)).catch((error: unknown) => {
        this.options.log.warn(`Could not sync status LED for "${entry.label}": ${errorMessage(error)}`)
      })
    })

    if (sourceState !== 'available')
      controller.updateSourceState(sourceState)

    entry.controller = controller
    return { controller, entry }
  }

  private subscribeProblems(accessoryUUID: string): Disposable | undefined {
    const onProblem = this.options.api.hap.onCameraProblem
    if (typeof onProblem !== 'function')
      return undefined
    return onProblem(accessoryUUID, (problem: CameraProblem) => {
      const label = this.entries.get(accessoryUUID)?.label ?? accessoryUUID
      const message = formatCameraProblem(label, problem)
      if (problem.level === 'error') {
        if (this.options.log.error)
          this.options.log.error(message)
        else
          this.options.log.warn(message)
      }
      else {
        this.options.log.warn(message)
      }
    })
  }

  private syncInitialStatusLed(accessory: PlatformAccessory, initialStatusLed: boolean | undefined): void {
    if (initialStatusLed === undefined)
      return
    const { Service: S, Characteristic: C } = this.options.api.hap
    const globalMode = accessory.getService(S.CameraGlobalOperatingMode)
    globalMode?.updateCharacteristic(C.CameraOperatingModeIndicator, initialStatusLed)
  }

  private stopEntryResources(entry: ManagedCameraEntry): boolean {
    for (const sink of [...entry.activeTalkbacks]) {
      try {
        sink[Symbol.dispose]()
      }
      catch (error) {
        this.options.log.warn(`Could not stop talkback for "${entry.label}": ${errorMessage(error)}`)
      }
    }
    entry.activeTalkbacks.clear()

    let allStopped = true
    for (const proc of [...entry.activeProcesses]) {
      this.stoppedByUs.add(proc)
      try {
        if (proc.stop()) {
          entry.activeProcesses.delete(proc)
        }
        else {
          allStopped = false
        }
      }
      catch (error) {
        allStopped = false
        this.options.log.warn(`Could not stop a tier stream for "${entry.label}": ${errorMessage(error)}`)
      }
    }
    return allStopped
  }

  dispose(uuid: string): void {
    const entry = this.entries.get(uuid)
    if (!entry)
      return
    entry.disposed = true
    const allStopped = this.stopEntryResources(entry)
    if (!allStopped) {
      this.options.log.warn(`One or more tier streams for "${entry.label}" could not be stopped and will be retried on shutdown.`)
      return
    }
    entry.problemSubscription?.[Symbol.dispose]()
    entry.problemSubscription = undefined
    this.entries.delete(uuid)
    this.snapshots.evict(entry.deviceId)
    this.codecCache.delete(entry.deviceId)
  }

  stopAll(): void {
    this.shuttingDown = true
    for (const controller of this.probeControllers)
      controller.abort()
    this.probeControllers.clear()
    for (const uuid of [
      ...this.entries.keys(),
    ]) {
      try {
        this.dispose(uuid)
      }
      catch (error) {
        this.options.log.warn(`Could not stop camera "${uuid}" cleanly during shutdown: ${errorMessage(error)}`)
      }
    }
    for (const proc of [...this.orphanedProcesses]) {
      this.stoppedByUs.add(proc)
      try {
        if (proc.stop())
          this.orphanedProcesses.delete(proc)
      }
      catch (error) {
        this.options.log.warn(`Could not stop an orphaned tier stream cleanly during shutdown: ${errorMessage(error)}`)
      }
    }
    this.snapshots.clear()
    this.codecCache.clear()
    this.codecInFlight.clear()
  }

  private async handleTierDemand(
    entry: ManagedCameraEntry,
    stream: TierStream,
    signal: AbortSignal,
    readSettings: () => ModernCameraSettings,
  ): Promise<void> {
    if (this.shuttingDown || entry.disposed)
      return
    signal.throwIfAborted()

    const isPackageSensor = entry.packageSensorUuid !== undefined
      && stream.tier.sensorUUID.toLowerCase() === entry.packageSensorUuid
    const settings = isPackageSensor
      ? undefined
      : readSettings()
    const tiers = isPackageSensor ? PACKAGE_CAMERA_TIERS : MAIN_CAMERA_TIERS
    const tierSpec = tiers.find(t => t.id === stream.tier.id) ?? tiers[0]!
    const substream: ChannelQuality = isPackageSensor
      ? 'package'
      : (settings && settings.quality !== 'auto'
          ? settings.quality
          : tierSpec.substream)

    const url = await this.options.urls.get(entry.deviceId, substream)
    signal.throwIfAborted()
    if (this.shuttingDown || entry.disposed)
      return

    let inputCodec: InputVideoCodec = 'h264'
    if (!isPackageSensor) {
      inputCodec = await this.detectInputCodec(entry.deviceId, url, signal)
      signal.throwIfAborted()
      if (this.shuttingDown || entry.disposed)
        return
    }

    const wantsAudio = !isPackageSensor && stream.tier.sound && settings?.audio === true
    let includeAudio = wantsAudio
    if (wantsAudio && !this.options.caps.hasOpus) {
      includeAudio = false
      if (!entry.warnedMissingOpus) {
        entry.warnedMissingOpus = true
        this.options.log.warn(`Audio is enabled for "${entry.label}" but ffmpeg at ${this.options.caps.path} does not support libopus. Streaming video only.`)
      }
    }

    const pinnedDifferentSubstream = !isPackageSensor && settings !== undefined && settings.quality !== 'auto' && settings.quality !== tierSpec.substream
    const args = buildModernFfmpegArgs({
      url,
      caps: this.options.caps,
      tier: stream.tier,
      inputCodec,
      includeAudio,
      forceTranscode: isPackageSensor,
      scaleToTier: isPackageSensor || pinnedDifferentSubstream,
    })

    const proc = new FfmpegProcess({
      path: this.options.caps.path,
      args,
      log: this.options.log,
      spawn: this.options.spawn,
      onStdout: chunk => stream.write(chunk),
      onExit: (failure) => {
        entry.activeProcesses.delete(proc)
        this.orphanedProcesses.delete(proc)
        if (this.shuttingDown || entry.disposed || this.stoppedByUs.has(proc))
          return
        this.options.urls.evict(entry.deviceId)
        stream.fail(failure ?? `The tier ${stream.tier.id} encoder for "${entry.label}" ended unexpectedly.`)
      },
    })

    entry.activeProcesses.add(proc)
    stream.defer(() => {
      this.stoppedByUs.add(proc)
      if (proc.stop())
        entry.activeProcesses.delete(proc)
    })

    try {
      proc.start()
    }
    catch (error) {
      this.stoppedByUs.add(proc)
      entry.activeProcesses.delete(proc)
      throw new Error(`Could not start ffmpeg for "${entry.label}": ${redactStreamUrls(errorMessage(error))}`)
    }

    if (!proc.running) {
      entry.activeProcesses.delete(proc)
      throw new Error(`ffmpeg for "${entry.label}" exited before streaming started.`)
    }
  }

  private detectInputCodec(deviceId: string, url: string, signal: AbortSignal): Promise<InputVideoCodec> {
    if (signal.aborted)
      return Promise.reject(abortError(signal, 'Codec detection aborted.'))

    const cached = this.codecCache.get(deviceId)
    if (cached !== undefined)
      return Promise.resolve(cached)

    let inFlight = this.codecInFlight.get(deviceId)
    if (!inFlight) {
      const probeController = new AbortController()
      this.probeControllers.add(probeController)
      inFlight = this.probeCodec(this.options.caps.path, url, probeController.signal)
        .then(
          (codec) => {
            if (!this.shuttingDown)
              this.codecCache.set(deviceId, codec)
            return codec
          },
          (error: unknown) => {
            if (!this.shuttingDown && !probeController.signal.aborted)
              this.options.urls.evict(deviceId)
            throw error
          },
        )
        .finally(() => {
          this.probeControllers.delete(probeController)
          if (this.codecInFlight.get(deviceId) === inFlight)
            this.codecInFlight.delete(deviceId)
        })
      inFlight.catch(() => {})
      this.codecInFlight.set(deviceId, inFlight)
    }

    return raceWithAbort(inFlight, signal, 'Codec detection aborted.')
  }
}

/**
 * Declares an iOS 27 characteristic as optional on a plugin-owned `MotionSensor`
 * before HAP-NodeJS 2.4's `CameraController` attaches it (`MotionEnabled` and
 * `ContributingSensors`), preventing `CHARACTERISTIC_WARNING` noise in
 * Homebridge logs on every camera startup.
 */
function ensureOptionalCharacteristic(service: Service, characteristic: unknown): void {
  if (typeof characteristic !== 'function' || typeof service.addOptionalCharacteristic !== 'function')
    return
  const ctor = characteristic as Parameters<Service['addOptionalCharacteristic']>[0] & { UUID?: string }
  if (typeof service.testCharacteristic === 'function' && service.testCharacteristic(ctor as never))
    return
  if (ctor.UUID && Array.isArray(service.optionalCharacteristics) && service.optionalCharacteristics.some(c => c.UUID === ctor.UUID))
    return
  service.addOptionalCharacteristic(ctor)
}
