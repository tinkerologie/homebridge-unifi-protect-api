import type { API, Logging, PlatformAccessory, Service } from 'homebridge'
import type { BridgedAccessory } from './accessory-helpers.js'
import type { SensorChange, SensorSubtype } from './sensors.js'
import { errorMessage } from '../protect/errors.js'
import {
  bindOnSet,
  deviceLabel,
  isRecord,
  record,
  syncAccessoryInfo,
  updateAccessoryDeviceContext,
} from './accessory-helpers.js'
import {
  applySensorCharacteristic,
  AUDIO_TYPE_TO_SUBTYPE,
  isSensorSubtype,
  OBJECT_TYPE_TO_SUBTYPE,
  SENSOR_DESCRIPTORS,
  SENSOR_SUBTYPES,
  sensorServiceType,
} from './sensors.js'
import { WriteGrace } from './write-grace.js'

const LED_SUBTYPE = 'led' as const

export type CameraServiceSubtype = SensorSubtype | typeof LED_SUBTYPE

/**
 * Every subtype this module creates, and therefore the only ones it may
 * remove. Allow-list rather than deny-list on purpose: services added by other
 * modules (CameraController streaming/recording services) survive by default.
 */
const OWNED_SUBTYPES: ReadonlySet<string> = new Set<string>([
  ...SENSOR_SUBTYPES,
  LED_SUBTYPE,
])

export interface CameraWriteAdapter {
  patchCamera: (id: string, patch: Record<string, unknown>) => Promise<unknown>
}

export interface CameraAccessoryOptions {
  api: API
  log: Logging
  accessory: PlatformAccessory
  writer: CameraWriteAdapter
  now?: () => number
}

/**
 * A degraded payload is returned raw when Zod validation fails, so a field the
 * type says exists may be absent at runtime. Every read here tolerates that.
 */
function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === 'string')
    : []
}

/**
 * Whether an absent detection type means "the user disabled it" or "this
 * payload could not be understood".
 *
 * `cameraSchema` makes `featureFlags` and `smartDetectSettings` required, but
 * `ProtectClient.validate` returns the raw payload when validation fails, so a
 * Ubiquiti field rename delivers a camera with neither. Checking the four
 * fields `desiredSubtypes` actually reads stops a degraded payload from
 * stripping existing sensors, the Doorbell, or the LED switch.
 */
export function isUnderstood(device: Record<string, unknown>): boolean {
  const settings = device.smartDetectSettings
  const flags = device.featureFlags
  return isRecord(settings) && isRecord(flags)
    && Array.isArray(settings.objectTypes) && Array.isArray(settings.audioTypes)
    && typeof flags.hasSpeaker === 'boolean' && typeof flags.hasLedStatus === 'boolean'
}

/** The subtypes this device should expose, given what is enabled in Protect. */
export function desiredSubtypes(device: Record<string, unknown>): CameraServiceSubtype[] {
  const settings = record(device.smartDetectSettings)
  const flags = record(device.featureFlags)
  const out: CameraServiceSubtype[] = ['motion']

  for (const type of stringArray(settings.objectTypes)) {
    const subtype = OBJECT_TYPE_TO_SUBTYPE.get(type)
    // Only types in the descriptor table are exposed; an unknown type from a
    // firmware update is ignored rather than producing an unnamed service.
    if (subtype && !out.includes(subtype))
      out.push(subtype)
  }
  for (const type of stringArray(settings.audioTypes)) {
    const subtype = AUDIO_TYPE_TO_SUBTYPE.get(type)
    if (subtype && !out.includes(subtype))
      out.push(subtype)
  }
  // Only a doorbell has a speaker on this hardware; a ring event cannot arrive
  // from a camera without one.
  if (flags.hasSpeaker === true)
    out.push('ring')
  if (flags.hasLedStatus === true)
    out.push(LED_SUBTYPE)

  return out
}

function applyLedOverlay(device: Record<string, unknown>, recent: { on: boolean }): Record<string, unknown> {
  return {
    ...device,
    ledSettings: {
      ...record(device.ledSettings),
      isEnabled: recent.on,
    },
  }
}

/**
 * Stateful Bridged Accessory module for a UniFi Protect camera. Owns sensor
 * service diffing, the status-LED switch write-back, optimistic cache updates,
 * and ten-second Write Grace across both inventory reconciliation and live
 * `deviceUpdate` frames.
 */
export class CameraAccessory implements BridgedAccessory {
  private readonly api: API
  private readonly log: Logging
  private readonly accessory: PlatformAccessory
  private readonly writer: CameraWriteAdapter
  private readonly grace: WriteGrace<{ on: boolean }>
  private device: Record<string, unknown> = {}
  private label = 'Camera'
  private ledService?: Service

  constructor(options: CameraAccessoryOptions) {
    this.api = options.api
    this.log = options.log
    this.accessory = options.accessory
    this.writer = options.writer
    this.grace = new WriteGrace<{ on: boolean }>({ now: options.now })
  }

