import type { TalkbackSink } from '@homebridge/hap-nodejs'
import type { SpawnFn } from './ffmpeg.js'
import type { TalkbackSession } from './schemas.js'
import { Buffer } from 'node:buffer'
import { errorMessage, ProtectConflictError } from './errors.js'
import { FfmpegProcess, redactStreamUrls } from './ffmpeg.js'

/**
 * Packets held while the Console talkback session opens or while pacing a
 * clumped WebRTC burst. Past this cap the oldest packet is dropped so memory
 * stays strictly bounded.
 */
export const TALKBACK_BUFFER_LIMIT = 64

/** RFC 7587 §7: Opus RTP timestamps always advance on a 48 kHz clock (48 ticks/ms). */
const OPUS_TICKS_PER_MS = 48

/**
 * Maximum backward or forward timestamp discontinuity treated as part of the
 * same continuous speech burst; larger gaps re-anchor the pacer immediately so
 * a pause between sentences or a browser SSRC switch never stalls playback.
 */
const MAX_BACKWARD_JITTER_MS = 200
const MAX_FORWARD_PACE_MS = 2_000

/**
 * True only for something that looks like a version-2 RTP media packet.
 * Rejects muxed RTCP payload types 72-79 (RFC 5761 §4) and packets shorter than
 * the 12-byte fixed RTP header.
 */
export function isRtpMedia(packet: Buffer): boolean {
  if (packet.length < 12 || (packet[0]! & 0xC0) !== 0x80)
    return false
  const payloadType = packet[1]! & 0x7F
  return payloadType < 72 || payloadType > 79
}

export interface ParsedRtpOpusPacket {
  payloadType: number
  sequenceNumber: number
  timestamp: number
  ssrc: number
  payload: Buffer
  durationSamples: number
}

const SILK_FRAME_SAMPLES = [480, 960, 1920, 2880] as const
const HYBRID_FRAME_SAMPLES = [480, 960] as const
const CELT_FRAME_SAMPLES = [120, 240, 480, 960] as const
const MAX_OPUS_PACKET_SAMPLES = 5760 // 120 ms @ 48 kHz per RFC 6716 §3.2.5
const MAX_OPUS_PAYLOAD_BYTES = 8192

/**
 * Computes the sample duration (at 48 kHz) of a single Opus packet from its
 * RFC 6716 Table-of-Contents (TOC) byte. Returns 0 for malformed packets.
 */
export function opusPacketDurationSamples(payload: Buffer): number {
  if (payload.length === 0)
    return 0
  const toc = payload[0]!
  const config = toc >> 3
  let frameSamples: number
  if (config < 12)
    frameSamples = SILK_FRAME_SAMPLES[config & 3]!
  else if (config < 16)
    frameSamples = HYBRID_FRAME_SAMPLES[config & 1]!
  else
    frameSamples = CELT_FRAME_SAMPLES[config & 3]!

  const code = toc & 3
  let frameCount: number
  if (code === 0) {
    frameCount = 1
  }
  else if (code === 1 || code === 2) {
    frameCount = 2
  }
  else {
    if (payload.length < 2)
      return 0
    frameCount = payload[1]! & 0x3F
    if (frameCount === 0)
      return 0
  }

  const total = frameSamples * frameCount
  return total <= MAX_OPUS_PACKET_SAMPLES
    ? total
    : 0
}

/**
 * Unpacks a plain RFC 3550 RTP packet carrying an Opus payload (handling CSRC
 * lists, header extensions, and trailing padding). Returns `undefined` for
 * RTCP, non-RTP, truncated, or malformed Opus packets.
 */
