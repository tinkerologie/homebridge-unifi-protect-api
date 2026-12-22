import type { CachedAccessory, DiscoveredDevice } from '../src/reconciler.js'
import { describe, expect, it, vi } from 'vitest'
import { CONFIRM_REMOVAL_MS, deviceLabelFor, InventoryReconciler } from '../src/reconciler.js'

const uuidFor = (id: string) => `uuid-${id}`

function makeCached(entries: CachedAccessory[]): Map<string, CachedAccessory> {
  return new Map(entries.map(entry => [entry.uuid, entry]))
}

describe('deviceLabelFor', () => {
  it('sanitizes control, bidi, and line-separator characters and keeps ordinary names intact', () => {
    expect(deviceLabelFor({ id: 'cam1', name: 'Front Door 2', modelKey: 'camera' })).toBe('Front Door 2')
    expect(deviceLabelFor({
      id: 'cam1',
      name: 'Cam\nera\u001B]0;pwned\u0007',
      modelKey: 'camera',
    })).toBe('Cam era ]0;pwned')
    expect(deviceLabelFor({
      id: 'cam1',
      name: 'Gate\u202Ereverse\u2066d\u2069\u2028name next',
      modelKey: 'camera',
    })).toBe('Gate reverse d name next')
  })

  it('falls back to a sanitized Protect <modelKey> <id> label when name is absent or blank', () => {
    expect(deviceLabelFor({ id: 'cam1', name: null, modelKey: 'camera' })).toBe('Protect camera cam1')
    expect(deviceLabelFor({ id: 'cam1', name: 42 as unknown as string, modelKey: 'camera' })).toBe('Protect camera cam1')
    expect(deviceLabelFor({
      id: 'cam1\u001B]0;x',
      name: '\u001B\u001B',
      modelKey: 'camera\nreboot',
    })).toBe('Protect camera reboot cam1 ]0;x')
  })

  it('bounds labels to 64 characters without splitting surrogate pairs or leaving trailing spaces', () => {
    expect(deviceLabelFor({
      id: 'cam1',
      name: 'A'.repeat(90),
      modelKey: 'camera',
    })).toBe('A'.repeat(64))
    expect(deviceLabelFor({
      id: 'x'.repeat(90),
      modelKey: 'camera',
    })).toBe(`Protect camera ${'x'.repeat(49)}`)
    expect(deviceLabelFor({ id: 'emoji', name: `${'A'.repeat(63)}😀`, modelKey: 'camera' })).toBe('A'.repeat(63))
    expect(deviceLabelFor({ id: 'spaces', name: `${'A'.repeat(62)}  suffix`, modelKey: 'camera' })).toBe('A'.repeat(62))
  })
})