  sync(device: Record<string, unknown>): void {
    const { Characteristic: C } = this.api.hap
    const effective = this.grace.apply(device, applyLedOverlay)
    this.device = effective
    updateAccessoryDeviceContext(this.accessory, effective)
    this.label = deviceLabel(effective, 'Camera')
    const understood = isUnderstood(effective)

    syncAccessoryInfo(this.api, this.accessory, effective, understood, { defaultModel: 'camera' })

    const desired = desiredSubtypes(effective)
    for (const subtype of desired) {
      const type = subtype === LED_SUBTYPE
        ? this.api.hap.Service.Switch
        : sensorServiceType(this.api, subtype)
      const name = subtype === LED_SUBTYPE
        ? `${this.label} Status LED`
        : `${this.label} ${SENSOR_DESCRIPTORS[subtype].label}`
      let service = this.accessory.getServiceById(type, subtype)
      if (!service) {
        // The name is written once at creation so user renames in Home.app
        // survive later discoveries. ConfiguredName is intentionally omitted:
        // HAP-NodeJS does not declare it on these service types.
        service = this.accessory.addService(type, name, subtype)
        this.log.debug(`Added ${subtype} service to "${this.label}".`)
      }

      if (subtype === LED_SUBTYPE) {
        const enabled = record(effective.ledSettings).isEnabled === true
        service.updateCharacteristic(C.On, enabled)
        this.syncOperatingModeIndicator(enabled)
        if (this.ledService !== service) {
          bindOnSet(
            this.api,
            this.log,
            service.getCharacteristic(C.On),
            reason => `Could not change the status LED on "${this.label}": ${reason}`,
            async value => this.setLed(Boolean(value)),
          )
          this.ledService = service
        }
      }
    }

    if (!understood) {
      this.log.warn(`Could not read the detection settings for "${this.label}" — keeping its existing sensors. Update the plugin if this persists.`)
      return
    }

    // Removal runs only on understood payloads and only over subtypes this
    // module owns; services owned by CameraController survive untouched.
    const desiredSet = new Set<string>(desired)
    for (const service of [...this.accessory.services]) {
      const subtype = service.subtype
      if (!subtype || !OWNED_SUBTYPES.has(subtype) || desiredSet.has(subtype))
        continue
      if (service === this.ledService) {
        service.getCharacteristic(C.On).removeOnSet()
        this.ledService = undefined
      }
      this.accessory.removeService(service)
      this.log.info(`Removed ${subtype} from "${this.label}" — no longer enabled in Protect.`)
    }
  }

  /**
   * Current Write-Grace-resolved status LED state, or `undefined` when this
   * camera does not report a status LED (`featureFlags.hasLedStatus !== true`).
   */
  get statusLedEnabled(): boolean | undefined {
    if (record(this.device.featureFlags).hasLedStatus !== true)
      return undefined
    return record(this.device.ledSettings).isEnabled === true
  }

  /**
   * Handles a HomeKit native `CameraOperatingModeIndicator` write from
   * `CameraController`'s `operating-mode-change` event: writes to Protect
   * through the same Write Grace path as the status-LED Switch, keeps both
   * HomeKit services aligned, and reverts on failure without re-triggering a
   * HomeKit write loop.
   */
  async setStatusLed(on: boolean): Promise<void> {
    if (record(this.device.featureFlags).hasLedStatus !== true)
      return
    try {
      await this.setLed(on)
      this.ledService?.updateCharacteristic(this.api.hap.Characteristic.On, on)
    }
    catch (error) {
      this.log.warn(`Could not change the status LED on "${this.label}": ${errorMessage(error)}`)
      const previous = record(this.device.ledSettings).isEnabled === true
      this.syncOperatingModeIndicator(previous)
    }
  }

  dispose(): void {
    this.grace.clear()
    if (this.ledService) {
      this.ledService.getCharacteristic(this.api.hap.Characteristic.On).removeOnSet()
      this.ledService = undefined
    }
  }

  private syncOperatingModeIndicator(enabled: boolean): void {
    const globalMode = this.accessory.getService(this.api.hap.Service.CameraGlobalOperatingMode)
    globalMode?.updateCharacteristic(this.api.hap.Characteristic.CameraOperatingModeIndicator, enabled)
  }

  private async setLed(on: boolean): Promise<void> {
    await this.writer.patchCamera(String(this.device.id), {
      ledSettings: { isEnabled: on },
    })
    this.grace.record({ on })
    const nextDevice = applyLedOverlay(this.device, { on })
    this.device = nextDevice
    updateAccessoryDeviceContext(this.accessory, nextDevice)
    this.syncOperatingModeIndicator(on)
  }
}

/**
 * Writes the clear value to every stateful sensor on a cached accessory.
 *
 * HAP restores cached characteristic values on startup, but the event pipeline
 * starts empty and `stop()` writes nothing, so a sensor that was detected at
 * shutdown would come back detected and stay that way until another event of
 * its type starts and ends. Call it once, from `configureAccessory`, before the
 * event bus can hold anything.
 */
export function clearTrackedSensors(api: API, accessory: PlatformAccessory): void {
  for (const service of accessory.services) {
    const subtype = service.subtype
    // Non-sensor subtypes (such as `led`) and stateless sensors (`ring`) are skipped.
    if (!subtype || !isSensorSubtype(subtype) || SENSOR_DESCRIPTORS[subtype].stateless)
      continue
    applyChange(api, accessory, { deviceId: '', subtype, active: false })
  }
}

export function applyChange(api: API, accessory: PlatformAccessory, change: SensorChange): void {
  const type = sensorServiceType(api, change.subtype)
  const service: Service | undefined = accessory.getServiceById(type, change.subtype)
  if (!service)
    return
  applySensorCharacteristic(api, service, change.subtype, change.active)
}
