import type { API, Logging, PlatformAccessory, Service } from 'homebridge'
import type { BridgedAccessory } from './accessory-helpers.js'
import { setImmediate } from 'node:timers'
import { errorMessage } from '../protect/errors.js'
import {
  deviceLabel,
  isRecord,
  syncAccessoryInfo,
  updateAccessoryDeviceContext,
} from './accessory-helpers.js'
import { writeFailure } from './write-failure.js'
import { WriteGrace } from './write-grace.js'

/**
 * Protect write adapter for a Protect Chime. `ChimeAccessory` preserves every
 * existing ring field (`cameraId`, `ringtoneId`, `repeatTimes`) and updates
 * only `volume`.
 */
export interface ChimeWriteAdapter {
  patchChime: (id: string, patch: Record<string, unknown>) => Promise<unknown>
}

export interface ChimeAccessoryOptions {
  api: API
  log: Logging
  accessory: PlatformAccessory
  writer: ChimeWriteAdapter
  now?: () => number
}

/** Stable subtype for the chime's volume Lightbulb. */
const VOLUME_SUBTYPE = 'chime-volume'

/** HomeKit has no chime accessory; a Lightbulb turns to full when switched on. */
const FULL_VOLUME = 100

/**
 * HAP gives a set handler 9 s; a write has 7 s once it reaches the Console
 * (WRITE_POLICY in client.ts). A write that waited longer than the difference
 * behind a slow one cannot answer in time, so it fails fast instead.
 */
const QUEUED_WRITE_BUDGET_MS = 2_000

/** On and Brightness writes collected within one tick, settled by one update. */
interface PendingWrite {
  on?: boolean
  brightness?: number
  /** One per set handler; `createdAt` is `now()` when it was called. */
  waiters: { createdAt: number, resolve: () => void, reject: (error: unknown) => void }[]
}

/** Folds a later batch into an earlier one: the later intent wins. */
function merge(into: PendingWrite, from: PendingWrite): void {
  if (from.on === false) {
    // Off silences, whatever volume was queued before it.
    into.on = false
    delete into.brightness
  }
  else if (from.brightness !== undefined) {
    // A later volume is a request to hear the chime at that volume, so it
    // cancels an earlier Off. A same-tick Off and volume stay in one batch.
    if (from.on === undefined)
      delete into.on
    else
      into.on = from.on
    into.brightness = from.brightness
  }
  else {
    // A bare On after Off or 0 % means "turn it back on": restore the last
    // audible level, not the queued silence. After a real volume, keep it.
    if (into.on === false || into.brightness === 0)
      delete into.brightness
    into.on = true
  }
  into.waiters.push(...from.waiters)
}

function buildRingSettings(device: Record<string, unknown>, volume: number): Record<string, unknown>[] {
  const rings = Array.isArray(device.ringSettings)
    ? device.ringSettings.filter(isRecord)
    : []
  return rings.map(ring => ({ ...ring, volume }))
}

function applyChimeOverlay(device: Record<string, unknown>, recent: { volume: number }): Record<string, unknown> {
  if (!Array.isArray(device.ringSettings))
    return device
  const ringSettings = device.ringSettings.map(ring => (isRecord(ring)
    ? { ...ring, volume: recent.volume }
    : ring))
  return { ...device, ringSettings }
}

/**
 * The chime's loudness as a single 0-100 value: the maximum across every paired
 * doorbell's ring setting, so the tile reads on whenever any doorbell is
 * audible. Absent or malformed ring settings read as silent.
 */
export function chimeVolume(device: Record<string, unknown>): number {
  const rings = Array.isArray(device.ringSettings)
    ? device.ringSettings
    : []
  let volume = 0
  for (const ring of rings) {
    const value = isRecord(ring)
      ? ring.volume
      : undefined
    if (typeof value === 'number' && value > volume)
      volume = value
  }
  return Math.min(FULL_VOLUME, Math.max(0, Math.round(volume)))
}

/**
 * Whether the payload carries the ring settings this module reads. `chimeSchema`
 * makes `ringSettings` required, but `ProtectClient.validate` returns the raw
 * payload when validation fails, so never write SerialNumber from a degraded one.
 */
export function isUnderstoodChime(device: Record<string, unknown>): boolean {
  return Array.isArray(device.ringSettings)
}

/**
 * Stateful Bridged Accessory module for a UniFi Protect chime exposed as a
 * HomeKit Lightbulb whose brightness controls ring volume. Holds all write
 * coalescing, serialization, last-audible memory, and ten-second Write Grace
 * as instance state (zero module-level WeakMap/WeakSet globals).
 */
export class ChimeAccessory implements BridgedAccessory {
  private readonly api: API
  private readonly log: Logging
  private readonly accessory: PlatformAccessory
  private readonly writer: ChimeWriteAdapter
  private readonly now: () => number
  private readonly grace: WriteGrace<{ volume: number }>

  private device: Record<string, unknown> = {}
  private label = 'Chime'
  private bulbService?: Service
  private lastAudible?: number
  private pendingWrite?: PendingWrite
  private inFlight = false
  private queuedWrite?: PendingWrite
  private shownVolume?: number
  private consoleRevision = 0
  private disposed = false

  constructor(options: ChimeAccessoryOptions) {
    this.api = options.api
    this.log = options.log
    this.accessory = options.accessory
    this.writer = options.writer
    this.now = options.now ?? (() => performance.now())
    this.grace = new WriteGrace<{ volume: number }>({ now: this.now })
  }

