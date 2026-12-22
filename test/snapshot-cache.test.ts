import type { ChildProcess } from 'node:child_process'
import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { raceWithAbort } from '../src/protect/abort.js'
import { SnapshotCache } from '../src/protect/snapshot-cache.js'

const JPEG_A = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x01])
const JPEG_B = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x02])
const KEYFRAME_MP4 = Buffer.from('00000018ftypisom', 'utf8')
const KEYFRAME_JPEG = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x03])

function makeLog() {
  return {
    warn: vi.fn(),
    debug: vi.fn(),
  }
}

interface FakeFfmpegChild extends EventEmitter {
  stdin: EventEmitter & { write: ReturnType<typeof vi.fn>, end: ReturnType<typeof vi.fn> }
  stdout: EventEmitter
  stderr: EventEmitter
  kill: ReturnType<typeof vi.fn>
}

function makeFakeChild(): FakeFfmpegChild {
  const child = new EventEmitter() as FakeFfmpegChild
  child.stdin = Object.assign(new EventEmitter(), {
    write: vi.fn(),
    end: vi.fn(),
  })
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kill = vi.fn(() => true)
  return child
}

describe('snapshotCache', () => {
  it('fetches from the Console, caches within the TTL, and refetches after TTL expiry', async () => {
    let time = 1000
    const getSnapshot = vi.fn()
      .mockResolvedValueOnce(JPEG_A)
      .mockResolvedValueOnce(JPEG_B)
    const cache = new SnapshotCache({
      client: { getSnapshot },
      log: makeLog(),
      now: () => time,
      ttlMs: 2_000,
    })

    const first = await cache.getSnapshot({
      deviceId: 'cam1',
      label: 'Driveway',
      width: 1280,
      height: 720,
    })
    expect(first).toBe(JPEG_A)
    expect(getSnapshot).toHaveBeenCalledTimes(1)
    expect(getSnapshot).toHaveBeenCalledWith('cam1', {})

    time += 1_999
    const cached = await cache.getSnapshot({
      deviceId: 'cam1',
      label: 'Driveway',
      width: 1280,
      height: 720,
    })
    expect(cached).toBe(JPEG_A)
    expect(getSnapshot).toHaveBeenCalledTimes(1)

    time += 2
    const fresh = await cache.getSnapshot({
      deviceId: 'cam1',
      label: 'Driveway',
      width: 1280,
      height: 720,
    })
    expect(fresh).toBe(JPEG_B)
    expect(getSnapshot).toHaveBeenCalledTimes(2)
  })

  it('keeps main and package channels isolated per camera', async () => {
    const getSnapshot = vi.fn(async (_id: string, opts?: { channel?: string }) =>
      opts?.channel === 'package'
        ? JPEG_B
        : JPEG_A)
    const cache = new SnapshotCache({
      client: { getSnapshot },
      log: makeLog(),
    })

    const main = await cache.getSnapshot({
      deviceId: 'cam1',
      label: 'Doorbell',
      width: 1280,
      height: 720,
    })
    const pkg = await cache.getSnapshot({
      deviceId: 'cam1',
      label: 'Doorbell Package',
      channel: 'package',
      width: 1600,
      height: 1200,
    })

    expect(main).toBe(JPEG_A)
    expect(pkg).toBe(JPEG_B)
    expect(getSnapshot).toHaveBeenNthCalledWith(1, 'cam1', {})
    expect(getSnapshot).toHaveBeenNthCalledWith(2, 'cam1', { channel: 'package' })
  })

  it('coalesces concurrent misses into one Console request', async () => {
    let release!: (buf: Buffer) => void
    const getSnapshot = vi.fn(() => new Promise<Buffer>((resolve) => {
      release = resolve
    }))
    const cache = new SnapshotCache({
      client: { getSnapshot },
      log: makeLog(),
    })

    const p1 = cache.getSnapshot({
      deviceId: 'cam1',
      label: 'Driveway',
      width: 640,
      height: 360,
    })
    const p2 = cache.getSnapshot({
      deviceId: 'cam1',
      label: 'Driveway',
      width: 1280,
      height: 720,
    })
    expect(getSnapshot).toHaveBeenCalledTimes(1)

    release(JPEG_A)
    expect(await Promise.all([p1, p2])).toEqual([JPEG_A, JPEG_A])
  })

  it('honors an already-aborted signal without calling the Console', async () => {
    const getSnapshot = vi.fn(async () => JPEG_A)
    const cache = new SnapshotCache({
      client: { getSnapshot },
      log: makeLog(),
    })
    const ac = new AbortController()
    ac.abort(new Error('caller gone'))

    await expect(
      cache.getSnapshot({
        deviceId: 'cam1',
        label: 'Driveway',
        width: 640,
        height: 360,
        signal: ac.signal,
      }),
    ).rejects.toThrow('caller gone')
    expect(getSnapshot).not.toHaveBeenCalled()
  })

  it('aborts only the waiting caller without breaking a coalesced peer', async () => {
    let release!: (buf: Buffer) => void
    const getSnapshot = vi.fn(() => new Promise<Buffer>((resolve) => {
      release = resolve
    }))
    const cache = new SnapshotCache({
      client: { getSnapshot },
      log: makeLog(),
    })
    const ac1 = new AbortController()
    const ac2 = new AbortController()

    const p1 = cache.getSnapshot({
      deviceId: 'cam1',
      label: 'Driveway',
      width: 640,
      height: 360,
      signal: ac1.signal,
    })
    const p2 = cache.getSnapshot({
      deviceId: 'cam1',
      label: 'Driveway',
      width: 640,
      height: 360,
      signal: ac2.signal,
    })

    ac1.abort()
    await expect(p1).rejects.toThrow(/abort/i)

    release(JPEG_A)
    expect(await p2).toBe(JPEG_A)
  })

  it('serves a stale cached JPEG on Console error within staleMaxMs, and rejects once too old', async () => {
    let time = 1000
    const log = makeLog()
    const errorWithCause = Object.assign(new Error('503 console busy'), {
      cause: { apiKey: 'SECRET-KEY-DO-NOT-LOG' },
    })
    const getSnapshot = vi.fn()
      .mockResolvedValueOnce(JPEG_A)
      .mockRejectedValueOnce(errorWithCause)
      .mockRejectedValueOnce(errorWithCause)
    const cache = new SnapshotCache({
      client: { getSnapshot },
      log,
      now: () => time,
      ttlMs: 2_000,
      staleMaxMs: 60_000,
    })

    expect(await cache.getSnapshot({
      deviceId: 'cam1',
      label: 'Driveway',
      width: 1280,
      height: 720,
    })).toBe(JPEG_A)

    time += 30_000
    expect(await cache.getSnapshot({
      deviceId: 'cam1',
      label: 'Driveway',
      width: 1280,
      height: 720,
    })).toBe(JPEG_A)
    expect(log.warn).toHaveBeenCalledTimes(1)
    expect(log.warn.mock.calls[0]?.[0]).toContain('serving the previous one')
    expect(log.warn.mock.calls[0]?.[0]).not.toContain('SECRET-KEY-DO-NOT-LOG')

    time += 31_000
    await expect(
      cache.getSnapshot({
        deviceId: 'cam1',
        label: 'Driveway',
        width: 1280,
        height: 720,
      }),
    ).rejects.toThrow('503 console busy')
  })

  it('decodes a supplied keyframe to JPEG at the requested dimensions without hitting the Console', async () => {
    const getSnapshot = vi.fn(async () => JPEG_A)
    const spawns: { cmd: string, args: string[] }[] = []
    const spawn = vi.fn((cmd: string, args: string[]) => {
      spawns.push({ cmd, args })
      const child = makeFakeChild()
      queueMicrotask(() => {
        child.stdout.emit('data', KEYFRAME_JPEG)
        child.emit('close', 0)
      })
      return child as unknown as ChildProcess
    })
    const cache = new SnapshotCache({
      client: { getSnapshot },
      log: makeLog(),
      ffmpegPath: '/usr/bin/ffmpeg',
      spawn,
    })

    const result = await cache.getSnapshot({
      deviceId: 'cam1',
      label: 'Driveway',
      width: 640,
      height: 360,
      keyframe: {
        movie: KEYFRAME_MP4,
        width: 1280,
        height: 720,
        age: 100,
      },
    })

    expect(result).toEqual(KEYFRAME_JPEG)
    expect(getSnapshot).not.toHaveBeenCalled()
    expect(spawns).toHaveLength(1)
    expect(spawns[0]).toEqual({
      cmd: '/usr/bin/ffmpeg',
      args: [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        'pipe:0',
        '-frames:v',
        '1',
        '-s',
        '640x360',
        '-f',
        'mjpeg',
        'pipe:1',
      ],
    })
  })

  it('falls back to Console snapshot when keyframe decode fails without an abort', async () => {
    const getSnapshot = vi.fn(async () => JPEG_A)
    const spawn = vi.fn(() => {
      const child = makeFakeChild()
      queueMicrotask(() => {
        child.emit('close', 1)
      })
      return child as unknown as ChildProcess
    })
    const cache = new SnapshotCache({
      client: { getSnapshot },
      log: makeLog(),
      ffmpegPath: '/usr/bin/ffmpeg',
      spawn,
    })

    const result = await cache.getSnapshot({
      deviceId: 'cam1',
      label: 'Driveway',
      width: 640,
      height: 360,
      keyframe: {
        movie: KEYFRAME_MP4,
        width: 1280,
        height: 720,
        age: 100,
      },
    })

    expect(result).toBe(JPEG_A)
    expect(getSnapshot).toHaveBeenCalledTimes(1)
  })

  it('kills the keyframe decoder and rejects immediately when aborted during decode', async () => {
    const getSnapshot = vi.fn(async () => JPEG_A)
    let activeChild!: FakeFfmpegChild
    const spawn = vi.fn(() => {
      activeChild = makeFakeChild()
      return activeChild as unknown as ChildProcess
    })
    const cache = new SnapshotCache({
      client: { getSnapshot },
      log: makeLog(),
      ffmpegPath: '/usr/bin/ffmpeg',
      spawn,
    })
    const ac = new AbortController()

    const pending = cache.getSnapshot({
      deviceId: 'cam1',
      label: 'Driveway',
      width: 640,
      height: 360,
      keyframe: {
        movie: KEYFRAME_MP4,
        width: 1280,
        height: 720,
        age: 100,
      },
      signal: ac.signal,
    })

    ac.abort()
    await expect(pending).rejects.toThrow(/abort/i)
    expect(activeChild.kill).toHaveBeenCalledWith('SIGKILL')
    expect(getSnapshot).not.toHaveBeenCalled()
  })

  it('drops cached entries on evict(deviceId) and prevents in-flight writes from repopulating evicted entries', async () => {
    let release!: (buf: Buffer) => void
    const getSnapshot = vi.fn()
      .mockImplementationOnce(() => new Promise<Buffer>((resolve) => {
        release = resolve
      }))
      .mockResolvedValueOnce(JPEG_B)
    const cache = new SnapshotCache({
      client: { getSnapshot },
      log: makeLog(),
    })

    const inFlight = cache.getSnapshot({
      deviceId: 'cam1',
      label: 'Driveway',
      width: 640,
      height: 360,
    })
    cache.evict('cam1')
    release(JPEG_A)
    expect(await inFlight).toBe(JPEG_A)

    const next = await cache.getSnapshot({
      deviceId: 'cam1',
      label: 'Driveway',
      width: 640,
      height: 360,
    })
    expect(next).toBe(JPEG_B)
    expect(getSnapshot).toHaveBeenCalledTimes(2)
  })

  it('evict does not touch cameras sharing a prefix, and clear drops all cached entries', async () => {
    const getSnapshot = vi.fn()
      .mockResolvedValueOnce(JPEG_A)
      .mockResolvedValueOnce(JPEG_B)
      .mockResolvedValueOnce(JPEG_A)
    const cache = new SnapshotCache({
      client: { getSnapshot },
      log: makeLog(),
    })

    await cache.getSnapshot({
      deviceId: 'cam1',
      label: 'A',
      width: 640,
      height: 360,
    })
    await cache.getSnapshot({
      deviceId: 'cam10',
      label: 'B',
      width: 640,
      height: 360,
    })
    cache.evict('cam1')

    expect(await cache.getSnapshot({
      deviceId: 'cam10',
      label: 'B',
      width: 640,
      height: 360,
    })).toBe(JPEG_B)
    expect(getSnapshot).toHaveBeenCalledTimes(2)

    cache.clear()
    expect(await cache.getSnapshot({
      deviceId: 'cam10',
      label: 'B',
      width: 640,
      height: 360,
    })).toBe(JPEG_A)
    expect(getSnapshot).toHaveBeenCalledTimes(3)
  })

  it('falls back to Console snapshot on invalid keyframe dimensions, spawn error, or oversized JPEG output', async () => {
    const getSnapshot = vi.fn(async () => JPEG_A)
    const log = makeLog()

    // Invalid dimensions -> skips spawn and fetches from Console.
    const spawnUnused = vi.fn()
    const invalidDimsCache = new SnapshotCache({
      client: { getSnapshot },
      log,
      ffmpegPath: '/usr/bin/ffmpeg',
      spawn: spawnUnused as never,
    })
    expect(await invalidDimsCache.getSnapshot({
      deviceId: 'cam1',
      label: 'Driveway',
      width: 0,
      height: 360,
      keyframe: {
        movie: KEYFRAME_MP4,
        width: 1280,
        height: 720,
        age: 10,
      },
    })).toBe(JPEG_A)
    expect(spawnUnused).not.toHaveBeenCalled()

    // Spawn error event -> falls back to Console snapshot.
    const errorCache = new SnapshotCache({
      client: { getSnapshot },
      log,
      ffmpegPath: '/usr/bin/ffmpeg',
      spawn: () => {
        const child = makeFakeChild()
        queueMicrotask(() => child.emit('error', new Error('ENOENT')))
        return child as unknown as ChildProcess
      },
    })
    expect(await errorCache.getSnapshot({
      deviceId: 'cam2',
      label: 'Backyard',
      width: 640,
      height: 360,
      keyframe: {
        movie: KEYFRAME_MP4,
        width: 1280,
        height: 720,
        age: 10,
      },
    })).toBe(JPEG_A)

    // Oversized JPEG (> 10 MB) -> kills child and falls back to Console snapshot.
    let killedChild!: FakeFfmpegChild
    const oversizedCache = new SnapshotCache({
      client: { getSnapshot },
      log,
      ffmpegPath: '/usr/bin/ffmpeg',
      spawn: () => {
        killedChild = makeFakeChild()
        queueMicrotask(() => {
          killedChild.stdout.emit('data', Buffer.alloc(10 * 1024 * 1024 + 1))
        })
        return killedChild as unknown as ChildProcess
      },
    })
    expect(await oversizedCache.getSnapshot({
      deviceId: 'cam3',
      label: 'Garage',
      width: 640,
      height: 360,
      keyframe: {
        movie: KEYFRAME_MP4,
        width: 1280,
        height: 720,
        age: 10,
      },
    })).toBe(JPEG_A)
    expect(killedChild.kill).toHaveBeenCalledWith('SIGKILL')
  })

  it('rejects cleanly when a non-Error abort reason is provided', async () => {
    const cache = new SnapshotCache({
      client: {
        getSnapshot: vi.fn(async () => JPEG_A),
      },
      log: makeLog(),
    })
    const ac = new AbortController()
    ac.abort('cancelled')
    await expect(
      cache.getSnapshot({
        deviceId: 'cam1',
        label: 'A',
        width: 640,
        height: 360,
        signal: ac.signal,
      }),
    ).rejects.toThrow(/aborted/i)
  })

  it('kills a hanging keyframe decoder after the bounded timeout and falls back to Console snapshot', async () => {
    vi.useFakeTimers()
    try {
      const getSnapshot = vi.fn(async () => JPEG_A)
      let hangingChild!: FakeFfmpegChild
      const spawn = vi.fn(() => {
        hangingChild = makeFakeChild()
        return hangingChild as unknown as ChildProcess
      })
      const cache = new SnapshotCache({
        client: { getSnapshot },
        log: makeLog(),
        ffmpegPath: '/usr/bin/ffmpeg',
        spawn,
        keyframeTimeoutMs: 500,
      })

      const pending = cache.getSnapshot({
        deviceId: 'cam1',
        label: 'Driveway',
        width: 640,
        height: 360,
        keyframe: {
          movie: KEYFRAME_MP4,
          width: 1280,
          height: 720,
          age: 100,
        },
      })

      await vi.advanceTimersByTimeAsync(500)
      expect(await pending).toBe(JPEG_A)
      expect(hangingChild.kill).toHaveBeenCalledWith('SIGKILL')
      expect(getSnapshot).toHaveBeenCalledTimes(1)
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('clears the keyframe decode timeout once decoding succeeds so no timer leaks', async () => {
    vi.useFakeTimers()
    try {
      const cache = new SnapshotCache({
        client: {
          getSnapshot: vi.fn(async () => JPEG_A),
        },
        log: makeLog(),
        ffmpegPath: '/usr/bin/ffmpeg',
        keyframeTimeoutMs: 500,
        spawn: () => {
          const child = makeFakeChild()
          queueMicrotask(() => {
            child.stdout.emit('data', KEYFRAME_JPEG)
            child.emit('close', 0)
          })
          return child as unknown as ChildProcess
        },
      })

      const result = await cache.getSnapshot({
        deviceId: 'cam1',
        label: 'Driveway',
        width: 640,
        height: 360,
        keyframe: {
          movie: KEYFRAME_MP4,
          width: 1280,
          height: 720,
          age: 100,
        },
      })
      expect(result).toEqual(KEYFRAME_JPEG)
      expect(vi.getTimerCount()).toBe(0)
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('ignores duplicate close settlement after a keyframe spawn error', async () => {
    const getSnapshot = vi.fn(async () => JPEG_A)
    const cache = new SnapshotCache({
      client: { getSnapshot },
      log: makeLog(),
      ffmpegPath: '/usr/bin/ffmpeg',
      spawn: () => {
        const child = makeFakeChild()
        queueMicrotask(() => {
          child.emit('error', new Error('ENOENT'))
          child.emit('close', null)
        })
        return child as unknown as ChildProcess
      },
    })

    const result = await cache.getSnapshot({
      deviceId: 'cam-dup',
      label: 'Driveway',
      width: 640,
      height: 360,
      keyframe: {
        movie: KEYFRAME_MP4,
        width: 1280,
        height: 720,
        age: 10,
      },
    })
    expect(result).toBe(JPEG_A)
    expect(getSnapshot).toHaveBeenCalledTimes(1)
  })

  it('handles clear() while a fetch is in flight and falls back cleanly with the default nodeSpawn', async () => {
    let release!: (buf: Buffer) => void
    const getSnapshot = vi.fn(() => new Promise<Buffer>((resolve) => {
      release = resolve
    }))
    const cache = new SnapshotCache({
      client: { getSnapshot },
      log: makeLog(),
    })

    const pending = cache.getSnapshot({
      deviceId: 'cam-clear',
      label: 'Driveway',
      width: 640,
      height: 360,
    })
    cache.clear()
    release(JPEG_A)
    expect(await pending).toBe(JPEG_A)

    // Default nodeSpawn when `spawn` override is omitted (process.execPath rejects `-hide_banner` and falls back).
    const defaultSpawnCache = new SnapshotCache({
      client: {
        getSnapshot: vi.fn(async () => JPEG_B),
      },
      log: makeLog(),
      ffmpegPath: process.execPath,
    })
    expect(await defaultSpawnCache.getSnapshot({
      deviceId: 'cam-default-spawn',
      label: 'Driveway',
      width: 640,
      height: 360,
      keyframe: {
        movie: KEYFRAME_MP4,
        width: 1280,
        height: 720,
        age: 10,
      },
    })).toBe(JPEG_B)
  })
})

describe('raceWithAbort', () => {
  it('rejects immediately when given an already-aborted signal', async () => {
    const ac = new AbortController()
    ac.abort(new Error('already cancelled'))

    await expect(raceWithAbort(new Promise(() => {}), ac.signal, 'fallback')).rejects.toThrow('already cancelled')
  })
})
