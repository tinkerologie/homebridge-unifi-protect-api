import type { SensorChange } from '../src/accessories/event-pipeline.js'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventPipeline } from '../src/accessories/event-pipeline.js'

function loadFixture(name: string): { payload: Record<string, unknown> }[] {
  const path = fileURLToPath(new URL(`./fixtures/events/${name}.json`, import.meta.url))
  return JSON.parse(readFileSync(path, 'utf8')) as { payload: Record<string, unknown> }[]
}

function makePipeline(options: {
  trackedDevices?: ReadonlySet<string>
  isTrackedDevice?: (deviceId: string) => boolean
  failsafeMs?: number
  onChanges?: (changes: readonly SensorChange[]) => void
  onError?: (error: unknown) => void
} = {}) {
  const batches: (readonly SensorChange[])[] = []
  const errors: unknown[] = []
  const pipeline = new EventPipeline({
    isTrackedDevice: options.isTrackedDevice
      ?? (options.trackedDevices
        ? id => options.trackedDevices!.has(id)
        : () => true),
    onChanges: (changes) => {
      batches.push(changes)
      options.onChanges?.(changes)
    },
    onError: (error) => {
      errors.push(error)
      options.onError?.(error)
    },
    failsafeMs: options.failsafeMs,
  })
  return {
    pipeline,
    batches,
    errors,
    changes: () => batches.flat(),
  }
}

