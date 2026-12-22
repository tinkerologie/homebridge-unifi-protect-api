import type { API, Logging, PlatformAccessory, Service } from 'homebridge'
import type { BridgedAccessory } from './accessory-helpers.js'
import {
  bindOnSet,
  deviceLabel,
  isRecord,
  record,
  syncAccessoryInfo,
  updateAccessoryDeviceContext,
} from './accessory-helpers.js'
import { WriteGrace } from './write-grace.js'

/**
 * Protect write adapter for a Protect Light. `on` maps to `isLightForceEnabled`
 * — leaving the light's configured mode (motion/always/off) untouched — and
 * `level` maps to `lightDeviceSettings.ledLevel`.
 */
export interface LightWriteAdapter {
  patchLight: (id: string, patch: Record<string, unknown>) => Promise<unknown>
}

export interface LightAccessoryOptions {
  api: API
  log: Logging
  accessory: PlatformAccessory
  writer: LightWriteAdapter
  now?: () => number
}

interface LightGraceState {
  on?: boolean
  level?: number
}

/** Stable subtype for the light's downward Motion sensor service. */
const MOTION_SUBTYPE = 'light-motion'

/** Protect's `ledLevel` is a 1-6 step; HomeKit Brightness is a 0-100 percent. */
export const LED_LEVEL_MIN = 1
export const LED_LEVEL_MAX = 6

/** A `ledLevel` (1-6) as the nearest HomeKit Brightness percentage. */
export function ledLevelToPercent(level: number): number {
  const clamped = Math.min(LED_LEVEL_MAX, Math.max(LED_LEVEL_MIN, Math.round(level)))
  return Math.round((clamped / LED_LEVEL_MAX) * 100)
}

/** A HomeKit Brightness percentage as the nearest `ledLevel` (1-6). */
export function percentToLedLevel(percent: number): number {
  const level = Math.round((percent / 100) * LED_LEVEL_MAX)
  return Math.min(LED_LEVEL_MAX, Math.max(LED_LEVEL_MIN, level))
}

/**
 * Whether an absent light field means the Console reported it that way or the
 * payload could not be understood.
 *
 * `lightSchema` makes both fields required, but `ProtectClient.validate` returns
 * the raw payload when validation fails, so a Ubiquiti field rename delivers a
 * light with neither. Never write SerialNumber from a degraded payload.
 */
export function isUnderstoodLight(device: Record<string, unknown>): boolean {
  return typeof device.isLightOn === 'boolean' && isRecord(device.lightDeviceSettings)
}

function applyLightOverlay(device: Record<string, unknown>, recent: LightGraceState): Record<string, unknown> {
  const next: Record<string, unknown> = { ...device }
  if (recent.on !== undefined) {
    next.isLightOn = recent.on
    next.isLightForceEnabled = recent.on
  }
  if (recent.level !== undefined) {
    next.lightDeviceSettings = {
      ...record(device.lightDeviceSettings),
      ledLevel: recent.level,
    }
  }
  return next
}

/**
 * Stateful Bridged Accessory module for a UniFi Protect Light: a Lightbulb
 * (on/off force override plus 1-6 brightness) and a PIR MotionSensor, with
 * optimistic context updates and ten-second Write Grace.
 */
export class LightAccessory implements BridgedAccessory {
  private readonly api: API
  private readonly log: Logging
  private readonly accessory: PlatformAccessory
  private readonly writer: LightWriteAdapter
  private readonly grace: WriteGrace<LightGraceState>
  private device: Record<string, unknown> = {}
  private label = 'Light'
  private bulbService?: Service

  constructor(options: LightAccessoryOptions) {
    this.api = options.api
    this.log = options.log
    this.accessory = options.accessory
    this.writer = options.writer
    this.grace = new WriteGrace<LightGraceState>({ now: options.now })
  }

  sync(device: Record<string, unknown>): void {
    const { Characteristic: C, Service: S } = this.api.hap
    const effective = this.grace.apply(device, applyLightOverlay)
    this.device = effective
    updateAccessoryDeviceContext(this.accessory, effective)
    this.label = deviceLabel(effective, 'Light')

    syncAccessoryInfo(this.api, this.accessory, effective, isUnderstoodLight(effective), { defaultModel: 'light' })

    let bulb = this.accessory.getServiceById(S.Lightbulb, 'light')
    if (!bulb) {
      // Written once at creation so user renames in Home.app survive later discoveries.
      bulb = this.accessory.addService(S.Lightbulb, this.label, 'light')
      this.log.debug(`Added light service to "${this.label}".`)
    }
    // Reflects the actual LED state, not the force-enable flag: a light turned
    // on by motion must read on in HomeKit.
    bulb.updateCharacteristic(C.On, effective.isLightOn === true)
    const settings = record(effective.lightDeviceSettings)
    if (typeof settings.ledLevel === 'number')
      bulb.updateCharacteristic(C.Brightness, ledLevelToPercent(settings.ledLevel))

    if (this.bulbService !== bulb) {
      bindOnSet(
        this.api,
        this.log,
        bulb.getCharacteristic(C.On),
        reason => `Could not switch the light "${this.label}": ${reason}`,
        async value => this.setOn(Boolean(value)),
      )
      bindOnSet(
        this.api,
        this.log,
        bulb.getCharacteristic(C.Brightness),
        reason => `Could not set the brightness on "${this.label}": ${reason}`,
        async value => this.setBrightness(percentToLedLevel(Number(value))),
      )
      this.bulbService = bulb
    }

    let motion = this.accessory.getServiceById(S.MotionSensor, MOTION_SUBTYPE)
    if (!motion) {
      motion = this.accessory.addService(S.MotionSensor, `${this.label} Motion`, MOTION_SUBTYPE)
      this.log.debug(`Added motion service to "${this.label}".`)
    }
    motion.updateCharacteristic(C.MotionDetected, effective.isPirMotionDetected === true)
  }

  dispose(): void {
    this.grace.clear()
    if (this.bulbService) {
      const { Characteristic: C } = this.api.hap
      this.bulbService.getCharacteristic(C.On).removeOnSet()
      this.bulbService.getCharacteristic(C.Brightness).removeOnSet()
      this.bulbService = undefined
    }
  }

  private async setOn(on: boolean): Promise<void> {
    await this.writer.patchLight(String(this.device.id), { isLightForceEnabled: on })
    this.grace.update(prev => ({ ...prev, on }))
    const nextDevice = applyLightOverlay(this.device, { on })
    this.device = nextDevice
    updateAccessoryDeviceContext(this.accessory, nextDevice)
  }

  private async setBrightness(level: number): Promise<void> {
    await this.writer.patchLight(String(this.device.id), {
      lightDeviceSettings: { ledLevel: level },
    })
    this.grace.update(prev => ({ ...prev, level }))
    const nextDevice = applyLightOverlay(this.device, { level })
    this.device = nextDevice
    updateAccessoryDeviceContext(this.accessory, nextDevice)
  }
}
