import type { CameraKeyframe } from '@homebridge/hap-nodejs'
import type { ProtectClient, SnapshotChannel } from './client.js'
import type { SpawnFn } from './ffmpeg.js'
import { Buffer } from 'node:buffer'
import { spawn as nodeSpawn } from 'node:child_process'
import { abortError, raceWithAbort } from './abort.js'
import { errorMessage } from './errors.js'

const DEFAULT_TTL_MS = 2_000
const DEFAULT_STALE_MAX_MS = 60_000
const DEFAULT_KEYFRAME_TIMEOUT_MS = 10_000
const MAX_JPEG_BYTES = 10 * 1024 * 1024
const MAX_DIMENSION = 7680
const ABORT_MESSAGE = 'Snapshot request aborted.'

export interface SnapshotCacheOptions {
  client: Pick<ProtectClient, 'getSnapshot'>
  log: { warn: (message: string) => void, debug: (message: string) => void }
  ffmpegPath?: string
  spawn?: SpawnFn
  now?: () => number
  ttlMs?: number
  staleMaxMs?: number
  keyframeTimeoutMs?: number
}

export interface SnapshotLookupRequest {
  deviceId: string
  label: string
  width: number
  height: number
  channel?: SnapshotChannel
  keyframe?: CameraKeyframe
  signal?: AbortSignal
}

interface CacheEntry {
  at: number
  jpeg: Buffer
}

function sanitizeDimension(value: number): number | undefined {
  if (!Number.isInteger(value) || value < 2 || value > MAX_DIMENSION)
    return undefined
  return value
}

/**
 * Abort-aware JPEG snapshot cache for modern HAP-NodeJS 2.4 cameras.
 *
 * Serves fresh keyframe decodes directly when HAP supplies an in-memory HEVC
 * keyframe, falls back to TTL-cached + in-flight-coalesced Console snapshots,
 * and returns a recent stale JPEG when the Console is momentarily unreachable.
 */
export class SnapshotCache {
  private readonly cache = new Map<string, CacheEntry>()
  private readonly inFlight = new Map<string, Promise<Buffer>>()
  private readonly keyGenerations = new Map<string, number>()
  private generation = 0
  private readonly now: () => number
  private readonly ttlMs: number
  private readonly staleMaxMs: number
  private readonly keyframeTimeoutMs: number

  constructor(private readonly options: SnapshotCacheOptions) {
    this.now = options.now ?? (() => performance.now())
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS
    this.staleMaxMs = options.staleMaxMs ?? DEFAULT_STALE_MAX_MS
    this.keyframeTimeoutMs = options.keyframeTimeoutMs ?? DEFAULT_KEYFRAME_TIMEOUT_MS
  }

  async getSnapshot(request: SnapshotLookupRequest): Promise<Buffer> {
    if (request.signal?.aborted)
      throw abortError(request.signal, ABORT_MESSAGE)

    if (request.keyframe && request.keyframe.movie.length > 0 && this.options.ffmpegPath) {
      try {
        return await this.decodeKeyframe(request.keyframe.movie, request.width, request.height, request.signal)
      }
      catch (error) {
        if (request.signal?.aborted)
          throw abortError(request.signal, ABORT_MESSAGE)
        this.options.log.debug(`Could not decode keyframe snapshot for "${request.label}", falling back to Console snapshot: ${errorMessage(error)}`)
      }
    }

    const key = `${request.deviceId}:${request.channel ?? 'main'}`
    const hit = this.cache.get(key)
    if (hit && this.now() - hit.at < this.ttlMs)
      return hit.jpeg

    let shared = this.inFlight.get(key)
    if (!shared) {
      shared = this.fetchFromConsole(request, key).finally(() => {
        if (this.inFlight.get(key) === shared)
          this.inFlight.delete(key)
      })
      shared.catch(() => {})
      this.inFlight.set(key, shared)
    }
    return raceWithAbort(shared, request.signal, ABORT_MESSAGE)
  }

  evict(deviceId: string): void {
    const prefix = `${deviceId}:`
    for (const key of [
      ...this.cache.keys(),
      ...this.inFlight.keys(),
    ]) {
      if (!key.startsWith(prefix))
        continue
      this.cache.delete(key)
      this.keyGenerations.set(key, (this.keyGenerations.get(key) ?? 0) + 1)
    }
  }

