/**
 * A HAP stand-in. Service and characteristic "types" are plain objects used as
 * identity tokens, which is all `camera.ts` ever does with them.
 *
 * Shared by `camera.test.ts` (which exercises the builder directly) and
 * `platform.test.ts` (which drives it through discovery), so both agree on
 * exactly what HomeKit is assumed to do.
 */

import type { CameraProblem, CameraSourceState } from '@homebridge/hap-nodejs'
import { EventEmitter } from 'node:events'

export const S = {
  AccessoryInformation: { name: 'AccessoryInformation' },
  MotionSensor: { name: 'MotionSensor' },
  SmokeSensor: { name: 'SmokeSensor' },
  CarbonMonoxideSensor: { name: 'CarbonMonoxideSensor' },
  Doorbell: { name: 'Doorbell' },
  Switch: { name: 'Switch' },
  Lightbulb: { name: 'Lightbulb' },
  Microphone: { name: 'Microphone' },
  Speaker: { name: 'Speaker' },
  CameraRTPStreamManagement: { name: 'CameraRTPStreamManagement' },
  CameraRecordingManagement: { name: 'CameraRecordingManagement' },
  CameraOperatingMode: { name: 'CameraOperatingMode' },
  DataStreamTransportManagement: { name: 'DataStreamTransportManagement' },
  CameraCapabilities: { name: 'CameraCapabilities' },
  CameraGlobalOperatingMode: { name: 'CameraGlobalOperatingMode' },
  CameraBufferManagement: { name: 'CameraBufferManagement' },
  CameraMultiTierRTPStreamManagement: { name: 'CameraMultiTierRTPStreamManagement' },
  CameraWebRTCStreamManagement: { name: 'CameraWebRTCStreamManagement' },
}

export const C = {
  Manufacturer: { name: 'Manufacturer' },
  Model: { name: 'Model' },
  SerialNumber: { name: 'SerialNumber' },
  ConfiguredName: { name: 'ConfiguredName' },
  Name: { name: 'Name' },
  On: { name: 'On' },
  Brightness: { name: 'Brightness' },
  MotionDetected: { name: 'MotionDetected' },
  SmokeDetected: { name: 'SmokeDetected', SMOKE_DETECTED: 1, SMOKE_NOT_DETECTED: 0 },
  CarbonMonoxideDetected: { name: 'CarbonMonoxideDetected', CO_LEVELS_ABNORMAL: 1, CO_LEVELS_NORMAL: 0 },
  ProgrammableSwitchEvent: { name: 'ProgrammableSwitchEvent', SINGLE_PRESS: 0 },
  CameraOperatingModeIndicator: { name: 'CameraOperatingModeIndicator' },
}

/**
 * hap-nodejs keeps exactly ONE `set` handler: `onSet` overwrites whatever was
 * there and the removal API is `removeOnSet()`. Modelled as a single slot and
 * NOT as an EventEmitter — an emitter fake lets a test drive a handler array
 * that does not exist in production, which is the code-and-tests-share-a-false-
 * premise failure that has already produced a real bug on this branch.
 */
export class FakeCharacteristic {
  value: unknown = null
  /**
   * HAP's stored status. A set handler that throws a HapStatusError leaves it
   * set, and with no get handler every later read returns it ("No Response")
   * until `updateValue` resets it. `hapSet` below models the throw side.
   */
  statusCode = 0
  setHandler?: (value: unknown) => unknown

  updateValue(value: unknown) {
    this.value = value
    this.statusCode = 0
    return this
  }

  onSet(handler: (value: unknown) => unknown) {
    this.setHandler = handler
    return this
  }

  removeOnSet() {
    this.setHandler = undefined
    return this
  }
}

export class FakeService {
  readonly characteristics = new Map<object, FakeCharacteristic>()
  linkedServices: FakeService[] = []
  constructor(public type: object, public displayName?: string, public subtype?: string) {}

  addLinkedService(service: FakeService) {
    if (!this.linkedServices.includes(service))
      this.linkedServices.push(service)
  }