export function parseRtpOpusPacket(packet: Buffer): ParsedRtpOpusPacket | undefined {
  if (!isRtpMedia(packet))
    return undefined

  const first = packet[0]!
  const hasPadding = (first & 0x20) !== 0
  const hasExtension = (first & 0x10) !== 0
  const csrcCount = first & 0x0F

  let offset = 12 + csrcCount * 4
  if (offset > packet.length)
    return undefined

  if (hasExtension) {
    if (offset + 4 > packet.length)
      return undefined
    const extWords = packet.readUInt16BE(offset + 2)
    offset += 4 + extWords * 4
    if (offset > packet.length)
      return undefined
  }

  let end = packet.length
  if (hasPadding) {
    if (end <= offset)
      return undefined
    const padLen = packet[end - 1]!
    if (padLen === 0 || end - padLen < offset)
      return undefined
    end -= padLen
  }

  if (end <= offset)
    return undefined

  const payload = packet.subarray(offset, end)
  if (payload.length > MAX_OPUS_PAYLOAD_BYTES)
    return undefined
  const durationSamples = opusPacketDurationSamples(payload)
  if (durationSamples === 0)
    return undefined

  return {
    payloadType: packet[1]! & 0x7F,
    sequenceNumber: packet.readUInt16BE(2),
    timestamp: packet.readUInt32BE(4),
    ssrc: packet.readUInt32BE(8),
    payload,
    durationSamples,
  }
}

/** Precomputed RFC 3533 §6 Ogg CRC-32 table (polynomial 0x04c11db7, MSB-first, no reflection). */
const OGG_CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let r = i << 24
    for (let j = 0; j < 8; j++) {
      r = (r & 0x80000000) !== 0
        ? ((r << 1) ^ 0x04C11DB7) >>> 0
        : (r << 1) >>> 0
    }
    table[i] = r >>> 0
  }
  return table
})()

function oggCrc32(page: Buffer): number {
  let crc = 0
  for (let i = 0; i < page.length; i++)
    crc = ((crc << 8) ^ OGG_CRC_TABLE[((crc >>> 24) ^ page[i]!) & 0xFF]!) >>> 0
  return crc >>> 0
}

function buildOggPage(options: {
  headerType: number
  granulePosition: bigint
  serial: number
  sequence: number
  payload: Buffer
}): Buffer {
  const { headerType, granulePosition, serial, sequence, payload } = options
  const fullSegments = Math.floor(payload.length / 255)
  const segmentCount = fullSegments + 1
  if (segmentCount > 255)
    throw new RangeError('Ogg page payload exceeds maximum single-page size.')
  const headerLen = 27 + segmentCount
  const page = Buffer.alloc(headerLen + payload.length)

  page.write('OggS', 0, 'ascii')
  page[4] = 0 // stream_structure_version
  page[5] = headerType
  page.writeBigInt64LE(granulePosition, 6)
  page.writeUInt32LE(serial >>> 0, 14)
  page.writeUInt32LE(sequence >>> 0, 18)
  page.writeUInt32LE(0, 22) // checksum placeholder
  page[26] = segmentCount

  for (let i = 0; i < fullSegments; i++)
    page[27 + i] = 255
  page[27 + fullSegments] = payload.length % 255

  payload.copy(page, headerLen)
  page.writeUInt32LE(oggCrc32(page), 22)
  return page
}

/**
 * Builds the mandatory RFC 7845 OpusHead (BOS) and OpusTags Ogg header pages
 * for a mono 48 kHz Opus stream fed into ffmpeg over `pipe:0`.
 */
export function oggOpusHeaderPages(serial = 1): [Buffer, Buffer] {
  const head = Buffer.alloc(19)
  head.write('OpusHead', 0, 'ascii')
  head[8] = 1 // version
  head[9] = 1 // channel count (mono)
  head.writeUInt16LE(0, 10) // pre-skip
  head.writeUInt32LE(48000, 12) // input sample rate
  head.writeInt16LE(0, 16) // output gain
  head[18] = 0 // channel mapping family

  const tags = Buffer.alloc(16)
  tags.write('OpusTags', 0, 'ascii')
  tags.writeUInt32LE(0, 8) // vendor string length
  tags.writeUInt32LE(0, 12) // user comment list length

  return [
    buildOggPage({
      headerType: 0x02,
      granulePosition: 0n,
      serial,
      sequence: 0,
      payload: head,
    }),
    buildOggPage({
      headerType: 0x00,
      granulePosition: 0n,
      serial,
      sequence: 1,
      payload: tags,
    }),
  ]
}