  clear(): void {
    this.cache.clear()
    this.inFlight.clear()
    this.generation++
  }

  private async fetchFromConsole(request: SnapshotLookupRequest, key: string): Promise<Buffer> {
    const generation = this.generation
    const keyGeneration = this.keyGenerations.get(key) ?? 0
    try {
      const jpeg = await this.options.client.getSnapshot(
        request.deviceId,
        request.channel
          ? { channel: request.channel }
          : {},
      )
      if (generation === this.generation && (this.keyGenerations.get(key) ?? 0) === keyGeneration) {
        this.cache.set(key, {
          at: this.now(),
          jpeg,
        })
      }
      return jpeg
    }
    catch (error) {
      const cached = this.cache.get(key)
      const stale = cached !== undefined && this.now() - cached.at < this.staleMaxMs
      this.options.log.warn(`Could not fetch a snapshot for "${request.label}"${stale ? ' (serving the previous one)' : ''}: ${errorMessage(error)}`)
      if (stale)
        return cached.jpeg
      throw error
    }
  }

  private decodeKeyframe(movie: Buffer, width: number, height: number, signal?: AbortSignal): Promise<Buffer> {
    const w = sanitizeDimension(width)
    const h = sanitizeDimension(height)
    if (w === undefined || h === undefined)
      return Promise.reject(new Error(`Invalid snapshot dimensions ${width}x${height}.`))
    if (signal?.aborted)
      return Promise.reject(abortError(signal, ABORT_MESSAGE))

    const args = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      'pipe:0',
      '-frames:v',
      '1',
      '-s',
      `${w}x${h}`,
      '-f',
      'mjpeg',
      'pipe:1',
    ]
    const spawn = this.options.spawn ?? ((cmd: string, spawnArgs: string[]) => nodeSpawn(cmd, spawnArgs, {
      // Ignore stderr so verbose ffmpeg error output can never fill the 64 KB
      // pipe buffer and deadlock keyframe decoding.
      stdio: ['pipe', 'pipe', 'ignore'],
    }))
    const child = spawn(this.options.ffmpegPath!, args)

    return new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = []
      let totalBytes = 0
      let settled = false

      let onAbort: (() => void) | undefined
      let timeout: ReturnType<typeof setTimeout> | undefined
      const finish = (err?: Error, value?: Buffer) => {
        if (settled)
          return
        settled = true
        if (timeout) {
          clearTimeout(timeout)
          timeout = undefined
        }
        if (onAbort)
          signal?.removeEventListener('abort', onAbort)
        if (err)
          reject(err)
        else
          resolve(value!)
      }

      timeout = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        }
        catch {}
        finish(new Error('Keyframe snapshot decode timed out.'))
      }, this.keyframeTimeoutMs)
      timeout.unref?.()

      onAbort = () => {
        try {
          child.kill('SIGKILL')
        }
        catch {}
        finish(abortError(signal!, ABORT_MESSAGE))
      }

      signal?.addEventListener('abort', onAbort, { once: true })

      child.stdout?.on('data', (chunk: Buffer) => {
        totalBytes += chunk.length
        if (totalBytes > MAX_JPEG_BYTES) {
          try {
            child.kill('SIGKILL')
          }
          catch {}
          finish(new Error('Decoded keyframe JPEG exceeded maximum size.'))
          return
        }
        chunks.push(chunk)
      })
      child.stdout?.on('error', () => {})
      child.stderr?.on('error', () => {})
      child.stdin?.on('error', () => {})

      child.on('error', (error: Error) => {
        finish(new Error(`Keyframe snapshot decode failed: ${errorMessage(error)}`))
      })

      child.on('close', (code: number | null) => {
        const picture = Buffer.concat(chunks)
        if (code !== 0 || picture.length === 0) {
          finish(new Error(`Keyframe snapshot decode exited with code ${code} without a picture.`))
          return
        }
        finish(undefined, picture)
      })

      child.stdin?.end(movie)
    })
  }
}
