import type { CameraSourceState } from '@homebridge/hap-nodejs'
import type { API, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig } from 'homebridge'
import type { FSWatcher } from 'node:fs'
import type { z } from 'zod'
import type { BridgedAccessory } from './accessories/accessory-helpers.js'
import type { SensorChange } from './accessories/event-pipeline.js'
import type { ProbeVideoCodecFn } from './accessories/modern-camera.js'
import type { ProtectPluginConfig } from './config.js'
import type { ConsoleCert } from './protect/cert.js'
import type { FfmpegCapabilities, SpawnFn } from './protect/ffmpeg.js'
import type { CachedAccessory, DiscoveredDevice } from './reconciler.js'
import { readFileSync, realpathSync, watch } from 'node:fs'
import { basename, dirname } from 'node:path'
import { safeText } from './accessories/accessory-helpers.js'
import { applyChange, CameraAccessory, clearTrackedSensors, isUnderstood } from './accessories/camera.js'
import { ChimeAccessory } from './accessories/chime.js'
import { EventPipeline } from './accessories/event-pipeline.js'
import { LightAccessory } from './accessories/light.js'
import { ModernCameraHost } from './accessories/modern-camera.js'
import { configSchema, parseConfig, settingsFor } from './config.js'
import { ProtectClient } from './protect/client.js'
import { errorMessage, ProtectAuthError } from './protect/errors.js'
import { ProtectEvents } from './protect/events.js'
import { probeFfmpeg } from './protect/ffmpeg.js'
import {
  cameraPartialWithReferenceSchema,
  chimePartialWithReferenceSchema,
  lightPartialWithReferenceSchema,
  sensorPartialWithReferenceSchema,
  viewerPartialWithReferenceSchema,
} from './protect/schemas.js'
import { StreamUrls } from './protect/stream.js'
import { ConsoleTrust } from './protect/trust.js'
import { deviceLabelFor, InventoryReconciler } from './reconciler.js'
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js'

export { safeText } from './accessories/accessory-helpers.js'
export type { DiscoveredDevice } from './reconciler.js'

export interface ConfigWatcherHandle {
  close: () => void
}

/**
 * Optional collaborator seams injected at construction (primarily for tests),
 * replacing post-construction property mutation on `UniFiProtectPlatform`.
 */
export interface PlatformDependencies {
  readConsoleCert?: (host: string) => Promise<ConsoleCert>
  storeConsoleCert?: (configPath: string, host: string, pem: string) => void
  createClient?: (options: { config: ProtectPluginConfig, log: Logging, trust: ConsoleTrust }) => ProtectClient
  createEvents?: (options: { config: ProtectPluginConfig, log: Logging, trust: ConsoleTrust }) => ProtectEvents
  createStreamUrls?: (client: ProtectClient) => StreamUrls
  probeFfmpeg?: typeof probeFfmpeg
  probeVideoCodec?: ProbeVideoCodecFn
  spawnFfmpeg?: SpawnFn
  confirmRemovalAfterMs?: number
  now?: () => number
  watchConfig?: (configPath: string, onChange: () => void) => ConfigWatcherHandle | undefined
  configReloadDebounceMs?: number
}