describe('inventoryReconciler', () => {
  it('diffs discovered devices into register and sync actions with rename detection', () => {
    const reconciler = new InventoryReconciler({
      uuidFor,
      isExposed: () => true,
    })

    const existing = makeCached([
      { uuid: 'uuid-cam1', displayName: 'Doorbell', deviceId: 'cam1' },
      { uuid: 'uuid-cam2', displayName: 'Old Garage', deviceId: 'cam2' },
    ])
    const devices: DiscoveredDevice[] = [
      { id: 'cam1', name: 'Doorbell', modelKey: 'camera' },
      { id: 'cam2', name: 'Garage', modelKey: 'camera' },
      { id: 'light1', name: 'Floodlight', modelKey: 'light' },
    ]

    const plan = reconciler.reconcile(devices, existing)

    expect(plan.preservedAllDueToEmptyInventory).toBe(false)
    expect(plan.skippedWithoutId).toBe(0)
    expect(plan.register).toEqual([
      { uuid: 'uuid-light1', device: devices[2], label: 'Floodlight' },
    ])
    expect(plan.sync).toEqual([
      {
        uuid: 'uuid-cam1',
        device: devices[0],
        label: 'Doorbell',
        renamed: false,
      },
      {
        uuid: 'uuid-cam2',
        device: devices[1],
        label: 'Garage',
        renamed: true,
      },
    ])
    expect(plan.unregister).toEqual([])
    expect(plan.deferred).toEqual([])
  })

  it('skips devices without a usable string id and counts them', () => {
    const reconciler = new InventoryReconciler({
      uuidFor,
      isExposed: () => true,
    })

    const plan = reconciler.reconcile([
      { id: '', name: 'Blank', modelKey: 'camera' },
      { name: 'Missing', modelKey: 'camera' } as unknown as DiscoveredDevice,
      { id: 'cam1', name: 'Doorbell', modelKey: 'camera' },
    ], new Map())

    expect(plan.skippedWithoutId).toBe(2)
    expect(plan.register).toHaveLength(1)
    expect(plan.register[0]!.uuid).toBe('uuid-cam1')
  })

  it('preserves every cached accessory when the Console returns an empty or all-id-less inventory', () => {
    let clock = 1_000
    const reconciler = new InventoryReconciler({
      uuidFor,
      isExposed: () => true,
      confirmRemovalAfterMs: 0,
      now: () => clock,
    })
    const existing = makeCached([
      { uuid: 'uuid-cam1', displayName: 'Doorbell', deviceId: 'cam1' },
    ])

    const emptyPlan = reconciler.reconcile([], existing)
    expect(emptyPlan.preservedAllDueToEmptyInventory).toBe(true)
    expect(emptyPlan.register).toEqual([])
    expect(emptyPlan.sync).toEqual([])
    expect(emptyPlan.unregister).toEqual([])
    expect(emptyPlan.deferred).toEqual([])

    clock += 100_000
    const idlessPlan = reconciler.reconcile([
      { name: 'Broken', modelKey: 'camera' } as unknown as DiscoveredDevice,
    ], existing)
    expect(idlessPlan.preservedAllDueToEmptyInventory).toBe(true)
    expect(idlessPlan.skippedWithoutId).toBe(1)
    expect(idlessPlan.unregister).toEqual([])
  })

  it('unregisters explicitly excluded devices immediately even when every reported device is excluded', () => {
    const reconciler = new InventoryReconciler({
      uuidFor,
      isExposed: () => false,
    })
    const existing = makeCached([
      { uuid: 'uuid-cam1', displayName: 'Doorbell', deviceId: 'cam1' },
    ])

    const plan = reconciler.reconcile([
      { id: 'cam1', name: 'Doorbell', modelKey: 'camera' },
    ], existing)

    expect(plan.preservedAllDueToEmptyInventory).toBe(false)
    expect(plan.register).toEqual([])
    expect(plan.sync).toEqual([])
    expect(plan.deferred).toEqual([])
    expect(plan.unregister).toEqual([
      { uuid: 'uuid-cam1', displayName: 'Doorbell', evictDeviceId: 'cam1' },
    ])
  })

  it('defers missing accessories until the monotonic confirmation window elapses on a later pass', () => {
    let clock = 10_000
    const reconciler = new InventoryReconciler({
      uuidFor,
      isExposed: () => true,
      now: () => clock,
    })
    const survivor: DiscoveredDevice = { id: 'cam2', name: 'Garage', modelKey: 'camera' }
    const existing = makeCached([
      { uuid: 'uuid-cam1', displayName: 'Doorbell', deviceId: 'cam1' },
      { uuid: 'uuid-cam2', displayName: 'Garage', deviceId: 'cam2' },
    ])

    // Pass 1: first sighting of absence stages removal and flags newlyDeferred.
    const first = reconciler.reconcile([survivor], existing)
    expect(first.unregister).toEqual([])
    expect(first.deferred).toEqual([
      { uuid: 'uuid-cam1', displayName: 'Doorbell', newlyDeferred: true },
    ])

    // Pass 2: still inside the 60s monotonic window — kept without repeating the initial deferral notice.
    clock += CONFIRM_REMOVAL_MS - 1
    const second = reconciler.reconcile([survivor], existing)
    expect(second.unregister).toEqual([])
    expect(second.deferred).toEqual([
      { uuid: 'uuid-cam1', displayName: 'Doorbell', newlyDeferred: false },
    ])

    // Pass 3: window has elapsed — confirmed and scheduled for unregistration.
    clock += 1
    const third = reconciler.reconcile([survivor], existing)
    expect(third.deferred).toEqual([])
    expect(third.unregister).toEqual([
      { uuid: 'uuid-cam1', displayName: 'Doorbell', evictDeviceId: 'cam1' },
    ])
  })

  it('clears pending removal when a transiently missing device reappears', () => {
    let clock = 5_000
    const reconciler = new InventoryReconciler({
      uuidFor,
      isExposed: () => true,
      now: () => clock,
    })
    const cam1: DiscoveredDevice = { id: 'cam1', name: 'Doorbell', modelKey: 'camera' }
    const cam2: DiscoveredDevice = { id: 'cam2', name: 'Garage', modelKey: 'camera' }
    const existing = makeCached([
      { uuid: 'uuid-cam1', displayName: 'Doorbell', deviceId: 'cam1' },
      { uuid: 'uuid-cam2', displayName: 'Garage', deviceId: 'cam2' },
    ])

    // Missing once at t = 5_000.
    expect(reconciler.reconcile([cam2], existing).deferred[0]?.newlyDeferred).toBe(true)

    // Reappears at t = 40_000 — clears deferral.
    clock = 40_000
    expect(reconciler.reconcile([cam1, cam2], existing).deferred).toEqual([])

    // Missing again at t = 70_000 (past original 5_000 + 60_000) — must start a fresh window!
    clock = 70_000
    const again = reconciler.reconcile([cam2], existing)
    expect(again.unregister).toEqual([])
    expect(again.deferred).toEqual([
      { uuid: 'uuid-cam1', displayName: 'Doorbell', newlyDeferred: true },
    ])
  })

  it('still requires a second discovery pass when confirmRemovalAfterMs is 0', () => {
    const reconciler = new InventoryReconciler({
      uuidFor,
      isExposed: () => true,
      confirmRemovalAfterMs: 0,
      now: () => 1_000,
    })
    const survivor: DiscoveredDevice = { id: 'cam2', name: 'Garage', modelKey: 'camera' }
    const existing = makeCached([
      { uuid: 'uuid-cam1', displayName: 'Doorbell', deviceId: 'cam1' },
      { uuid: 'uuid-cam2', displayName: 'Garage', deviceId: 'cam2' },
    ])

    const first = reconciler.reconcile([survivor], existing)
    expect(first.unregister).toEqual([])
    expect(first.deferred).toEqual([
      { uuid: 'uuid-cam1', displayName: 'Doorbell', newlyDeferred: true },
    ])

    const second = reconciler.reconcile([survivor], existing)
    expect(second.unregister).toEqual([
      { uuid: 'uuid-cam1', displayName: 'Doorbell', evictDeviceId: 'cam1' },
    ])
  })

  it('does not request RTSPS URL eviction when sweeping a legacy accessory whose deviceId is still wanted', () => {
    const reconciler = new InventoryReconciler({
      uuidFor,
      isExposed: () => true,
      confirmRemovalAfterMs: 0,
      now: () => 1_000,
    })
    const doorbell: DiscoveredDevice = { id: 'cam1', name: 'Doorbell', modelKey: 'camera' }
    const existing = makeCached([
      { uuid: 'uuid-cam1', displayName: 'Doorbell', deviceId: 'cam1' },
      { uuid: 'uuid-cam1-package', displayName: 'Doorbell Package Camera', deviceId: 'cam1' },
      { uuid: 'uuid-orphan', displayName: 'Orphan' },
    ])

    reconciler.reconcile([doorbell], existing)
    const second = reconciler.reconcile([doorbell], existing)

    expect(second.unregister).toEqual([
      { uuid: 'uuid-cam1-package', displayName: 'Doorbell Package Camera', evictDeviceId: undefined },
      { uuid: 'uuid-orphan', displayName: 'Orphan', evictDeviceId: undefined },
    ])
  })

  it('prunes stale pending-removal entries when a deferred accessory leaves the cache externally', () => {
    let clock = 1_000
    const reconciler = new InventoryReconciler({
      uuidFor,
      isExposed: () => true,
      now: () => clock,
    })
    const survivor: DiscoveredDevice = { id: 'cam2', name: 'Garage', modelKey: 'camera' }
    const withMissing = makeCached([
      { uuid: 'uuid-cam1', displayName: 'Doorbell', deviceId: 'cam1' },
      { uuid: 'uuid-cam2', displayName: 'Garage', deviceId: 'cam2' },
    ])

    reconciler.reconcile([survivor], withMissing)
    // Now cam1 is gone from the existing cache.
    const withoutCam1 = makeCached([
      { uuid: 'uuid-cam2', displayName: 'Garage', deviceId: 'cam2' },
    ])
    clock += 10_000
    reconciler.reconcile([survivor], withoutCam1)

    // If cam1 ever re-enters existing later and goes missing again, it gets a fresh window.
    clock += CONFIRM_REMOVAL_MS
    const later = reconciler.reconcile([survivor], withMissing)
    expect(later.unregister).toEqual([])
    expect(later.deferred).toEqual([
      { uuid: 'uuid-cam1', displayName: 'Doorbell', newlyDeferred: true },
    ])
  })

  it('uses a monotonic clock by default so an NTP wall-clock jump cannot satisfy the confirmation window', () => {
    vi.useFakeTimers({
      toFake: ['Date', 'performance'],
    })
    try {
      const reconciler = new InventoryReconciler({
        uuidFor,
        isExposed: () => true,
      })
      const survivor: DiscoveredDevice = { id: 'cam2', name: 'Garage', modelKey: 'camera' }
      const existing = makeCached([
        { uuid: 'uuid-cam1', displayName: 'Doorbell', deviceId: 'cam1' },
        { uuid: 'uuid-cam2', displayName: 'Garage', deviceId: 'cam2' },
      ])

      expect(reconciler.reconcile([survivor], existing).unregister).toEqual([])

      // Wall clock jumps an hour forward via NTP; monotonic uptime does not.
      vi.setSystemTime(Date.now() + 3_600_000)
      expect(reconciler.reconcile([survivor], existing).unregister).toEqual([])

      // Real monotonic uptime advances past the 60s window.
      vi.advanceTimersByTime(CONFIRM_REMOVAL_MS + 1_000)
      expect(reconciler.reconcile([survivor], existing).unregister).toEqual([
        { uuid: 'uuid-cam1', displayName: 'Doorbell', evictDeviceId: 'cam1' },
      ])
    }
    finally {
      vi.useRealTimers()
    }
  })
})
