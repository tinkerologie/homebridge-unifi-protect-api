import type { API, Characteristic, CharacteristicValue, Logging, PlatformAccessory } from 'homebridge'
import { errorMessage } from '../protect/errors.js'
import { writeFailure } from './write-failure.js'

/**
 * Uniform interface implemented by every stateful Bridged Accessory module
 * (`CameraAccessory`, `LightAccessory`, `ChimeAccessory`).
 */
export interface BridgedAccessory {
  /** Reconciles HAP services and characteristics against the latest Console payload. */
  sync: (device: Record<string, unknown>) => void
  /** Releases accessory-owned state and characteristic handlers on removal or shutdown. */
  dispose?: () => void
}

export interface AccessoryInfoOptions {
  /** Fallback model name when `device.modelKey` is absent. */
  defaultModel: string
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function record(value: unknown): Record<string, unknown> {
  return isRecord(value)
    ? value
    : {}
}

/**
 * Strips characters that let Console-supplied text forge log lines, drive a
 * terminal, or visually reorder text in logs or HomeKit display names.
 */
export function safeText(value: string): string {
  // eslint-disable-next-line no-control-regex -- control characters are the point.
  return value.replace(/[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]+/g, ' ').trim()
}

/**
 * Truncates `value` to at most `maxLength` UTF-16 code units without leaving a
 * dangling high surrogate when the boundary lands inside an emoji pair.
 */
export function boundedName(value: string, maxLength: number): string {
  if (value.length <= maxLength)
    return value
  let end = maxLength
  const last = value.charCodeAt(end - 1)
  const next = value.charCodeAt(end)
  if (last >= 0xD800 && last <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF)
    end--
  return value.slice(0, end).trimEnd()
}

/**
 * HomeKit rejects names over 64 UTF-16 code units, and Console names are
 * untrusted. Sanitizes control/bidi characters and bounds the prefix to
 * `maxLength` (default 48, leaving room for the longest suffix " License Plate").
 */
export function deviceLabel(
  device: Record<string, unknown>,
  fallback: string,
  maxLength = 48,
): string {
  const name = typeof device.name === 'string'
    ? safeText(device.name)
    : ''
  const bounded = name
    ? boundedName(name, maxLength)
    : ''
  return bounded || fallback
}

/**
 * Ensures `AccessoryInformation` exists and, when `understood` is true, writes
 * Manufacturer, Model, and SerialNumber from the Console payload. Never writes
 * SerialNumber from a degraded payload, as a changed serial can make HomeKit
 * treat the Bridged Accessory as a different accessory.
 */
export function syncAccessoryInfo(
  api: API,
  accessory: PlatformAccessory,
  device: Record<string, unknown>,
  understood: boolean,
  options: AccessoryInfoOptions,
): void {
  const { Characteristic: C, Service: S } = api.hap
  const info = accessory.getService(S.AccessoryInformation) ?? accessory.addService(S.AccessoryInformation)
  if (!understood)
    return
  const serial = typeof device.mac === 'string'
    ? device.mac
    : String(device.id ?? 'unknown')
  info.setCharacteristic(C.Manufacturer, 'Ubiquiti')
    .setCharacteristic(C.Model, typeof device.modelKey === 'string'
      ? device.modelKey
      : options.defaultModel)
    .setCharacteristic(C.SerialNumber, serial)
}

/**
 * Stores the effective device snapshot on `accessory.context.device` when the
 * accessory exposes a mutable context bag.
 */
export function updateAccessoryDeviceContext(
  accessory: PlatformAccessory,
  device: Record<string, unknown>,
): void {
  if (accessory.context)
    accessory.context.device = device
}

/**
 * Replaces the single `onSet` handler on `characteristic` and standardizes
 * safe error logging (`errorMessage` only — never the raw error object) and
 * `HapStatusError(SERVICE_COMMUNICATION_FAILURE)` reporting via `writeFailure`.
 */
export function bindOnSet(
  api: API,
  log: Logging,
  characteristic: Characteristic,
  formatFailure: (reason: string) => string,
  handler: (value: CharacteristicValue) => Promise<void>,
): void {
  characteristic.removeOnSet()
  characteristic.onSet(async (value) => {
    try {
      await handler(value)
    }
    catch (error) {
      log.warn(formatFailure(errorMessage(error)))
      throw writeFailure(api, characteristic)
    }
  })
}