describe('eventPipeline', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('never throws or emits on malformed or unknown frames', () => {
    const { pipeline, batches, errors } = makePipeline()
    for (const bad of [
      null,
      undefined,
      0,
      'x',
      [],
      {},
      { item: null },
      {
        item: { type: 5 },
      },
      { type: 'add' },
      {
        type: 'add',
        item: { id: '', device: 'cam1', type: 'motion' },
      },
      {
        type: 'add',
        item: { id: 'e1', device: '', type: 'motion' },
      },
      {
        type: 'add',
        item: { id: 'e1', device: 'cam1', type: 'somethingNew' },
      },
      {
        type: 'add',
        item: { id: 'e1', device: 'cam1', type: '__proto__' },
      },
    ]) {
      expect(() => pipeline.ingest(bad)).not.toThrow()
    }
    expect(batches).toEqual([])
    expect(errors).toEqual([])
    expect(pipeline.activeCount).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('drives a real captured motion event from start through end', () => {
    const frames = loadFixture('motion')
    const addFrame = frames.find(f => f.payload.type === 'add')!
    const item = addFrame.payload.item as { id: string, device: string }
    const endFrame = frames.find(f =>
      f.payload.type === 'update'
      && (f.payload.item as { id?: string, end?: unknown }).id === item.id
      && typeof (f.payload.item as { end?: unknown }).end === 'number',
    )!
    // Confirm the captured fixture omits `end` on in-progress events.
    expect(Object.hasOwn(item, 'end')).toBe(false)

    const { pipeline, batches } = makePipeline()
    pipeline.ingest(addFrame.payload)
    expect(batches).toEqual([
      [
        { deviceId: item.device, subtype: 'motion', active: true },
      ],
    ])
    expect(pipeline.activeCount).toBe(1)

    pipeline.ingest(endFrame.payload)
    expect(batches).toEqual([
      [
        { deviceId: item.device, subtype: 'motion', active: true },
      ],
      [
        { deviceId: item.device, subtype: 'motion', active: false },
      ],
    ])
    expect(pipeline.activeCount).toBe(0)
  })

  it('maps a real smartDetectZone (person) event to motion plus detect-person', () => {
    const frame = loadFixture('smart-detect').find(f => f.payload.type === 'add')!
    const item = frame.payload.item as { device: string, smartDetectTypes: unknown }
    expect(Array.isArray(item.smartDetectTypes)).toBe(true)

    const { pipeline, batches } = makePipeline()
    pipeline.ingest(frame.payload)
    expect(batches).toEqual([
      [
        { deviceId: item.device, subtype: 'motion', active: true },
        { deviceId: item.device, subtype: 'detect-person', active: true },
      ],
    ])
  })

  it('maps all three smart-detect channels and deduplicates repeated types', () => {
    for (const type of ['smartDetectZone', 'smartDetectLine', 'smartDetectLoiterZone']) {
      const { pipeline, batches } = makePipeline()
      pipeline.ingest({
        type: 'add',
        item: {
          id: `e-${type}`,
          device: 'cam1',
          type,
          start: 1,
          smartDetectTypes: [
            'person',
            'vehicle',
            'person',
            42,
            'animal',
            'package',
            'licensePlate',
            'face',
          ],
        },
      })
      expect(batches[0]?.map(c => c.subtype), type).toEqual([
        'motion',
        'detect-person',
        'detect-vehicle',
        'detect-animal',
        'detect-package',
        'detect-licensePlate',
        'detect-face',
      ])
    }
  })

  it('maps only smoke and CO from smartAudioDetect and drops unsupported audio types', () => {
    const { pipeline, batches } = makePipeline()
    pipeline.ingest({
      type: 'add',
      item: {
        id: 'a1',
        device: 'cam1',
        type: 'smartAudioDetect',
        start: 1,
        smartDetectTypes: [
          'alrmSmoke',
          'alrmBark',
          'alrmCmonx',
          'alrmCarHorn',
        ],
      },
    })
    expect(batches).toEqual([
      [
        { deviceId: 'cam1', subtype: 'audio-alrmSmoke', active: true },
        { deviceId: 'cam1', subtype: 'audio-alrmCmonx', active: true },
      ],
    ])

    // Only unsupported audio types -> no event tracked, no changes emitted.
    pipeline.ingest({
      type: 'add',
      item: {
        id: 'a2',
        device: 'cam1',
        type: 'smartAudioDetect',
        start: 1,
        smartDetectTypes: ['alrmBark', 'alrmGlassBreak'],
      },
    })
    expect(batches).toHaveLength(1)
    expect(pipeline.activeCount).toBe(1)
  })

  it('drops unknown smart-detect types without throwing while keeping motion active', () => {
    const { pipeline, batches } = makePipeline()
    pipeline.ingest({
      type: 'add',
      item: {
        id: 'e1',
        device: 'cam1',
        type: 'smartDetectZone',
        start: 1,
        smartDetectTypes: ['teleporter'],
      },
    })
    expect(batches).toEqual([
      [
        { deviceId: 'cam1', subtype: 'motion', active: true },
      ],
    ])

    pipeline.ingest({
      type: 'add',
      item: {
        id: 'e2',
        device: 'cam2',
        type: 'smartDetectZone',
        start: 1,
        smartDetectTypes: 'not-an-array',
      },
    })
    expect(batches[1]).toEqual([
      { deviceId: 'cam2', subtype: 'motion', active: true },
    ])
  })

  it('treats an explicit end: null defensively as an active start', () => {
    const { pipeline, batches } = makePipeline()
    pipeline.ingest({
      type: 'add',
      item: {
        id: 'e8',
        device: 'cam1',
        type: 'motion',
        start: 1,
        end: null,
      },
    })
    expect(batches).toEqual([
      [
        { deviceId: 'cam1', subtype: 'motion', active: true },
      ],
    ])
    expect(pipeline.activeCount).toBe(1)
  })

  it('reference-counts overlapping events and only clears a subtype when every holder ends', () => {
    const { pipeline, batches } = makePipeline()
    pipeline.ingest({
      type: 'add',
      item: {
        id: 'e1',
        device: 'cam1',
        type: 'smartDetectZone',
        smartDetectTypes: ['person'],
      },
    })
    // Second overlapping event on a different channel holding the same subtypes: no transitions.
    pipeline.ingest({
      type: 'add',
      item: {
        id: 'e2',
        device: 'cam1',
        type: 'smartDetectLine',
        smartDetectTypes: ['person'],
      },
    })
    expect(batches).toHaveLength(1)

    // Ending e1 keeps both motion and detect-person active while e2 still holds them.
    pipeline.ingest({
      type: 'update',
      item: {
        id: 'e1',
        device: 'cam1',
        type: 'smartDetectZone',
        smartDetectTypes: ['person'],
        end: 2,
      },
    })
    expect(batches).toHaveLength(1)

    // Ending e2 clears both subtypes.
    pipeline.ingest({
      type: 'update',
      item: {
        id: 'e2',
        device: 'cam1',
        type: 'smartDetectLine',
        smartDetectTypes: ['person'],
        end: 3,
      },
    })
    expect(batches).toHaveLength(2)
    expect(batches[1]).toEqual([
      { deviceId: 'cam1', subtype: 'motion', active: false },
      { deviceId: 'cam1', subtype: 'detect-person', active: false },
    ])
    expect(pipeline.activeCount).toBe(0)
  })

  it('does not double-count a duplicate start for one event id', () => {
    const { pipeline, batches } = makePipeline()
    const start = {
      type: 'add',
      item: { id: 'e1', device: 'cam1', type: 'motion' },
    }
    pipeline.ingest(start)
    pipeline.ingest(start)
    expect(batches).toHaveLength(1)

    pipeline.ingest({
      type: 'update',
      item: {
        id: 'e1',
        device: 'cam1',
        type: 'motion',
        end: 2,
      },
    })
    expect(batches).toHaveLength(2)
    expect(batches[1]).toEqual([
      { deviceId: 'cam1', subtype: 'motion', active: false },
    ])
  })

  it('deduplicates redelivered ends per event id across interleaved events', () => {
    const { pipeline, batches } = makePipeline()
    pipeline.ingest({
      type: 'add',
      item: { id: 'e1', device: 'cam1', type: 'motion' },
    })
    pipeline.ingest({
      type: 'update',
      item: {
        id: 'e1',
        device: 'cam1',
        type: 'motion',
        end: 2,
      },
    })
    pipeline.ingest({
      type: 'add',
      item: { id: 'e2', device: 'cam1', type: 'motion' },
    })
    // Redelivered e1 ends must not touch e2's holder.
    pipeline.ingest({
      type: 'update',
      item: {
        id: 'e1',
        device: 'cam1',
        type: 'motion',
        end: 2,
      },
    })
    pipeline.ingest({
      type: 'update',
      item: {
        id: 'e1',
        device: 'cam1',
        type: 'motion',
        end: 2,
      },
    })
    expect(batches).toHaveLength(3)

    pipeline.ingest({
      type: 'update',
      item: {
        id: 'e2',
        device: 'cam1',
        type: 'motion',
        end: 4,
      },
    })
    expect(batches).toHaveLength(4)
    expect(batches[3]).toEqual([
      { deviceId: 'cam1', subtype: 'motion', active: false },
    ])
  })

  it('handles momentary events through holder accounting without leaving timers behind', () => {
    const { pipeline, batches } = makePipeline({ failsafeMs: 1000 })
    // Unheld momentary emits on-then-off and leaves zero timers.
    pipeline.ingest({
      type: 'add',
      item: {
        id: 'm1',
        device: 'cam1',
        type: 'motion',
        start: 1,
        end: 2,
      },
    })
    expect(batches).toEqual([
      [
        { deviceId: 'cam1', subtype: 'motion', active: true },
        { deviceId: 'cam1', subtype: 'motion', active: false },
      ],
    ])
    expect(vi.getTimerCount()).toBe(0)
    expect(pipeline.activeCount).toBe(0)

    // Momentary arriving while another event holds the subtype changes nothing.
    pipeline.ingest({
      type: 'add',
      item: { id: 'e1', device: 'cam1', type: 'motion' },
    })
    pipeline.ingest({
      type: 'add',
      item: {
        id: 'm2',
        device: 'cam1',
        type: 'motion',
        end: 3,
      },
    })
    // Duplicate momentary for an already-active event id also changes nothing.
    pipeline.ingest({
      type: 'add',
      item: {
        id: 'e1',
        device: 'cam1',
        type: 'motion',
        end: 4,
      },
    })
    expect(batches).toHaveLength(2)

    pipeline.ingest({
      type: 'update',
      item: {
        id: 'e1',
        device: 'cam1',
        type: 'motion',
        end: 5,
      },
    })
    expect(batches).toHaveLength(3)
    expect(batches[2]).toEqual([
      { deviceId: 'cam1', subtype: 'motion', active: false },
    ])
    expect(pipeline.activeCount).toBe(0)
  })

  it('fires a real captured ring once, stores nothing, ignores late end, and honors momentary ring', () => {
    const [press, lateEnd] = loadFixture('ring')
    const pressItem = press!.payload.item as { device: string }
    const { pipeline, batches } = makePipeline()

    pipeline.ingest(press!.payload)
    expect(batches).toEqual([
      [
        { deviceId: pressItem.device, subtype: 'ring', active: true },
      ],
    ])
    expect(pipeline.activeCount).toBe(0)
    expect(vi.getTimerCount()).toBe(0)

    // Late end frame (~302s later on hardware) must not fire a second press.
    pipeline.ingest(lateEnd!.payload)
    expect(batches).toHaveLength(1)

    // An `add` ring already carrying an `end` (momentary) still fires once.
    pipeline.ingest({
      type: 'add',
      item: {
        id: 'r2',
        device: 'cam1',
        type: 'ring',
        start: 1,
        end: 2,
      },
    })
    expect(batches).toHaveLength(2)
    expect(batches[1]).toEqual([
      { deviceId: 'cam1', subtype: 'ring', active: true },
    ])
    expect(pipeline.activeCount).toBe(0)
  })

  it('filters unexposed devices before tracking so zero timers or entries leak', () => {
    const tracked = new Set(['cam1'])
    const { pipeline, batches } = makePipeline({ trackedDevices: tracked, failsafeMs: 1000 })

    pipeline.ingest({
      type: 'add',
      item: { id: 'u1', device: 'unexposed', type: 'motion' },
    })
    pipeline.ingest({
      type: 'add',
      item: { id: 'u2', device: 'unexposed', type: 'ring' },
    })
    expect(batches).toEqual([])
    expect(pipeline.activeCount).toBe(0)
    expect(vi.getTimerCount()).toBe(0)

    // A tracked camera removed mid-event still releases its active entry and timer on end.
    pipeline.ingest({
      type: 'add',
      item: { id: 'e1', device: 'cam1', type: 'motion' },
    })
    expect(pipeline.activeCount).toBe(1)
    expect(vi.getTimerCount()).toBe(1)

    tracked.delete('cam1')
    pipeline.ingest({
      type: 'update',
      item: {
        id: 'e1',
        device: 'cam1',
        type: 'motion',
        end: 2,
      },
    })
    expect(pipeline.activeCount).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    // No change emitted for a device that is no longer tracked.
    expect(batches).toHaveLength(1)
  })

  it('clears a stranded event via onChanges when the failsafe expires', () => {
    const { pipeline, batches } = makePipeline({ failsafeMs: 1000 })
    pipeline.ingest({
      type: 'add',
      item: { id: 'e1', device: 'cam1', type: 'motion' },
    })
    expect(pipeline.activeCount).toBe(1)

    vi.advanceTimersByTime(1001)

    expect(batches).toEqual([
      [
        { deviceId: 'cam1', subtype: 'motion', active: true },
      ],
      [
        { deviceId: 'cam1', subtype: 'motion', active: false },
      ],
    ])
    expect(pipeline.activeCount).toBe(0)
  })

  it('drops the failsafe clear silently if the device was untracked before expiry', () => {
    const tracked = new Set(['cam1'])
    const { pipeline, batches } = makePipeline({ trackedDevices: tracked, failsafeMs: 1000 })
    pipeline.ingest({
      type: 'add',
      item: { id: 'e1', device: 'cam1', type: 'motion' },
    })
    expect(batches).toHaveLength(1)

    tracked.delete('cam1')
    vi.advanceTimersByTime(1001)

    expect(pipeline.activeCount).toBe(0)
    expect(batches).toHaveLength(1)
  })

  it('clearAll deactivates every open event and cancels its failsafe timer', () => {
    const { pipeline, batches } = makePipeline({ failsafeMs: 1000 })
    pipeline.ingest({
      type: 'add',
      item: { id: 'e1', device: 'cam1', type: 'motion' },
    })
    pipeline.ingest({
      type: 'add',
      item: {
        id: 'e2',
        device: 'cam2',
        type: 'smartDetectZone',
        smartDetectTypes: ['person'],
      },
    })
    expect(vi.getTimerCount()).toBe(2)

    pipeline.clearAll()

    expect(pipeline.activeCount).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    expect(batches[2]).toEqual([
      { deviceId: 'cam1', subtype: 'motion', active: false },
      { deviceId: 'cam2', subtype: 'motion', active: false },
      { deviceId: 'cam2', subtype: 'detect-person', active: false },
    ])
  })

  it('stop cancels timers and makes subsequent ingests no-ops', () => {
    const { pipeline, batches } = makePipeline({ failsafeMs: 1000 })
    pipeline.ingest({
      type: 'add',
      item: { id: 'e1', device: 'cam1', type: 'motion' },
    })
    expect(vi.getTimerCount()).toBe(1)

    pipeline.stop()
    expect(vi.getTimerCount()).toBe(0)
    expect(pipeline.activeCount).toBe(0)

    vi.advanceTimersByTime(5000)
    pipeline.ingest({
      type: 'add',
      item: { id: 'e2', device: 'cam1', type: 'motion' },
    })
    expect(batches).toHaveLength(1)
  })

  it('catches exceptions from onChanges, isTrackedDevice, and onError across ingest, clearAll, and failsafe', () => {
    const boom = new Error('subscriber failed')
    const { pipeline, errors } = makePipeline({
      failsafeMs: 1000,
      onChanges: () => {
        throw boom
      },
    })

    // Ingest path: never throws.
    expect(() => pipeline.ingest({
      type: 'add',
      item: { id: 'e1', device: 'cam1', type: 'motion' },
    })).not.toThrow()
    expect(errors).toEqual([boom])

    // Failsafe timer path: never causes an uncaught exception.
    expect(() => vi.advanceTimersByTime(1001)).not.toThrow()
    expect(errors).toEqual([boom, boom])

    // clearAll path: never throws.
    pipeline.ingest({
      type: 'add',
      item: { id: 'e2', device: 'cam1', type: 'motion' },
    })
    expect(() => pipeline.clearAll()).not.toThrow()
    expect(errors).toHaveLength(4)

    // Throwing isTrackedDevice and throwing onError are both contained.
    const guarded = new EventPipeline({
      isTrackedDevice: () => {
        throw new Error('tracker check failed')
      },
      onChanges: () => {},
      onError: () => {
        throw new Error('logger failed')
      },
    })
    expect(() => guarded.ingest({
      type: 'add',
      item: { id: 'e3', device: 'cam1', type: 'motion' },
    })).not.toThrow()
  })

  describe('driven from real captured hardware frames (test/fixtures/events/end-frames.json)', () => {
    it('ends every distinct stateful event id exactly once across 2x and 3x duplicate end redeliveries', () => {
      const frames = loadFixture('end-frames')
      const seen = new Set<string>()
      const offsByEvent = new Map<string, SensorChange[]>()
      let currentEventId = ''

      const { pipeline } = makePipeline({
        onChanges: (changes) => {
          const offs = changes.filter(c => !c.active)
          if (offs.length) {
            offsByEvent.set(currentEventId, [
              ...(offsByEvent.get(currentEventId) ?? []),
              ...offs,
            ])
          }
        },
      })

      for (const frame of frames) {
        const item = frame.payload.item as { id: string, type: string }
        currentEventId = item.id
        if (item.type !== 'ring' && !seen.has(item.id)) {
          seen.add(item.id)
          // Synthesize the matching start immediately before the first end frame
          // for this event id, matching the non-overlapping capture window.
          const { end: _end, ...startItem } = item as Record<string, unknown>
          pipeline.ingest({ type: 'add', item: startItem })
        }
        pipeline.ingest(frame.payload)
      }

      expect(offsByEvent.size).toBe(seen.size)
      for (const [eventId, offs] of offsByEvent) {
        const unique = new Set(offs.map(o => `${o.deviceId}:${o.subtype}`))
        expect(unique.size, eventId).toBe(offs.length)
      }
      expect(pipeline.activeCount).toBe(0)
    })
  })
})