function formatZodIssues(issues: readonly { path: readonly PropertyKey[], message: string }[]): string {
  return issues.map(i => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')
}

function sourceStateForDevice(state: unknown): CameraSourceState {
  if (state === 'DISCONNECTED')
    return 'away'
  if (state === 'CONNECTING')
    return 'recovering'
  return 'available'
}

function worstSourceState(consoleState: CameraSourceState, cameraState: CameraSourceState): CameraSourceState {
  if (consoleState === 'away' || cameraState === 'away')
    return 'away'
  if (consoleState === 'recovering' || cameraState === 'recovering')
    return 'recovering'
  return 'available'
}

/**
 * Selects the schema for a `deviceUpdate` frame by its `modelKey`. Each
 * `...PartialWithReferenceSchema` requires only `id` and `modelKey` and marks
 * every other field optional — matching real live deltas such as LED toggles.
 */
const deviceSchemas = new Map<string, z.ZodType<{ id: string }>>([
  ['camera', cameraPartialWithReferenceSchema],
  ['light', lightPartialWithReferenceSchema],
  ['sensor', sensorPartialWithReferenceSchema],
  ['chime', chimePartialWithReferenceSchema],
  ['viewer', viewerPartialWithReferenceSchema],
])

/** Floor and ceiling for the discovery retry backoff. */
const RETRY_MIN_MS = 15_000
const RETRY_MAX_MS = 300_000
/** Delay before reloading `config.json` after a filesystem change event. */
const CONFIG_RELOAD_DEBOUNCE_MS = 250

/**
 * Watches `config.json`'s parent directory so atomic save-and-rename edits by
 * Homebridge or `storeConsoleCert` keep firing without losing the inode.
 */
export function watchConfigFile(
  configPath: string,
  onChange: () => void,
  log: Logging,
  watchFn: typeof watch = watch,
): ConfigWatcherHandle | undefined {
  let target = configPath
  try {
    target = realpathSync(configPath)
  }
  catch {
    // Symlink resolution may fail if config.json has not been created yet.
  }
  const dir = dirname(target)
  const file = basename(target)
  let watcher: FSWatcher
  try {
    watcher = watchFn(dir, { persistent: false }, (_eventType, filename) => {
      if (!filename || filename === file)
        onChange()
    })
  }
  catch (error) {
    log.debug(`Could not watch "${configPath}" for live configuration reloads: ${errorMessage(error)}`)
    return undefined
  }
  watcher.on('error', (error: Error) => {
    log.debug(`Configuration watcher stopped for "${configPath}": ${errorMessage(error)}`)
  })
  watcher.unref?.()
  return {
    close: () => watcher.close(),
  }
}

/**
 * Wraps a Homebridge logger so every Console-supplied string reaching the log
 * is sanitised on the way out without inspecting arbitrary objects.
 */
export function sanitizingLog(log: Logging): Logging {
  const clean = (value: unknown): unknown => (typeof value === 'string'
    ? safeText(value)
    : value)
  const wrapped = ((message: string, ...params: unknown[]) => log(safeText(message), ...params.map(clean))) as Logging
  wrapped.prefix = log.prefix
  wrapped.info = (message, ...params) => log.info(safeText(message), ...params.map(clean))
  wrapped.success = (message, ...params) => log.success(safeText(message), ...params.map(clean))
  wrapped.warn = (message, ...params) => log.warn(safeText(message), ...params.map(clean))
  wrapped.error = (message, ...params) => log.error(safeText(message), ...params.map(clean))
  wrapped.debug = (message, ...params) => log.debug(safeText(message), ...params.map(clean))
  wrapped.log = (level, message, ...params) => log.log(level, safeText(message), ...params.map(clean))
  return wrapped
}

export class UniFiProtectPlatform implements DynamicPlatformPlugin {
  readonly accessories = new Map<string, PlatformAccessory>()
  private readonly log: Logging
  private readonly deps: PlatformDependencies
  private config?: ProtectPluginConfig
  private readonly trust?: ConsoleTrust
  private readonly reconciler?: InventoryReconciler
  private readonly client?: ProtectClient
  private readonly events?: ProtectEvents

  private authFailed = false
  private caps?: FfmpegCapabilities
  private urls?: StreamUrls
  private cameras?: ModernCameraHost
  private configWatcher?: ConfigWatcherHandle
  private configReloadTimer?: ReturnType<typeof setTimeout>
  /** Console-wide reachability combined with per-camera `device.state` for `updateSourceState`. */
  private consoleSourceState: CameraSourceState = 'available'
  private readonly cameraSourceStates = new Map<string, CameraSourceState>()
  /** Latched: the probe runs once for the platform, not per discovery or camera. */
  private probed = false
  private eventsStarted = false
  private busWired = false
  private inFlight?: Promise<void>
  private pending = false
  private retryTimer?: ReturnType<typeof setTimeout>
  private retryDelayMs = RETRY_MIN_MS
  private retryDriven = false
  private stopped = false

  private readonly eventPipeline = new EventPipeline({
    isTrackedDevice: deviceId => this.accessories.has(this.api.hap.uuid.generate(deviceId)),
    onChanges: changes => this.applyChanges(changes),
    onError: error => this.log.warn(`Could not apply a sensor change: ${errorMessage(error)}`),
  })

  private readonly bridgedAccessories = new Map<string, BridgedAccessory>()
  private readonly accessoryWriter = {
    patchCamera: (id: string, patch: Record<string, unknown>) => this.client!.patchCamera(id, patch),
    patchLight: (id: string, patch: Record<string, unknown>) => this.client!.patchLight(id, patch),
    patchChime: (id: string, patch: Record<string, unknown>) => this.client!.patchChime(id, patch),
  }

  constructor(
    log: Logging,
    rawConfig: PlatformConfig,
    private readonly api: API,
    deps: PlatformDependencies = {},
  ) {
    this.log = sanitizingLog(log)
    this.deps = deps

    if (this.api.isHapEnabled?.() === false || this.api.isHapExternalsOnly?.() === true) {
      this.log.warn('HAP bridging is unavailable on this Homebridge instance (HAP is disabled or externalsOnly). Skipping UniFi Protect startup.')
      return
    }
    const parsed = parseConfig(rawConfig)
    if (!parsed.success) {
      const detail = formatZodIssues(parsed.error.issues)
      this.log.error(`Configuration is invalid, the platform will not start. ${detail}`)
      return
    }
    this.config = parsed.data

    this.trust = new ConsoleTrust({
      host: this.config.host,
      storedCert: this.config.consoleCert,
      log: this.log,
      getConfigPath: () => this.api.user?.configPath?.(),
      readCert: deps.readConsoleCert,
      storeCert: deps.storeConsoleCert,
    })

    this.reconciler = new InventoryReconciler({
      uuidFor: id => this.api.hap.uuid.generate(id),
      isExposed: id => settingsFor(this.config!, id).expose,
      confirmRemovalAfterMs: deps.confirmRemovalAfterMs,
      now: deps.now,
    })

    const sharedTransport = {
      host: this.config.host,
      apiKey: this.config.apiKey,
      log: this.log,
      trust: this.trust,
    }
    this.client = deps.createClient
      ? deps.createClient({ config: this.config, log: this.log, trust: this.trust })
      : new ProtectClient(sharedTransport)
    this.events = deps.createEvents
      ? deps.createEvents({ config: this.config, log: this.log, trust: this.trust })
      : new ProtectEvents(sharedTransport)

    this.api.on('didFinishLaunching', () => this.discoverSafely())
    this.api.on('shutdown', () => this.shutdown())
    this.startConfigWatcher()
  }

  /** Homebridge replays cached Bridged Accessories here on startup, before discovery. */
  configureAccessory(accessory: PlatformAccessory): void {
    this.accessories.set(accessory.UUID, accessory)
    if ((accessory.context?.device as { modelKey?: unknown } | undefined)?.modelKey === 'camera') {
      try {
        clearTrackedSensors(this.api, accessory)
      }
      catch (error) {
        this.log.warn(`Could not clear cached sensor state on "${accessory.displayName}": ${errorMessage(error)}`)
      }
    }
  }

  /**
   * Coalesces concurrent discovery requests onto one in-flight run and queues
   * at most one trailing pass so mid-run resyncs are never lost.
   */
  discover(): Promise<void> {
    if (this.inFlight) {
      this.pending = true
      return this.inFlight
    }
    let trailing = false
    this.inFlight = this.runDiscovery().finally(() => {
      this.inFlight = undefined
      trailing = this.pending
      this.pending = false
    })
    return this.inFlight.then(() => (trailing
      ? this.discover()
      : undefined))
  }

  /**
   * Reloads mutable live settings (`defaults`, `devices`, `maxStreams`) from
   * Homebridge's `config.json` while preserving immutable startup fields
   * (`host`, `apiKey`, `ffmpegPath`, `consoleCert`). When `resyncCameras` is
   * enabled (the default for live file-watch reloads), attached cameras are
   * re-synced immediately so Homebridge 2.6 `replaceController` applies changes
   * without restarting.
   */
  reloadConfig(options: { resyncCameras?: boolean } = {}): boolean {
    if (!this.config || this.stopped)
      return false
    const configPath = this.api.user?.configPath?.()
    if (!configPath)
      return false

    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(configPath, 'utf8'))
    }
    catch (error) {
      this.log.debug(`Could not read "${configPath}" for live configuration reload: ${errorMessage(error)}`)
      return false
    }

    const platforms = (raw as { platforms?: unknown })?.platforms
    if (!Array.isArray(platforms))
      return false
    const ours = platforms.filter((block): block is Record<string, unknown> =>
      typeof block === 'object' && block !== null && (block as { platform?: unknown }).platform === PLATFORM_NAME)
    const block = ours.find(candidate => candidate.host === this.config!.host)
      ?? (ours.length === 1
        ? ours[0]
        : undefined)
    if (!block)
      return false

    const parsed = configSchema.safeParse(block)
    if (!parsed.success) {
      const detail = formatZodIssues(parsed.error.issues)
      this.log.warn(`Ignoring invalid configuration in "${configPath}" during live reload: ${detail}`)
      return false
    }

    // Preserve immutable startup fields; apply mutable live settings.
    this.config = {
      ...parsed.data,
      host: this.config.host,
      apiKey: this.config.apiKey,
      ffmpegPath: this.config.ffmpegPath,
      consoleCert: this.config.consoleCert,
    }
    this.cameras?.setMaxSessions(this.config.maxStreams)

    if (options.resyncCameras !== false) {
      for (const accessory of this.accessories.values()) {
        const device = accessory.context?.device as DiscoveredDevice | undefined
        if (device?.modelKey === 'camera' && typeof device.id === 'string' && device.id !== '')
          this.attachStreaming(accessory, device)
      }
    }
    return true
  }

  private startConfigWatcher(): void {
    const configPath = this.api.user?.configPath?.()
    if (!configPath)
      return
    const watchFn = this.deps.watchConfig
      ?? ((path: string, onChange: () => void) => watchConfigFile(path, onChange, this.log))
    try {
      this.configWatcher = watchFn(configPath, () => this.scheduleConfigReload())
    }
    catch (error) {
      this.log.debug(`Could not start configuration watcher for "${configPath}": ${errorMessage(error)}`)
    }
  }

  private scheduleConfigReload(): void {
    if (this.stopped)
      return
    clearTimeout(this.configReloadTimer)
    const delayMs = this.deps.configReloadDebounceMs ?? CONFIG_RELOAD_DEBOUNCE_MS
    this.configReloadTimer = setTimeout(() => {
      this.configReloadTimer = undefined
      this.reloadConfig()
    }, delayMs)
    this.configReloadTimer.unref?.()
  }

  private shutdown(): void {
    this.stopped = true
    clearTimeout(this.retryTimer)
    clearTimeout(this.configReloadTimer)
    this.configReloadTimer = undefined
    try {
      this.configWatcher?.close()
    }
    catch (error) {
      this.log.debug(`Could not close configuration watcher cleanly during shutdown: ${errorMessage(error)}`)
    }
    this.configWatcher = undefined
    try {
      this.cameras?.stopAll()
    }
    catch (error) {
      this.log.warn(`Could not stop modern camera streams cleanly during shutdown: ${errorMessage(error)}`)
    }
    this.urls?.clear()
    for (const bridged of this.bridgedAccessories.values())
      bridged.dispose?.()
    this.bridgedAccessories.clear()
    this.cameraSourceStates.clear()
    this.events?.stop()
    this.eventPipeline.stop()
  }

  private discoverSafely(): void {
    this.discover().catch((error: unknown) => {
      this.log.error(`Discovery failed unexpectedly: ${errorMessage(error)}`)
      this.scheduleRetry()
    })
  }

  private async runDiscovery(): Promise<void> {
    if (!this.config || !this.trust || !this.client || this.authFailed || this.stopped)
      return

    if (!this.probed) {
      this.probed = true
      await this.prepareStreaming()
    }
    if (this.stopped)
      return

    const trustResult = await this.trust.ensureTrusted(() => !this.stopped)
    if (trustResult === 'unavailable') {
      this.setConsoleSourceState('away')
      this.scheduleRetry()
      return
    }
    if (trustResult !== 'trusted') {
      if (trustResult === 'mismatch')
        this.setConsoleSourceState('away')
      return
    }

    const retryDriven = this.retryDriven
    this.retryDriven = false

    let devices: DiscoveredDevice[]
    try {
      const info = await this.client.getMetaInfo()
      this.log.info(`Connected to UniFi Protect ${safeText(String(info.applicationVersion))} at ${this.config.host}.`)
      devices = await this.fetchInventory()
    }
    catch (error) {
      this.setConsoleSourceState('away')
      if (error instanceof ProtectAuthError) {
        this.authFailed = true
        this.log.error('Protect rejected the API key. Regenerate it in UniFi Site Manager → Integrations, then restart Homebridge.')
        return
      }
      this.log.warn(`Could not reach the Protect console, keeping existing accessories. ${errorMessage(error)}`)
      this.scheduleRetry()
      return
    }

    if (this.stopped)
      return

    if (!retryDriven)
      this.retryDelayMs = RETRY_MIN_MS
    this.reconcile(devices)
    this.startEvents()
  }

  private scheduleRetry(): void {
    if (this.retryTimer || this.stopped)
      return
    const delay = this.retryDelayMs
    this.retryDelayMs = Math.min(delay * 2, RETRY_MAX_MS)
    this.log.info(`Retrying discovery in ${Math.round(delay / 1000)}s.`)
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined
      this.retryDriven = true
      this.discoverSafely()
    }, delay)
    this.retryTimer.unref?.()
  }

  private async fetchInventory(): Promise<DiscoveredDevice[]> {
    const client = this.client!
    const [cameras, lights, sensors, chimes, viewers] = await Promise.all([
      client.getCameras(),
      client.getLights(),
      client.getSensors(),
      client.getChimes(),
      client.getViewers(),
    ])
    this.log.info(`The console reports ${cameras.length} camera(s), ${lights.length} light(s), ${sensors.length} sensor(s), ${chimes.length} chime(s), ${viewers.length} viewer(s).`)
    return [
      ...cameras,
      ...lights,
      ...sensors,
      ...chimes,
      ...viewers,
    ] as DiscoveredDevice[]
  }

  private async prepareStreaming(): Promise<void> {
    const probe = this.deps.probeFfmpeg ?? probeFfmpeg
    try {
      this.caps = await probe({ log: this.log, configuredPath: this.config!.ffmpegPath })
      this.urls = this.deps.createStreamUrls
        ? this.deps.createStreamUrls(this.client!)
        : new StreamUrls(this.client!)
      this.cameras = new ModernCameraHost({
        api: this.api,
        log: this.log,
        client: this.client!,
        urls: this.urls,
        caps: this.caps,
        probeVideoCodec: this.deps.probeVideoCodec,
        spawn: this.deps.spawnFfmpeg,
        ...(this.config!.maxStreams !== undefined
          ? {
              maxSessions: this.config!.maxStreams,
              webrtcMaxSessions: this.config!.maxStreams,
            }
          : {}),
      })
    }
    catch (error) {
      this.log.warn(`No usable ffmpeg, so live view and snapshots are disabled. Sensors, switches and the doorbell keep working. ${errorMessage(error)}`)
    }
  }

  private reconcile(devices: DiscoveredDevice[]): void {
    this.reloadConfig({ resyncCameras: false })
    const existing = new Map<string, CachedAccessory>()
    for (const [uuid, accessory] of this.accessories) {
      const deviceId = (accessory.context.device as { id?: unknown } | undefined)?.id
      existing.set(uuid, {
        uuid,
        displayName: accessory.displayName,
        deviceId: typeof deviceId === 'string'
          ? deviceId
          : undefined,
      })
    }

    const plan = this.reconciler!.reconcile(devices, existing)

    for (let i = 0; i < plan.skippedWithoutId; i++)
      this.log.warn('Skipping a device the console returned without an id.')

    for (const item of plan.register) {
      // eslint-disable-next-line new-cap -- Homebridge exposes the constructor lowercased.
      const accessory = new this.api.platformAccessory(item.label, item.uuid)
      accessory.context.device = item.device
      // Bridged, always — never published as an external accessory.
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory])
      this.accessories.set(item.uuid, accessory)
      this.log.info(`Added ${item.device.modelKey} "${item.label}".`)
      this.syncBridgedAccessory(accessory, item.device)
    }

    for (const item of plan.sync) {
      const accessory = this.accessories.get(item.uuid)!
      accessory.context.device = item.device
      if (item.renamed) {
        accessory.displayName = item.label
        this.api.updatePlatformAccessories([accessory])
        this.log.info(`Renamed ${item.device.id} to "${item.label}".`)
      }
      this.syncBridgedAccessory(accessory, item.device)
    }

    if (plan.preservedAllDueToEmptyInventory) {
      this.log.warn(`The console reported no usable devices while ${this.accessories.size} accessory/ies are cached. Keeping them — remove any genuinely stale accessory by hand.`)
      return
    }

    this.setConsoleSourceState('available')

    for (const item of plan.deferred) {
      if (item.newlyDeferred)
        this.log.info(`"${item.displayName}" is missing from the console inventory. Keeping it until a later discovery agrees.`)
    }

    for (const item of plan.unregister)
      this.unregisterBridgedAccessory(this.accessories.get(item.uuid)!, item.evictDeviceId)
  }

  private syncBridgedAccessory(accessory: PlatformAccessory, device: DiscoveredDevice): void {
    this.getOrCreateBridgedAccessory(accessory, device.modelKey)
      ?.sync(device as unknown as Record<string, unknown>)
    if (device.modelKey === 'camera')
      this.attachStreaming(accessory, device)
  }

  private unregisterBridgedAccessory(accessory: PlatformAccessory, evictDeviceId?: string): void {
    const uuid = accessory.UUID
    try {
      this.cameras?.dispose(uuid)
    }
    catch (error) {
      this.log.warn(`Could not stop camera streams for "${accessory.displayName}" while removing it: ${errorMessage(error)}`)
    }
    if (evictDeviceId)
      this.urls?.evict(evictDeviceId)
    this.bridgedAccessories.get(uuid)?.dispose?.()
    this.bridgedAccessories.delete(uuid)
    this.cameraSourceStates.delete(uuid)
    this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory])
    this.accessories.delete(uuid)
    this.log.info(`Removed "${accessory.displayName}".`)
  }

  private getOrCreateBridgedAccessory(accessory: PlatformAccessory, modelKey: string): BridgedAccessory | undefined {
    const existing = this.bridgedAccessories.get(accessory.UUID)
    if (existing)
      return existing
    const common = {
      api: this.api,
      log: this.log,
      accessory,
      writer: this.accessoryWriter,
    }
    const created: BridgedAccessory | undefined = modelKey === 'camera'
      ? new CameraAccessory(common)
      : modelKey === 'light'
        ? new LightAccessory(common)
        : modelKey === 'chime'
          ? new ChimeAccessory(common)
          : undefined
    if (created)
      this.bridgedAccessories.set(accessory.UUID, created)
    return created
  }

  /**
   * Gives a camera accessory its modern iOS 27 `CameraController` or
   * `DoorbellController`, or replaces it live via `replaceController` when
   * mutable camera options change. When a doorbell reports `hasPackageCamera`
   * and the user enabled `packageCamera`, the Package Lens is published
   * natively as a secondary view-only `PACKAGE` video sensor on the same
   * controller.
   */
  private attachStreaming(accessory: PlatformAccessory, device: DiscoveredDevice): void {
    if (!this.cameras || this.stopped)
      return

    const label = accessory.displayName
    const cameraState = sourceStateForDevice(device.state)
    this.cameraSourceStates.set(accessory.UUID, cameraState)
    const effectiveState = worstSourceState(this.consoleSourceState, cameraState)

    // Never replace a running camera controller from a degraded payload whose
    // `featureFlags` may be missing — doing so would strip Doorbell / Speaker
    // services just like an unguarded sensor diff would strip sensors.
    if (this.cameras.has(accessory.UUID) && !isUnderstood(device as unknown as Record<string, unknown>)) {
      if (device.state !== undefined)
        this.cameras.updateSourceState(accessory.UUID, effectiveState)
      return
    }

    const hasSpeaker = device.featureFlags?.hasSpeaker === true
    const isDoorbell = hasSpeaker
    const packageLens = device.hasPackageCamera === true && settingsFor(this.config!, device.id).packageCamera
    const bridged = this.bridgedAccessories.get(accessory.UUID)
    const cameraAccessory = bridged instanceof CameraAccessory
      ? bridged
      : undefined

    try {
      this.cameras.syncCamera({
        accessory,
        deviceId: device.id,
        label,
        isDoorbell,
        hasSpeaker,
        packageLens,
        initialSourceState: effectiveState,
        initialStatusLed: cameraAccessory?.statusLedEnabled,
        onStatusLedChange: cameraAccessory
          ? on => cameraAccessory.setStatusLed(on)
          : undefined,
        settings: () => {
          const settings = settingsFor(this.config!, device.id)
          return {
            quality: settings.quality,
            audio: settings.audio,
            recording: settings.recording,
            talkback: settings.talkback,
          }
        },
      })
      this.cameras.updateSourceState(accessory.UUID, effectiveState)
    }
    catch (error) {
      this.log.warn(`Could not enable live view for "${label}": ${errorMessage(error)}`)
    }
  }

  private setConsoleSourceState(state: CameraSourceState): void {
    this.consoleSourceState = state
    if (!this.cameras)
      return
    for (const [uuid, cameraState] of this.cameraSourceStates)
      this.cameras.updateSourceState(uuid, worstSourceState(state, cameraState))
  }

  private updateCameraSourceState(uuid: string, device: DiscoveredDevice): void {
    const cameraState = sourceStateForDevice(device.state)
    this.cameraSourceStates.set(uuid, cameraState)
    this.cameras?.updateSourceState(uuid, worstSourceState(this.consoleSourceState, cameraState))
  }

  private startEvents(): void {
    const events = this.events!
    if (this.eventsStarted)
      return
    this.eventsStarted = true

    if (!this.busWired) {
      this.busWired = true
      events.on('resyncRequired', () => {
        this.eventPipeline.clearAll()
        this.discoverSafely()
      })
      events.on('disconnected', () => {
        if (this.consoleSourceState === 'available')
          this.setConsoleSourceState('recovering')
      })
      events.on('deviceUpdate', (frame: unknown) => this.applyDeviceUpdate(frame))
      events.on('protectEvent', (frame: unknown) => this.eventPipeline.ingest(frame))
      events.on('authFailed', () => {
        this.setConsoleSourceState('away')
        this.log.error('The Protect console rejected the API key on the event subscriptions. HomeKit will not see live changes until they reconnect.')
        this.eventsStarted = false
        this.scheduleRetry()
      })
    }
    events.start()
  }

  private applyChanges(changes: readonly SensorChange[]): void {
    for (const change of changes) {
      const uuid = this.api.hap.uuid.generate(change.deviceId)
      const accessory = this.accessories.get(uuid)
      if (!accessory)
        continue
      if (change.subtype === 'motion' && this.cameras?.updateMotionDetected(uuid, change.active)) {
        this.logSensorChange(accessory.displayName, change)
        continue
      }
      applyChange(this.api, accessory, change)
      this.logSensorChange(accessory.displayName, change)
    }
  }

  private logSensorChange(label: string, change: SensorChange): void {
    if (change.subtype === 'motion' && change.active)
      this.log.info(`Motion detected on "${label}".`)
    else
      this.log.debug(`Sensor "${change.subtype}" on "${label}" is now ${change.active ? 'active' : 'clear'}.`)
  }

  /** Frames arrive unvalidated. Nothing in here may throw back into the socket. */
  private applyDeviceUpdate(frame: unknown): void {
    if (this.stopped)
      return
    const type = (frame as { type?: unknown })?.type
    if (type !== 'update' && type !== 'add' && type !== 'remove') {
      this.log.debug('Ignoring a device frame with a missing or unknown operation.')
      return
    }
    const item = (frame as { item?: unknown })?.item
    if (type === 'add' || type === 'remove' || Array.isArray((item as { id?: unknown })?.id)) {
      this.discoverSafely()
      return
    }
    const modelKey = (item as { modelKey?: unknown })?.modelKey
    if (typeof modelKey !== 'string')
      return

    const schema = deviceSchemas.get(modelKey)
    if (!schema)
      return

    const parsed = schema.safeParse(item)
    if (!parsed.success) {
      this.log.debug(`Ignoring a malformed ${modelKey} update frame.`)
      return
    }

    const update = parsed.data as Partial<DiscoveredDevice> & { id: string }

    const accessory = this.accessories.get(this.api.hap.uuid.generate(update.id))
    if (!accessory)
      return

    const merged = Object.assign({}, accessory.context.device as DiscoveredDevice, update)
    accessory.context.device = merged
    const label = deviceLabelFor(merged)
    if (accessory.displayName !== label) {
      accessory.displayName = label
      this.api.updatePlatformAccessories([accessory])
      this.log.info(`Renamed ${merged.id} to "${label}".`)
    }

    const bridged = this.getOrCreateBridgedAccessory(accessory, modelKey)
    if (bridged) {
      try {
        bridged.sync(merged as unknown as Record<string, unknown>)
      }
      catch (error) {
        this.log.warn(`Could not rebuild services for "${label}": ${errorMessage(error)}`)
      }
    }
    if (modelKey === 'camera') {
      this.updateCameraSourceState(accessory.UUID, merged)
      this.attachStreaming(accessory, merged)
    }
  }
}