  removeLinkedService(service: FakeService) {
    this.linkedServices = this.linkedServices.filter(s => s !== service)
  }

  getCharacteristic(type: object): FakeCharacteristic {
    let c = this.characteristics.get(type)
    if (!c)
      this.characteristics.set(type, c = new FakeCharacteristic())
    return c
  }

  setCharacteristic(type: object, value: unknown) {
    this.getCharacteristic(type).value = value
    return this
  }

  updateCharacteristic(type: object, value: unknown) {
    // Real HAP routes this through Characteristic.updateValue.
    this.getCharacteristic(type).updateValue(value)
    return this
  }

  valueOf_(type: object) {
    return this.characteristics.get(type)?.value
  }
}

/**
 * Stands in for `hap.CameraController`. Real HAP's `configureController` calls
 * `constructServices()` and adds everything it returns to the accessory, so the
 * services a controller brings with it are modelled here rather than assumed
 * away: the RTP stream managements carry a numeric subtype (`"0"`, `"1"`, ...),
 * which is what `camera.ts`'s removal loop has to leave alone.
 */
const VALID_SOURCE_STATES = new Set<CameraSourceState>(['available', 'recovering', 'away'])

export class FakeCameraController extends EventEmitter {
  /** Session ids the plugin asked HAP to end, in order. */
  readonly forceStopped: string[] = []
  /** Source states passed to `updateSourceState`, in order. */
  readonly sourceStates: CameraSourceState[] = []
  /** Services constructed and owned by this controller instance. */
  ownedServices: FakeService[] = []
  /** Motion updates forwarded through HAP-NodeJS 2.4 `updateMotionDetected`. */
  readonly motionUpdates: { detected: boolean, sensorUUIDs?: string[] }[] = []
  motionService?: FakeService

  constructor(public readonly options: Record<string, unknown>) {
    super()
  }

  forceStopStreamingSession(sessionId: string): void {
    this.forceStopped.push(sessionId)
  }

  updateSourceState(state: CameraSourceState): void {
    if (!VALID_SOURCE_STATES.has(state))
      throw new TypeError(`Invalid camera source state: ${String(state)}`)
    this.sourceStates.push(state)
  }

  updateMotionDetected(detected: boolean, sensorUUIDs?: string[]): void {
    this.motionUpdates.push({ detected, sensorUUIDs })
    this.motionService?.updateCharacteristic(C.MotionDetected, detected)
  }