export interface OggOpusPacketPageOptions {
  serial: number
  sequence: number
  granulePosition: bigint
  payload: Buffer
}

/** Wraps a single Opus packet into an Ogg audio page with its cumulative granule position. */
export function oggOpusPacketPage(options: OggOpusPacketPageOptions): Buffer {
  return buildOggPage({
    headerType: 0x00,
    granulePosition: options.granulePosition,
    serial: options.serial,
    sequence: options.sequence,
    payload: options.payload,
  })
}

export interface TalkbackArgsOptions {
  /** The Console's talkback URL, e.g. `rtp://192.168.10.9:7004`. */
  destination: string
  /** The sample rate declared by the Console (e.g. 24000 on UniFi doorbells). */
  sampleRate: number
  /** Audio codec declared by the Console (`opus` by default, or `aac`). */
  codec?: string
}

function isValidRtpDestination(destination: string): boolean {
  // eslint-disable-next-line no-control-regex -- rejecting control characters and whitespace is the point.
  if (/[\s\u0000-\u001F\u007F]/.test(destination))
    return false
  let parsed: URL
  try {
    parsed = new URL(destination)
  }
  catch {
    return false
  }
  if (parsed.protocol !== 'rtp:' || !parsed.hostname || !/^\d+$/.test(parsed.port))
    return false
  const port = Number(parsed.port)
  return port >= 1 && port <= 65_535
}

/**
 * Builds the ffmpeg command that decodes plain Ogg Opus piped over `pipe:0`
 * and re-emits RTP audio at the Console's declared codec and sample rate.
 * Output options always precede `-f rtp` and the destination URL.
 */
export function buildTalkbackArgs(options: TalkbackArgsOptions): string[] {
  // Security guard: destination comes from the Console and is an ffmpeg OUTPUT.
  // Refusing anything outside a strict `rtp://host:port` URL stops a spoofed
  // Console from turning talkback into a local file write or arbitrary outbound
  // HTTP request. Never quote the destination URL in the error message.
  if (!isValidRtpDestination(options.destination))
    throw new Error('The console answered with a talkback destination that is not an rtp:// url; refusing to run it.')
  if (!Number.isInteger(options.sampleRate) || options.sampleRate <= 0)
    throw new Error('The console answered with an invalid talkback sample rate; refusing to run it.')

  const codec = (options.codec ?? 'opus').toLowerCase()
  const encoderArgs = codec === 'aac'
    ? [
        '-c:a',
        'aac',
        '-ar',
        String(options.sampleRate),
        '-ac',
        '1',
      ]
    : [
        '-c:a',
        'libopus',
        '-ar',
        String(options.sampleRate),
        '-ac',
        '1',
        '-b:a',
        '24000',
        '-application',
        'voip',
      ]

  return [
    '-hide_banner',
    '-loglevel',
    'warning',
    '-f',
    'ogg',
    '-i',
    'pipe:0',
    ...encoderArgs,
    '-f',
    'rtp',
    options.destination,
  ]
}

export interface ModernTalkbackSinkOptions {
  deviceId: string
  label: string
  ffmpegPath: string
  hasOpus: boolean
  createTalkbackSession: (deviceId: string) => Promise<TalkbackSession>
  log: { info: (message: string) => void, warn: (message: string) => void, debug: (message: string) => void }
  spawn?: SpawnFn
  now?: () => number
  onDispose?: () => void
}

interface PacedPacket {
  packet: ParsedRtpOpusPacket
  dueAtMs: number
}