  sync(device: Record<string, unknown>): void {
    const { Characteristic: C, Service: S } = this.api.hap
    const effective = this.grace.apply(device, applyChimeOverlay)
    this.device = effective
    updateAccessoryDeviceContext(this.accessory, effective)
    this.label = deviceLabel(effective, 'Chime')

    syncAccessoryInfo(this.api, this.accessory, effective, isUnderstoodChime(effective), { defaultModel: 'chime' })

    let bulb = this.accessory.getServiceById(S.Lightbulb, VOLUME_SUBTYPE)
    if (!bulb) {
      // Written once at creation so user renames in Home.app survive later discoveries.
      bulb = this.accessory.addService(S.Lightbulb, `${this.label} Volume`, VOLUME_SUBTYPE)
      this.log.debug(`Added chime volume service to "${this.label}".`)
    }

    const volume = chimeVolume(effective)
    // Only a CHANGED volume is news. An unrelated device update or a discovery
    // that read the Console before a write landed repeats the old volume and
    // must not make an in-flight write look superseded.
    if (this.shownVolume !== volume) {
      this.consoleRevision++
      this.shownVolume = volume
    }
    if (volume > 0)
      this.lastAudible = volume

    bulb.updateCharacteristic(C.On, volume > 0)
    bulb.updateCharacteristic(C.Brightness, volume)

    if (this.bulbService !== bulb) {
      const on = bulb.getCharacteristic(C.On)
      on.removeOnSet()
      on.onSet(async value => this.write({
        on: Boolean(value),
      }))

      const brightness = bulb.getCharacteristic(C.Brightness)
      brightness.removeOnSet()
      brightness.onSet(async value => this.write({
        brightness: Math.min(FULL_VOLUME, Math.max(0, Math.round(Number(value)))),
      }))
      this.bulbService = bulb
    }
  }

  dispose(): void {
    this.disposed = true
    this.grace.clear()
    if (this.bulbService) {
      const { Characteristic: C } = this.api.hap
      this.bulbService.getCharacteristic(C.On).removeOnSet()
      this.bulbService.getCharacteristic(C.Brightness).removeOnSet()
      this.bulbService = undefined
    }
  }

  /**
   * HomeKit writes On and Brightness together when a slider is dragged on an
   * off tile. Coalesces writes arriving in the same tick into a single Console
   * update that settles every waiting set handler.
   */
  private write(change: Pick<PendingWrite, 'on' | 'brightness'>): Promise<void> {
    const existing = this.pendingWrite
    const batch: PendingWrite = existing ?? { waiters: [] }
    if (!existing) {
      this.pendingWrite = batch
      setImmediate(() => {
        this.pendingWrite = undefined
        this.submitWrite(batch)
      })
    }
    Object.assign(batch, change)
    return new Promise((resolve, reject) => {
      batch.waiters.push({
        createdAt: this.now(),
        resolve,
        reject,
      })
    })
  }

  private submitWrite(batch: PendingWrite): void {
    if (!this.inFlight) {
      void this.runWrites(batch)
      return
    }
    if (this.queuedWrite)
      merge(this.queuedWrite, batch)
    else
      this.queuedWrite = batch
  }

  private async runWrites(batch: PendingWrite): Promise<void> {
    this.inFlight = true
    try {
      await this.flush(batch)
    }
    finally {
      this.inFlight = false
    }
    const next = this.queuedWrite
    if (next) {
      this.queuedWrite = undefined
      await this.runWrites(next)
    }
  }

  private fail(waiters: PendingWrite['waiters']): void {
    const { Characteristic: C } = this.api.hap
    const service = this.bulbService
    // Both characteristics, because a coalesced batch may have written both.
    const failure = service
      ? (writeFailure(this.api, service.getCharacteristic(C.On)), writeFailure(this.api, service.getCharacteristic(C.Brightness)))
      : new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    for (const waiter of waiters)
      waiter.reject(failure)
  }

  private async flush(batch: PendingWrite): Promise<void> {
    const { Characteristic: C } = this.api.hap
    const now = this.now()
    const expired = batch.waiters.filter(waiter => now - waiter.createdAt > QUEUED_WRITE_BUDGET_MS)
    if (expired.length) {
      this.log.warn(`Could not change the volume on "${this.label}": an earlier change was still in progress.`)
      this.fail(expired)
      batch.waiters = batch.waiters.filter(waiter => !expired.includes(waiter))
      if (!batch.waiters.length)
        return
    }

    const target = batch.on === false
      ? 0
      : batch.brightness ?? this.lastAudible ?? FULL_VOLUME
    const revision = this.consoleRevision
    const ringSettings = buildRingSettings(this.device, target)

    try {
      await this.writer.patchChime(String(this.device.id), { ringSettings })
    }
    catch (error) {
      this.log.warn(`Could not change the volume on "${this.label}": ${errorMessage(error)}`)
      this.fail(batch.waiters)
      return
    }

    // A Console update that arrived while this write was in flight is newer
    // than the write, so keep the Console's volume, remembered level, and cache.
    if (this.consoleRevision === revision) {
      this.grace.record({ volume: target })
      const nextDevice = { ...this.device, ringSettings }
      this.device = nextDevice
      updateAccessoryDeviceContext(this.accessory, nextDevice)
      this.shownVolume = target
      if (target > 0)
        this.lastAudible = target
    }

    for (const waiter of batch.waiters)
      waiter.resolve()

    // Runs after HAP commits the client's written values, putting the newest
    // known volume back onto the tile.
    setImmediate(() => {
      if (this.disposed || !this.bulbService || this.shownVolume === undefined)
        return
      this.bulbService.updateCharacteristic(C.On, this.shownVolume > 0)
      this.bulbService.updateCharacteristic(C.Brightness, this.shownVolume)
    })
  }
}