  constructServices(): FakeService[] {
    const capabilities = this.options.cameraCapabilities as {
      videoSensors?: { uuid: string }[]
      recording?: false | Record<string, unknown>
      streaming?: { delegate?: { talkbackStarted?: unknown } }
    } | undefined

    if (capabilities) {
      const globalOperatingMode = new FakeService(S.CameraGlobalOperatingMode, 'Camera Global Operating Mode')
      globalOperatingMode.setCharacteristic(C.CameraOperatingModeIndicator, true)
      const services: FakeService[] = [
        new FakeService(S.CameraCapabilities, 'Camera Capabilities'),
        globalOperatingMode,
        new FakeService(S.Microphone, 'Microphone'),
      ]
      if (typeof capabilities.streaming?.delegate?.talkbackStarted === 'function')
        services.push(new FakeService(S.Speaker, 'Speaker'))
      for (const sensor of capabilities.videoSensors ?? []) {
        services.push(
          new FakeService(S.CameraMultiTierRTPStreamManagement, undefined, `multiTier:${sensor.uuid}`),
          new FakeService(S.CameraWebRTCStreamManagement, undefined, `webrtc:${sensor.uuid}`),
        )
      }
      let recordingService: FakeService | undefined
      if (capabilities.recording !== false) {
        recordingService = new FakeService(S.CameraRecordingManagement, 'Recording Management')
        services.push(
          recordingService,
          new FakeService(S.CameraOperatingMode, 'Operating Mode'),
          new FakeService(S.DataStreamTransportManagement, 'Data Stream Transport Management'),
          new FakeService(S.CameraBufferManagement, 'Camera Buffer Management'),
        )
      }
      const sensors = this.options.sensors as { motion?: FakeService | boolean, occupancy?: FakeService | boolean } | undefined
      if (sensors?.motion === true) {
        const motion = new FakeService(S.MotionSensor, 'Motion')
        this.motionService = motion
        services.push(motion)
        recordingService?.addLinkedService(motion)
      }
      else if (sensors?.motion instanceof FakeService) {
        this.motionService = sensors.motion
        recordingService?.addLinkedService(sensors.motion)
      }
      this.ownedServices = services
      return services
    }

    const count = (this.options.cameraStreamCount as number | undefined) ?? 1
    const services = Array.from({ length: count }, (_, i) => new FakeService(S.CameraRTPStreamManagement, undefined, String(i)))
    // HAP adds a Microphone service only when audio is actually advertised.
    if ((this.options.streamingOptions as { audio?: unknown } | undefined)?.audio)
      services.push(new FakeService(S.Microphone, 'Microphone'))
    // HAP builds the whole RecordingManagement — CameraOperatingMode included —
    // from the `recording` option alone. Modelled so a test can catch anyone
    // adding CameraOperatingMode by hand beside it.
    let recordingService: FakeService | undefined
    if (this.options.recording) {
      recordingService = new FakeService(S.CameraRecordingManagement, 'Recording Management')
      services.push(
        recordingService,
        new FakeService(S.CameraOperatingMode, 'Operating Mode'),
        new FakeService(S.DataStreamTransportManagement, 'Data Stream Transport Management'),
      )
    }
    // HAP-NodeJS 2.4.0 owns motion/occupancy sensor links on the recording
    // service: `sensors: { motion: true }` builds a controller-owned sensor,
    // whereas passing an existing Service instance links it without creating a
    // second MotionSensor.
    const sensors = this.options.sensors as { motion?: FakeService | boolean, occupancy?: FakeService | boolean } | undefined
    if (sensors?.motion === true) {
      const motion = new FakeService(S.MotionSensor, 'Motion')
      services.push(motion)
      recordingService?.addLinkedService(motion)
    }
    else if (sensors?.motion instanceof FakeService) {
      recordingService?.addLinkedService(sensors.motion)
    }
    this.ownedServices = services
    return services
  }
}

/**
 * Mirrors real HAP-NodeJS 2.4 `DoorbellController`: creates a controller-owned
 * Doorbell service only when `externalDoorbellService` is not supplied.
 */
export class FakeDoorbellController extends FakeCameraController {
  constructServices(): FakeService[] {
    const services = super.constructServices()
    if (!this.options.externalDoorbellService) {
      const doorbell = new FakeService(S.Doorbell, 'Doorbell')
      services.push(doorbell)
    }
    this.ownedServices = services
    return services
  }
}

const problemSubscribers = new Map<string, Set<(problem: CameraProblem) => void>>()

export function emitFakeCameraProblem(accessoryUUID: string, problem: CameraProblem): void {
  const listeners = problemSubscribers.get(accessoryUUID)
  if (!listeners)
    return
  for (const listener of [...listeners])
    listener(problem)
}

export function fakeCameraProblemListenerCount(accessoryUUID: string): number {
  return problemSubscribers.get(accessoryUUID)?.size ?? 0
}

export function resetFakeCameraProblems(): void {
  problemSubscribers.clear()
}

export function fakeOnCameraProblem(accessoryUUID: string, subscriber: (problem: CameraProblem) => void): Disposable {
  let listeners = problemSubscribers.get(accessoryUUID)
  if (!listeners) {
    listeners = new Set()
    problemSubscribers.set(accessoryUUID, listeners)
  }
  listeners.add(subscriber)
  let disposed = false
  return {
    [Symbol.dispose]() {
      if (disposed)
        return
      disposed = true
      listeners?.delete(subscriber)
      if (listeners?.size === 0)
        problemSubscribers.delete(accessoryUUID)
    },
  }
}

