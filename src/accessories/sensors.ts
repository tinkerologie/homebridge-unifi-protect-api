import type { API, Service } from 'homebridge'

/**
 * Single source of truth for every camera sensor subtype bridged from UniFi
 * Protect to HomeKit: maps Protect detection keys, stable service subtypes,
 * HomeKit display labels, HAP Service/Characteristic types, and statelessness
 * in one typed descriptor table shared by `EventPipeline`, `CameraAccessory`,
 * and `ModernCameraHost`.
 */

export type ObjectSensorSubtype
  = | 'detect-person'
    | 'detect-vehicle'
    | 'detect-animal'
    | 'detect-package'
    | 'detect-licensePlate'
    | 'detect-face'

export type AudioSensorSubtype
  = | 'audio-alrmSmoke'
    | 'audio-alrmCmonx'

export type SensorSubtype
  = | 'motion'
    | ObjectSensorSubtype
    | AudioSensorSubtype
    | 'ring'

export type SensorKind = 'motion' | 'smoke' | 'co' | 'doorbell'

export interface SensorDescriptor {
  readonly subtype: SensorSubtype
  readonly label: string
  /** Protect `smartDetectTypes` / `smartDetectSettings` key when driven by smart detection. */
  readonly protectKey?: string
  /** Protect event/setting channel producing this subtype. */
  readonly source: 'motion' | 'object' | 'audio' | 'ring'
  /** HomeKit service and characteristic family for this subtype. */
  readonly kind: SensorKind
  /** Stateless sensors (doorbell press) fire once and are never held or cleared on startup. */
  readonly stateless: boolean
}

export interface SensorChange {
  deviceId: string
  subtype: SensorSubtype
  active: boolean
}

export const SENSOR_DESCRIPTORS: Readonly<Record<SensorSubtype, SensorDescriptor>> = {
  'motion': {
    subtype: 'motion',
    label: 'Motion',
    source: 'motion',
    kind: 'motion',
    stateless: false,
  },
  'detect-person': {
    subtype: 'detect-person',
    label: 'Person',
    protectKey: 'person',
    source: 'object',
    kind: 'motion',
    stateless: false,
  },
  'detect-vehicle': {
    subtype: 'detect-vehicle',
    label: 'Vehicle',
    protectKey: 'vehicle',
    source: 'object',
    kind: 'motion',
    stateless: false,
  },
  'detect-animal': {
    subtype: 'detect-animal',
    label: 'Animal',
    protectKey: 'animal',
    source: 'object',
    kind: 'motion',
    stateless: false,
  },
  'detect-package': {
    subtype: 'detect-package',
    label: 'Package',
    protectKey: 'package',
    source: 'object',
    kind: 'motion',
    stateless: false,
  },
  'detect-licensePlate': {
    subtype: 'detect-licensePlate',
    label: 'License Plate',
    protectKey: 'licensePlate',
    source: 'object',
    kind: 'motion',
    stateless: false,
  },
  'detect-face': {
    subtype: 'detect-face',
    label: 'Face',
    protectKey: 'face',
    source: 'object',
    kind: 'motion',
    stateless: false,
  },
  'audio-alrmSmoke': {
    subtype: 'audio-alrmSmoke',
    label: 'Smoke Alarm',
    protectKey: 'alrmSmoke',
    source: 'audio',
    kind: 'smoke',
    stateless: false,
  },
  'audio-alrmCmonx': {
    subtype: 'audio-alrmCmonx',
    label: 'CO Alarm',
    protectKey: 'alrmCmonx',
    source: 'audio',
    kind: 'co',
    stateless: false,
  },
  'ring': {
    subtype: 'ring',
    label: 'Doorbell',
    source: 'ring',
    kind: 'doorbell',
    stateless: true,
  },
}

export const SENSOR_SUBTYPES: readonly SensorSubtype[] = Object.keys(SENSOR_DESCRIPTORS) as SensorSubtype[]

const SENSOR_SUBTYPE_SET: ReadonlySet<string> = new Set(SENSOR_SUBTYPES)

/** Protect object-detection key -> typed `SensorSubtype`. Derived from `SENSOR_DESCRIPTORS`. */
export const OBJECT_TYPE_TO_SUBTYPE: ReadonlyMap<string, ObjectSensorSubtype> = new Map(
  SENSOR_SUBTYPES
    .map(subtype => SENSOR_DESCRIPTORS[subtype])
    .filter((d): d is SensorDescriptor & { subtype: ObjectSensorSubtype, protectKey: string } =>
      d.source === 'object' && typeof d.protectKey === 'string',
    )
    .map(d => [d.protectKey, d.subtype]),
)

/**
 * Only the two Protect audio detections with a real HomeKit equivalent
 * (Smoke and CO). Bark, car horn, glass break, etc. have no native service.
 * Derived from `SENSOR_DESCRIPTORS`.
 */
export const AUDIO_TYPE_TO_SUBTYPE: ReadonlyMap<string, AudioSensorSubtype> = new Map(
  SENSOR_SUBTYPES
    .map(subtype => SENSOR_DESCRIPTORS[subtype])
    .filter((d): d is SensorDescriptor & { subtype: AudioSensorSubtype, protectKey: string } =>
      d.source === 'audio' && typeof d.protectKey === 'string',
    )
    .map(d => [d.protectKey, d.subtype]),
)

export function isSensorSubtype(value: string): value is SensorSubtype {
  return SENSOR_SUBTYPE_SET.has(value)
}

export function sensorServiceType(api: API, subtype: SensorSubtype) {
  const { Service: S } = api.hap
  switch (SENSOR_DESCRIPTORS[subtype].kind) {
    case 'motion':
      return S.MotionSensor
    case 'smoke':
      return S.SmokeSensor
    case 'co':
      return S.CarbonMonoxideSensor
    case 'doorbell':
      return S.Doorbell
  }
}

export function applySensorCharacteristic(
  api: API,
  service: Service,
  subtype: SensorSubtype,
  active: boolean,
): void {
  const { Characteristic: C } = api.hap
  switch (SENSOR_DESCRIPTORS[subtype].kind) {
    case 'motion':
      service.updateCharacteristic(C.MotionDetected, active)
      return
    case 'smoke':
      service.updateCharacteristic(
        C.SmokeDetected,
        active ? C.SmokeDetected.SMOKE_DETECTED : C.SmokeDetected.SMOKE_NOT_DETECTED,
      )
      return
    case 'co':
      service.updateCharacteristic(
        C.CarbonMonoxideDetected,
        active ? C.CarbonMonoxideDetected.CO_LEVELS_ABNORMAL : C.CarbonMonoxideDetected.CO_LEVELS_NORMAL,
      )
      return
    case 'doorbell':
      // Stateless: a doorbell press fires once and has nothing to clear.
      if (active)
        service.updateCharacteristic(C.ProgrammableSwitchEvent, C.ProgrammableSwitchEvent.SINGLE_PRESS)
  }
}