/**
 * Deep modern HAP-NodeJS 2.4 `TalkbackSink` for one talker (local HomeKit or
 * away-from-home WebRTC/browser):
 * - Lazily opens a Protect talkback session on the first valid RTP Opus packet
 * - Gracefully handles HTTP 409 busy conflicts without crashing live view
 * - Reads Opus frame durations from the TOC byte and paces clumped WebRTC
 *   packets by RTP timestamp before piping Ogg Opus pages to ffmpeg stdin
 * - Binds deterministic teardown to `[Symbol.dispose]()` for `talker.use(...)`
 */
export class ModernTalkbackSink implements TalkbackSink, Disposable {
  private readonly now: () => number
  private readonly serial = 1
  private readonly pendingOpen: ParsedRtpOpusPacket[] = []
  private readonly pacedQueue: PacedPacket[] = []
  private opening = false
  private ready = false
  private failed = false
  private disposed = false
  private proc?: FfmpegProcess
  private paceTimer?: ReturnType<typeof setTimeout>
  private pageSequence = 2 // 0 = OpusHead, 1 = OpusTags
  private granulePosition = 0n
  private anchorSsrc?: number
  private anchorTs?: number
  private anchorTimeMs = 0

  constructor(private readonly options: ModernTalkbackSinkOptions) {
    this.now = options.now ?? (() => performance.now())
  }

  /**
   * Synchronous HAP-NodeJS 2.4 `TalkbackSink.write(packet)`. Never throws and
   * never returns a Promise.
   */
  write(packet: Buffer): void {
    if (this.disposed || this.failed)
      return

    const parsed = parseRtpOpusPacket(packet)
    if (!parsed)
      return

    if (!this.ready) {
      this.pendingOpen.push(parsed)
      if (this.pendingOpen.length > TALKBACK_BUFFER_LIMIT)
        this.pendingOpen.shift()
      if (!this.opening) {
        this.opening = true
        void this.openSession()
      }
      return
    }

    this.enqueuePaced(parsed)
  }

  /** Idempotent teardown registered via `talker.use(sink)` or called on shutdown. */
  [Symbol.dispose](): void {
    if (this.disposed)
      return
    this.disposed = true
    this.clearPaceTimer()
    this.pendingOpen.length = 0
    this.pacedQueue.length = 0
    const proc = this.proc
    this.proc = undefined
    if (proc) {
      proc.endStdin()
      proc.stop()
    }
    this.options.onDispose?.()
  }

  private async openSession(): Promise<void> {
    let session: TalkbackSession
    try {
      session = await this.options.createTalkbackSession(this.options.deviceId)
    }
    catch (error) {
      this.failed = true
      this.pendingOpen.length = 0
      if (this.disposed)
        return
      if (error instanceof ProtectConflictError) {
        this.options.log.info(`Talkback for "${this.options.label}" is busy: another talkback session is already in progress on this camera. Try again once it ends.`)
        return
      }
      // errorMessage only — never pass the raw error object to the logger.
      this.options.log.warn(`Could not start talkback for "${this.options.label}": ${errorMessage(error)}`)
      return
    }

    if (this.disposed) {
      this.pendingOpen.length = 0
      return
    }

    const codec = (session.codec ?? 'opus').toLowerCase()
    if (codec !== 'aac' && !this.options.hasOpus) {
      this.failed = true
      this.pendingOpen.length = 0
      this.options.log.warn(`Talkback for "${this.options.label}" requires libopus, which ffmpeg at ${this.options.ffmpegPath} does not support.`)
      return
    }

    let args: string[]
    try {
      args = buildTalkbackArgs({
        destination: session.url,
        sampleRate: session.samplingRate,
        codec: session.codec,
      })
    }
    catch (error) {
      this.failed = true
      this.pendingOpen.length = 0
      this.options.log.warn(`Could not start talkback for "${this.options.label}": ${errorMessage(error)}`)
      return
    }

    const proc = new FfmpegProcess({
      path: this.options.ffmpegPath,
      args,
      log: this.options.log,
      spawn: this.options.spawn,
      keepStdinOpen: true,
      onExit: () => {
        if (this.proc === proc) {
          this.proc = undefined
          this.failed = true
          this.clearPaceTimer()
          this.pacedQueue.length = 0
        }
      },
    })

    try {
      proc.start()
    }
    catch (error) {
      this.failed = true
      this.pendingOpen.length = 0
      this.options.log.warn(`Could not start talkback for "${this.options.label}": ${redactStreamUrls(errorMessage(error))}`)
      return
    }

    if (!proc.running || this.disposed) {
      proc.stop()
      this.failed = true
      this.pendingOpen.length = 0
      return
    }

    this.proc = proc
    this.ready = true

    const [headPage, tagsPage] = oggOpusHeaderPages(this.serial)
    proc.writeStdin(headPage)
    proc.writeStdin(tagsPage)
    this.options.log.info(`Talkback started for "${this.options.label}" (${session.samplingRate} Hz).`)

    const buffered = this.pendingOpen.splice(0, this.pendingOpen.length)
    for (const item of buffered)
      this.enqueuePaced(item)
  }

