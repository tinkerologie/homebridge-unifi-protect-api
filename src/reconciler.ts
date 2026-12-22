import { boundedName, safeText } from './accessories/accessory-helpers.js'

/**
 * How long a Bridged Accessory must stay missing from the Console inventory
 * before it is unregistered. Comfortably longer than a Console reboot's
 * enumeration window, and short enough that a genuinely deleted camera leaves
 * HomeKit the same day.
 */
export const CONFIRM_REMOVAL_MS = 60_000

/** The fields inventory reconciliation needs. `name` is nullable on the wire. */
export interface DiscoveredDevice {
  id: string
  name?: string | null
  modelKey: string
  /**
   * Whether this camera has the downward-facing Package Lens. A TOP-LEVEL
   * camera property, not a `featureFlags` entry — `cameraSchema` marks it
   * required — so it arrives with every inventory read and needs no probe.
   * Optional here only because `validate` degrades to the raw payload.
   */
  hasPackageCamera?: boolean
  /**
   * Device connectivity state reported by the Console (`CONNECTED`,
   * `CONNECTING`, `DISCONNECTED`). Optional because `validate` degrades to the
   * raw payload when a schema does not match.
   */
  state?: string
  /**
   * Feature flags. `hasSpeaker` lives HERE, not top-level — unlike
   * `hasPackageCamera`. Optional and loosely typed because `validate` degrades
   * to the raw payload when the schema does not match.
   */
  featureFlags?: { hasSpeaker?: boolean, hasLedStatus?: boolean }
}

/** Snapshot of a currently cached Bridged Accessory fed into reconciliation. */
export interface CachedAccessory {
  uuid: string
  displayName: string
  /** Underlying Protect device id from `accessory.context.device`, when present. */
  deviceId?: string
}

export interface RegisterAction {
  uuid: string
  device: DiscoveredDevice
  label: string
}

export interface SyncAction {
  uuid: string
  device: DiscoveredDevice
  label: string
  renamed: boolean
}

export interface UnregisterAction {
  uuid: string
  displayName: string
  /**
   * Protect device id whose cached RTSPS URLs should be evicted, or `undefined`
   * if no device id is known or another wanted Bridged Accessory still uses it
   * (for example, sweeping a stale v1.x separate package accessory while the
   * Doorbell itself remains live).
   */
  evictDeviceId?: string
}

export interface DeferredRemoval {
  uuid: string
  displayName: string
  /** True only on the first pass that observed this accessory missing, so callers log once. */
  newlyDeferred: boolean
}

export interface ReconcilePlan {
  register: RegisterAction[]
  sync: SyncAction[]
  unregister: UnregisterAction[]
  deferred: DeferredRemoval[]
  skippedWithoutId: number
  preservedAllDueToEmptyInventory: boolean
}

export interface InventoryReconcilerOptions {
  /** Maps a Protect device id to its stable HomeKit Bridged Accessory UUID. */
  uuidFor: (deviceId: string) => string
  /** Returns whether the user's current config exposes the given Protect device id. */
  isExposed: (deviceId: string) => boolean
  /**
   * Monotonic duration (ms) a missing Bridged Accessory must remain absent
   * before unregistration is confirmed. Defaults to `CONFIRM_REMOVAL_MS` (60s).
   */
  confirmRemovalAfterMs?: number
  /**
   * Injectable monotonic clock reading (ms). Defaults to `performance.now()` —
   * NEVER `Date.now()`: a Raspberry Pi without a battery-backed RTC boots with
   * a stale clock and NTP steps the wall clock forward within the first minute
   * of uptime, which would otherwise satisfy the confirmation gate instantly.
   */
  now?: () => number
}

/**
 * Builds a sanitized, HomeKit-safe (<= 64 code units, surrogate-safe) display
 * label for a discovered Protect device.
 */
export function deviceLabelFor(device: DiscoveredDevice): string {
  // `typeof`, not `?.`: `validate` degrades to the raw payload, so `name` is
  // only probably a string, and a method call on a number would throw inside a
  // fire-and-forget discovery.
  const named = typeof device.name === 'string'
    ? safeText(device.name)
    : ''
  // The fallback interpolates Console-supplied values too, and this label
  // becomes `accessory.displayName` — which HomeKit renders, where the log
  // wrapper cannot reach.
  return boundedName(named || safeText(`Protect ${device.modelKey} ${device.id}`), 64)
}

/**
 * In-process inventory reconciliation state machine.
 *
 * Diffs a Console inventory snapshot against the currently cached Bridged
 * Accessories into explicit `register`, `sync`, and `unregister` actions while
 * enforcing:
 * - the empty-inventory protection floor (both `[]` and all-id-less payloads),
 * - immediate removal for explicitly unexposed devices (`expose: false`), and
 * - monotonic delayed-removal confirmation so a Console answering mid-reboot
 *   with a partial inventory never wipes HomeKit rooms, scenes, or automations.
 */