export class FakeAccessory {
  context: Record<string, unknown> = {}
  services: FakeService[] = []
  controllers: FakeCameraController[] = []
  readonly replacedControllers: Array<{ old: FakeCameraController, replacement: FakeCameraController }> = []

  configureController(controller: FakeCameraController) {
    this.controllers.push(controller)
    this.services.push(...controller.constructServices())
  }

  replaceController(controller: FakeCameraController, replacement: FakeCameraController) {
    const index = this.controllers.indexOf(controller)
    if (index === -1)
      throw new Error('Cannot replace a controller that is not configured on this accessory.')
    const oldOwned = new Set(controller.ownedServices)
    this.services = this.services.filter(s => !oldOwned.has(s))
    controller.removeAllListeners()
    this.controllers[index] = replacement
    this.services.push(...replacement.constructServices())
    this.replacedControllers.push({ old: controller, replacement })
  }

  getService(type: object) {
    return this.services.find(s => s.type === type && !s.subtype)
  }

  getServiceById(type: object, subtype: string) {
    return this.services.find(s => s.type === type && s.subtype === subtype)
  }

  addService(type: object, displayName?: string, subtype?: string) {
    const service = new FakeService(type, displayName, subtype)
    this.services.push(service)
    return service
  }

  removeService(service: FakeService) {
    this.services = this.services.filter(s => s !== service)
  }
}

export class FakeHapStatusError extends Error {
  constructor(public hapStatus: number) {
    super(`hap status ${hapStatus}`)
  }
}

/**
 * A write the way HAP-NodeJS handles it: run the set handler, then commit the
 * written value on success, or store the HapStatusError's status on failure.
 * Resolves with the status, so a test can check what a later read would see.
 */
export async function hapSet(characteristic: FakeCharacteristic, value: unknown): Promise<number> {
  try {
    await characteristic.setHandler!(value)
    characteristic.value = value
    characteristic.statusCode = 0
  }
  catch (error) {
    characteristic.statusCode = error instanceof FakeHapStatusError
      ? error.hapStatus
      : -70402
  }
  return characteristic.statusCode
}

/** The `api.hap` shape `camera.ts` and `platform.ts` read. */
export const hap = {
  Service: S,
  Characteristic: C,
  HapStatusError: FakeHapStatusError,
  HAPStatus: { SERVICE_COMMUNICATION_FAILURE: -70402 },
  CameraController: FakeCameraController,
  DoorbellController: FakeDoorbellController,
  onCameraProblem: fakeOnCameraProblem,
  CameraSensorIntent: {
    UNKNOWN: 0,
    MAIN: 1,
    PACKAGE: 2,
    GENERIC: 255,
  } as const,
  CameraVideoQuality: {
    HIGHEST: 1,
    HIGH: 2,
    MEDIUM: 3,
    LOW: 4,
  } as const,
  ResourceRequestReason: { PERIODIC: 0, EVENT: 1 } as const,
  SRTPCryptoSuites: { AES_CM_128_HMAC_SHA1_80: 0, AES_CM_256_HMAC_SHA1_80: 1, NONE: 2 },
  H264Profile: { BASELINE: 0, MAIN: 1, HIGH: 2 },
  H264Level: { LEVEL3_1: 0, LEVEL3_2: 1, LEVEL4_0: 2 },
  // HKSV. Every value is the real hap-nodejs one — these go on the wire, so a
  // made-up number would let a test agree with a wrong advertisement.
  VideoCodecType: { H264: 0 },
  MediaContainerType: { FRAGMENTED_MP4: 0 },
  EventTriggerOption: { MOTION: 1, DOORBELL: 2 },
  AudioRecordingCodecType: { AAC_LC: 0, AAC_ELD: 1 },
  AudioRecordingSamplerate: {
    KHZ_8: 0,
    KHZ_16: 1,
    KHZ_24: 2,
    KHZ_32: 3,
    KHZ_44_1: 4,
    KHZ_48: 5,
  },
  AudioBitrate: { VARIABLE: 0, CONSTANT: 1 },
}