  private enqueuePaced(packet: ParsedRtpOpusPacket): void {
    const nowMs = this.now()
    let dueAtMs = nowMs

    if (this.anchorSsrc === undefined || this.anchorTs === undefined || packet.ssrc !== this.anchorSsrc) {
      this.anchorSsrc = packet.ssrc
      this.anchorTs = packet.timestamp
      this.anchorTimeMs = nowMs
    }
    else {
      // Signed 32-bit RTP timestamp delta handles uint32 wrap-around cleanly.
      const deltaTicks = (packet.timestamp - this.anchorTs) | 0
      const deltaMs = deltaTicks / OPUS_TICKS_PER_MS
      const projected = this.anchorTimeMs + deltaMs
      if (projected < nowMs - MAX_BACKWARD_JITTER_MS || projected > nowMs + MAX_FORWARD_PACE_MS) {
        this.anchorTs = packet.timestamp
        this.anchorTimeMs = nowMs
        dueAtMs = nowMs
      }
      else {
        dueAtMs = Math.max(nowMs, projected)
      }
    }

    if (this.pacedQueue.length === 0 && dueAtMs <= nowMs) {
      this.emitOggPacket(packet)
      return
    }

    this.pacedQueue.push({ packet, dueAtMs })
    if (this.pacedQueue.length > TALKBACK_BUFFER_LIMIT)
      this.pacedQueue.shift()
    this.scheduleFlush()
  }

  private scheduleFlush(): void {
    if (this.paceTimer || this.disposed || this.failed)
      return
    const next = this.pacedQueue[0]
    if (!next)
      return
    const delayMs = Math.max(0, Math.ceil(next.dueAtMs - this.now()))
    this.paceTimer = setTimeout(() => {
      this.paceTimer = undefined
      this.flushDue()
    }, delayMs)
    this.paceTimer.unref?.()
  }

  private flushDue(): void {
    if (this.disposed || this.failed)
      return
    const nowMs = this.now()
    while (this.pacedQueue.length > 0 && this.pacedQueue[0]!.dueAtMs <= nowMs) {
      const next = this.pacedQueue.shift()!
      this.emitOggPacket(next.packet)
    }
    if (this.pacedQueue.length > 0)
      this.scheduleFlush()
  }

  private emitOggPacket(packet: ParsedRtpOpusPacket): void {
    if (!this.proc?.running)
      return
    this.granulePosition += BigInt(packet.durationSamples)
    const page = oggOpusPacketPage({
      serial: this.serial,
      sequence: this.pageSequence++,
      granulePosition: this.granulePosition,
      payload: packet.payload,
    })
    this.proc.writeStdin(page)
  }

  private clearPaceTimer(): void {
    if (this.paceTimer) {
      clearTimeout(this.paceTimer)
      this.paceTimer = undefined
    }
  }
}