export class InventoryReconciler {
  private readonly uuidFor: (deviceId: string) => string
  private readonly isExposed: (deviceId: string) => boolean
  private readonly confirmRemovalAfterMs: number
  private readonly now: () => number
  /**
   * UUID -> monotonic clock reading from when the accessory first went missing.
   *
   * Deliberately a monotonic elapsed-time gate rather than a discovery counter:
   * both WebSocket channels emit `resyncRequired` independently on reconnect,
   * so back-to-back discoveries can arrive seconds apart during a single
   * partial-inventory window.
   */
  private readonly pendingRemoval = new Map<string, number>()

  constructor(options: InventoryReconcilerOptions) {
    this.uuidFor = options.uuidFor
    this.isExposed = options.isExposed
    this.confirmRemovalAfterMs = options.confirmRemovalAfterMs ?? CONFIRM_REMOVAL_MS
    this.now = options.now ?? (() => performance.now())
  }

  reconcile(
    devices: readonly DiscoveredDevice[],
    existing: ReadonlyMap<string, CachedAccessory>,
  ): ReconcilePlan {
    const wanted = new Map<string, { device: DiscoveredDevice, label: string }>()
    // Every device the Console actually reported, before the expose filter.
    const reported = new Set<string>()
    let usable = 0
    let skippedWithoutId = 0

    for (const device of devices) {
      // `validate` degrades to the raw payload on a schema mismatch, so `id` is
      // only probably a string. `hap.uuid.generate(undefined)` throws inside
      // crypto, and discovery runs off a fire-and-forget promise.
      if (typeof device.id !== 'string' || device.id === '') {
        skippedWithoutId++
        continue
      }
      usable++
      const uuid = this.uuidFor(device.id)
      reported.add(uuid)
      // Counted before the expose filter: flipping every device to
      // `expose: false` is a legitimate removal and must still unregister.
      if (!this.isExposed(device.id))
        continue
      wanted.set(uuid, {
        device,
        label: deviceLabelFor(device),
      })
    }

    const register: RegisterAction[] = []
    const sync: SyncAction[] = []

    for (const [uuid, { device, label }] of wanted) {
      const cached = existing.get(uuid)
      if (cached) {
        sync.push({
          uuid,
          device,
          label,
          renamed: cached.displayName !== label,
        })
      }
      else {
        register.push({ uuid, device, label })
      }
    }

    // Drop stale pending-removal records for UUIDs no longer in the cache.
    for (const uuid of this.pendingRemoval.keys()) {
      if (!existing.has(uuid))
        this.pendingRemoval.delete(uuid)
    }

    // Belt to the client's braces. An inventory that is empty while the cache is
    // not is far more likely a Console answering during a reboot than a user who
    // deleted every device at once — and unregistering is irreversible: HomeKit
    // rooms, scenes and automations do not come back.
    // `usable`, not `devices.length` — an array of id-less objects is just as
    // broken a response as an empty one, and would wipe the cache identically.
    if (usable === 0 && existing.size > 0) {
      return {
        register,
        sync,
        unregister: [],
        deferred: [],
        skippedWithoutId,
        preservedAllDueToEmptyInventory: true,
      }
    }

    const unregister: UnregisterAction[] = []
    const deferred: DeferredRemoval[] = []
    const now = this.now()

    for (const [uuid, cached] of existing) {
      if (wanted.has(uuid)) {
        // Back in the inventory — whatever made it vanish was transient.
        this.pendingRemoval.delete(uuid)
        continue
      }

      // Still reported by the Console, just filtered out by `expose: false`.
      // That is the user's own explicit instruction, not a partial inventory,
      // so it takes effect now — deferring it would strand the accessory until
      // some unrelated event happened to trigger a second discovery.
      if (!reported.has(uuid)) {
        const firstMissed = this.pendingRemoval.get(uuid)
        if (firstMissed === undefined) {
          this.pendingRemoval.set(uuid, now)
          deferred.push({ uuid, displayName: cached.displayName, newlyDeferred: true })
          continue
        }
        if (now - firstMissed < this.confirmRemovalAfterMs) {
          deferred.push({ uuid, displayName: cached.displayName, newlyDeferred: false })
          continue
        }
      }

      this.pendingRemoval.delete(uuid)
      const evictDeviceId = typeof cached.deviceId === 'string' && !wanted.has(this.uuidFor(cached.deviceId))
        ? cached.deviceId
        : undefined
      unregister.push({
        uuid,
        displayName: cached.displayName,
        evictDeviceId,
      })
    }

    return {
      register,
      sync,
      unregister,
      deferred,
      skippedWithoutId,
      preservedAllDueToEmptyInventory: false,
    }
  }
}
