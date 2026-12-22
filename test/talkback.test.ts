import type { ChildProcess } from 'node:child_process'
import type { TalkbackSession } from '../src/protect/schemas.js'
import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProtectConflictError } from '../src/protect/errors.js'
import {
  buildTalkbackArgs,
  isRtpMedia,
  ModernTalkbackSink,
  oggOpusHeaderPages,
  oggOpusPacketPage,
  opusPacketDurationSamples,
  parseRtpOpusPacket,
  TALKBACK_BUFFER_LIMIT,
} from '../src/protect/talkback.js'

/**
 * Builds a plain RFC 3550 RTP packet carrying an Opus payload:
 * - Default TOC 0x78 (config 15 = Hybrid FB 20 ms, code 0 = 1 frame -> 960 samples @ 48 kHz)
 * - Optional TOC 0x50 (config 10 = SILK SWB 40 ms, code 0 = 1 frame -> 1920 samples @ 48 kHz)
 */
function makeRtpOpus(options: {
  payloadType?: number
  marker?: boolean
  seq?: number
  timestamp?: number
  ssrc?: number
  toc?: number
  payload?: Buffer
  csrcCount?: number
  extensionWords?: number
  padding?: number
} = {}): Buffer {
  const {
    payloadType = 110,
    marker = false,
    seq = 1,
    timestamp = 0,
    ssrc = 0x11223344,
    toc = 0x78,
    payload = Buffer.from([toc, 0x01, 0x02, 0x03]),
    csrcCount = 0,
    extensionWords,
    padding = 0,
  } = options

  const extBytes = extensionWords !== undefined
    ? 4 + extensionWords * 4
    : 0
  const headerLen = 12 + csrcCount * 4 + extBytes
  const packet = Buffer.alloc(headerLen + payload.length + padding)
  packet[0] = 0x80
    | (padding > 0
      ? 0x20
      : 0)
    | (extensionWords !== undefined
      ? 0x10
      : 0)
    | (csrcCount & 0x0F)
  packet[1] = (marker ? 0x80 : 0) | (payloadType & 0x7F)
  packet.writeUInt16BE(seq & 0xFFFF, 2)
  packet.writeUInt32BE(timestamp >>> 0, 4)
  packet.writeUInt32BE(ssrc >>> 0, 8)
  if (extensionWords !== undefined) {
    const extStart = 12 + csrcCount * 4
    packet.writeUInt16BE(0xBEDE, extStart)
    packet.writeUInt16BE(extensionWords, extStart + 2)
  }
  payload.copy(packet, headerLen)
  if (padding > 0)
    packet[packet.length - 1] = padding
  return packet
}

function makeRtcp(type: number): Buffer {
  const packet = Buffer.alloc(32)
  packet[0] = 0x80
  packet[1] = type
  return packet
}

interface FakeChild extends EventEmitter {
  stdout: EventEmitter
  stderr: EventEmitter
  stdin: EventEmitter & {
    written: Buffer[]
    ended: boolean
    write: (chunk: Buffer) => boolean
    end: () => void
  }
  kill: ReturnType<typeof vi.fn>
}

function makeFakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  const written: Buffer[] = []
  child.stdin = Object.assign(new EventEmitter(), {
    written,
    ended: false,
    write(chunk: Buffer) {
      written.push(Buffer.from(chunk))
      return true
    },
    end() {
      child.stdin.ended = true
    },
  })
  child.kill = vi.fn(() => {
    child.emit('close', 0)
    return true
  })
  return child
}

const DEFAULT_SESSION: TalkbackSession = {
  url: 'rtp://192.168.10.9:7004',
  codec: 'opus',
  samplingRate: 24000,
  bitsPerSample: 16,
}

afterEach(() => {
  vi.useRealTimers()
})

describe('isRtpMedia and parseRtpOpusPacket', () => {
  it('accepts version-2 RTP media packets including marked bursts and rejects muxed RTCP', () => {
    expect(isRtpMedia(makeRtpOpus())).toBe(true)
    expect(isRtpMedia(makeRtpOpus({ marker: true }))).toBe(true)
    for (const type of [200, 201, 202, 203, 204, 205, 206, 207])
      expect(isRtpMedia(makeRtcp(type))).toBe(false)
    expect(isRtpMedia(makeRtpOpus().subarray(0, 11))).toBe(false)
    const nonV2 = makeRtpOpus()
    nonV2[0] = 0x00
    expect(isRtpMedia(nonV2)).toBe(false)
  })

  it('extracts sequence, timestamp, SSRC, Opus payload, and duration across CSRC, extensions, and padding', () => {
    const opus20ms = Buffer.from([0x78, 0xAA, 0xBB, 0xCC])
    const packet = makeRtpOpus({
      seq: 42,
      timestamp: 9600,
      ssrc: 0xAABBCCDD,
      payload: opus20ms,
      csrcCount: 2,
      extensionWords: 1,
      padding: 4,
    })
    const parsed = parseRtpOpusPacket(packet)
    expect(parsed).toBeDefined()
    expect(parsed!.sequenceNumber).toBe(42)
    expect(parsed!.timestamp).toBe(9600)
    expect(parsed!.ssrc).toBe(0xAABBCCDD)
    expect(parsed!.payload).toEqual(opus20ms)
    expect(parsed!.durationSamples).toBe(960)
  })

  it('reads RFC 6716 Opus frame durations for 20 ms, 40 ms, 60 ms, multi-frame, and code-3 packets', () => {
    expect(opusPacketDurationSamples(Buffer.from([0x78, 0x01]))).toBe(960) // Hybrid FB 20 ms, 1 frame
    expect(opusPacketDurationSamples(Buffer.from([0x50, 0x01]))).toBe(1920) // SILK SWB 40 ms, 1 frame
    expect(opusPacketDurationSamples(Buffer.from([0x58, 0x01]))).toBe(2880) // SILK SWB 60 ms, 1 frame
    expect(opusPacketDurationSamples(Buffer.from([0x79, 0x01]))).toBe(1920) // Hybrid FB 20 ms, 2 frames (code 1)
    expect(opusPacketDurationSamples(Buffer.from([0x7B, 0x03, 0x01]))).toBe(2880) // Hybrid FB 20 ms, 3 frames (code 3)
    expect(opusPacketDurationSamples(Buffer.from([0xF8, 0x01]))).toBe(960) // CELT FB 20 ms, 1 frame
    expect(opusPacketDurationSamples(Buffer.from([0xE0, 0x01]))).toBe(120) // CELT FB 2.5 ms, 1 frame
    expect(opusPacketDurationSamples(Buffer.alloc(0))).toBe(0)
    expect(opusPacketDurationSamples(Buffer.from([0x7B]))).toBe(0) // code 3 missing count byte
  })

  it('rejects malformed extension, padding, empty payload, or RTCP packets safely', () => {
    expect(parseRtpOpusPacket(makeRtcp(201))).toBeUndefined()
    // Extension flag set without enough bytes for extension header.
    const truncatedExt = Buffer.alloc(14)
    truncatedExt[0] = 0x90
    truncatedExt[1] = 110
    expect(parseRtpOpusPacket(truncatedExt)).toBeUndefined()
    // Padding byte larger than payload.
    const badPad = makeRtpOpus({
      payload: Buffer.from([0x78, 0x01]),
      padding: 1,
    })
    badPad[badPad.length - 1] = 99
    expect(parseRtpOpusPacket(badPad)).toBeUndefined()
    // Zero-length payload.
    expect(parseRtpOpusPacket(makeRtpOpus({
      payload: Buffer.alloc(0),
    }))).toBeUndefined()
    // CSRC count past packet length.
    const badCsrc = Buffer.alloc(13)
    badCsrc[0] = 0x82 // v2, CC=2 -> needs 20 bytes
    badCsrc[1] = 110
    expect(parseRtpOpusPacket(badCsrc)).toBeUndefined()
    // Extension length word claims more bytes than present.
    const badExtBody = Buffer.alloc(16)
    badExtBody[0] = 0x90
    badExtBody[1] = 110
    badExtBody.writeUInt16BE(5, 14)
    expect(parseRtpOpusPacket(badExtBody)).toBeUndefined()
    // Padding flag with 0 pad length or invalid Opus code-3 count (0 or >120ms).
    const zeroPad = makeRtpOpus({
      payload: Buffer.from([0x78, 0x01]),
      padding: 1,
    })
    zeroPad[zeroPad.length - 1] = 0
    expect(parseRtpOpusPacket(zeroPad)).toBeUndefined()
    expect(parseRtpOpusPacket(makeRtpOpus({
      payload: Buffer.from([0x7B, 0x00, 0x01]),
    }))).toBeUndefined()
    expect(opusPacketDurationSamples(Buffer.from([0x5B, 0x05, 0x01]))).toBe(0)
    // Oversized RTP Opus payload (> 8192 bytes) is rejected before Ogg framing.
    const oversized = Buffer.alloc(8193, 0x01)
    oversized[0] = 0x78
    expect(parseRtpOpusPacket(makeRtpOpus({ payload: oversized }))).toBeUndefined()
    const maxValid = Buffer.alloc(8192, 0x01)
    maxValid[0] = 0x78
    expect(parseRtpOpusPacket(makeRtpOpus({ payload: maxValid }))).toBeDefined()
  })
})

describe('ogg Opus framing', () => {
  it('writes valid RFC 7845 OpusHead and OpusTags header pages followed by audio pages with advancing granule', () => {
    const [head, tags] = oggOpusHeaderPages(0x12345678)
    expect(head.subarray(0, 4).toString('ascii')).toBe('OggS')
    expect(head[5]).toBe(0x02) // BOS flag
    expect(head.readBigInt64LE(6)).toBe(0n)
    expect(head.readUInt32LE(14)).toBe(0x12345678)
    expect(head.readUInt32LE(18)).toBe(0)
    expect(head.subarray(28, 36).toString('ascii')).toBe('OpusHead')
    expect(head[36]).toBe(1) // version
    expect(head[37]).toBe(1) // mono channel
    expect(head.readUInt32LE(40)).toBe(48000) // input sample rate

    expect(tags.subarray(0, 4).toString('ascii')).toBe('OggS')
    expect(tags[5]).toBe(0x00)
    expect(tags.readUInt32LE(18)).toBe(1)
    expect(tags.subarray(28, 36).toString('ascii')).toBe('OpusTags')

    // Large payload (> 255 bytes) requires multiple lacing segments.
    const bigPayload = Buffer.alloc(300, 0x42)
    const audio = oggOpusPacketPage({
      serial: 0x12345678,
      sequence: 2,
      granulePosition: 1920n,
      payload: bigPayload,
    })
    expect(audio.subarray(0, 4).toString('ascii')).toBe('OggS')
    expect(audio.readBigInt64LE(6)).toBe(1920n)
    expect(audio.readUInt32LE(18)).toBe(2)
    expect(audio[26]).toBe(2) // 255 + 45
    expect(audio[27]).toBe(255)
    expect(audio[28]).toBe(45)
    expect(audio.subarray(29)).toEqual(bigPayload)
  })

  it('rejects payloads whose Ogg segment table would overflow uint8 (> 255 segments)', () => {
    const tooLarge = Buffer.alloc(255 * 255, 0x42)
    expect(() => oggOpusPacketPage({
      serial: 1,
      sequence: 2,
      granulePosition: 960n,
      payload: tooLarge,
    })).toThrow(RangeError)
  })
})

describe('buildTalkbackArgs', () => {
  it('reads Ogg Opus from stdin and writes to the Console RTP destination with output options before -f rtp', () => {
    const args = buildTalkbackArgs({ destination: 'rtp://192.168.10.9:7004', sampleRate: 24000, codec: 'opus' })
    expect(args).toEqual(expect.arrayContaining([
      '-f',
      'ogg',
      '-i',
      'pipe:0',
      '-c:a',
      'libopus',
      '-ar',
      '24000',
      '-ac',
      '1',
      '-application',
      'voip',
    ]))
    expect(args[args.length - 1]).toBe('rtp://192.168.10.9:7004')
    const outputFormatFlag = args.lastIndexOf('-f')
    expect(args[outputFormatFlag + 1]).toBe('rtp')
    expect(outputFormatFlag).toBeLessThan(args.indexOf('rtp://192.168.10.9:7004'))
    expect(args.indexOf('-c:a')).toBeLessThan(outputFormatFlag)
    expect(args.indexOf('-ar')).toBeLessThan(outputFormatFlag)
  })

  it('supports AAC talkback sessions when declared by the Console', () => {
    const args = buildTalkbackArgs({ destination: 'rtp://192.168.10.9:7004', sampleRate: 16000, codec: 'aac' })
    expect(args).toContain('aac')
    expect(args).not.toContain('libopus')
    expect(args).toContain('16000')
  })

  it('refuses a destination that is not rtp:// without quoting it', () => {
    for (const destination of [
      'file:///etc/passwd',
      'http://evil/x',
      'srtp://192.168.10.9:7004',
      '/tmp/out',
      'rtp://',
      'rtp://192.168.10.9',
      'rtp://192.168.10.9:0',
      'rtp://192.168.10.9:70000',
      'rtp://192.168.10.9:abc',
      'rtp://192.168.10.9:7004 -f mp4 /tmp/out',
      'rtp://192.168.10.9:7004\n',
    ]) {
      expect(() => buildTalkbackArgs({ destination, sampleRate: 24000 })).toThrow(/not an rtp:\/\/ url/)
      try {
        buildTalkbackArgs({ destination, sampleRate: 24000 })
      }
      catch (error) {
        if (destination !== 'rtp://')
          expect((error as Error).message).not.toContain(destination)
      }
    }
  })

  it('refuses a non-positive or non-integer sample rate', () => {
    for (const sampleRate of [0, -16000, 1.5, Number.NaN])
      expect(() => buildTalkbackArgs({ destination: 'rtp://192.168.10.9:7004', sampleRate })).toThrow(/sample rate/i)
  })
})

describe('modernTalkbackSink', () => {
  function makeHarness(overrides: {
    createTalkbackSession?: () => Promise<TalkbackSession>
    hasOpus?: boolean
    now?: () => number
    onDispose?: () => void
  } = {}) {
    const children: { args: string[], child: FakeChild }[] = []
    const log = {
      info: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
    }
    const createTalkbackSession = vi.fn(overrides.createTalkbackSession ?? (async () => DEFAULT_SESSION))
    const sink = new ModernTalkbackSink({
      deviceId: 'cam1',
      label: 'Doorbell',
      ffmpegPath: '/usr/bin/ffmpeg',
      hasOpus: overrides.hasOpus ?? true,
      createTalkbackSession,
      log,
      now: overrides.now,
      onDispose: overrides.onDispose,
      spawn: (_cmd, args) => {
        const child = makeFakeChild()
        children.push({ args, child })
        return child as unknown as ChildProcess
      },
    })
    return {
      sink,
      children,
      log,
      createTalkbackSession,
    }
  }

  it('opens lazily on first valid RTP Opus packet and ignores RTCP packets', async () => {
    const { sink, children, createTalkbackSession } = makeHarness()

    // Construction and RTCP packets must not open a session.
    sink.write(makeRtcp(201))
    await Promise.resolve()
    expect(createTalkbackSession).not.toHaveBeenCalled()
    expect(children).toHaveLength(0)

    // First valid RTP Opus packet opens once, writes Ogg headers + audio page.
    sink.write(makeRtpOpus({
      seq: 1,
      timestamp: 1000,
      payload: Buffer.from([0x78, 0x01]),
    }))
    await vi.waitFor(() => expect(children).toHaveLength(1))
    expect(createTalkbackSession).toHaveBeenCalledTimes(1)
    expect(children[0]!.args).toContain('rtp://192.168.10.9:7004')

    const writes = children[0]!.child.stdin.written
    expect(writes.length).toBeGreaterThanOrEqual(3) // OpusHead, OpusTags, first audio page
    expect(writes[0]!.subarray(28, 36).toString('ascii')).toBe('OpusHead')
    expect(writes[1]!.subarray(28, 36).toString('ascii')).toBe('OpusTags')
    expect(writes[2]!.readBigInt64LE(6)).toBe(960n)

    sink[Symbol.dispose]()
  })

  it('buffers packets during session open up to TALKBACK_BUFFER_LIMIT, dropping the oldest', async () => {
    let release!: (session: TalkbackSession) => void
    const { sink, children } = makeHarness({
      createTalkbackSession: () => new Promise<TalkbackSession>((r) => {
        release = r
      }),
    })

    for (let i = 0; i < TALKBACK_BUFFER_LIMIT + 5; i++) {
      sink.write(makeRtpOpus({
        seq: i,
        timestamp: i * 960,
        payload: Buffer.from([0x78, i & 0xFF]),
      }))
    }
    expect(children).toHaveLength(0)

    // Keep timestamps all due immediately by releasing at a later clock? Use fake timers or check pacing.
    release(DEFAULT_SESSION)
    await vi.waitFor(() => expect(children).toHaveLength(1))
    // OpusHead + OpusTags written immediately; first buffered packet (#5) written immediately.
    const writes = children[0]!.child.stdin.written
    expect(writes.length).toBeGreaterThanOrEqual(3)
    // First audio page carries payload byte 5 (0..4 were dropped past TALKBACK_BUFFER_LIMIT).
    const firstAudioPayload = writes[2]!.subarray(28)
    expect(firstAudioPayload).toEqual(Buffer.from([0x78, 5]))

    sink[Symbol.dispose]()
  })

  it('paces clumped WebRTC 40 ms Opus packets by RTP timestamp and flushes smoothly', async () => {
    vi.useFakeTimers()
    const { sink, children } = makeHarness({
      now: () => Date.now(),
    })

    // Open session first with packet 0 (40 ms Opus frame = 1920 samples).
    sink.write(makeRtpOpus({
      seq: 1,
      timestamp: 0,
      payload: Buffer.from([0x50, 0x0A]),
    }))
    await vi.advanceTimersByTimeAsync(0)
    expect(children).toHaveLength(1)
    const writes = children[0]!.child.stdin.written
    expect(writes).toHaveLength(3) // OpusHead, OpusTags, packet 0
    expect(writes[2]!.readBigInt64LE(6)).toBe(1920n)

    // Clump of two 40 ms packets arrives simultaneously (timestamps 1920 and 3840).
    sink.write(makeRtpOpus({
      seq: 2,
      timestamp: 1920,
      payload: Buffer.from([0x50, 0x0B]),
    }))
    sink.write(makeRtpOpus({
      seq: 3,
      timestamp: 3840,
      payload: Buffer.from([0x50, 0x0C]),
    }))
    // Not immediately dumped in one burst.
    expect(writes).toHaveLength(3)

    await vi.advanceTimersByTimeAsync(40)
    expect(writes).toHaveLength(4)
    expect(writes[3]!.readBigInt64LE(6)).toBe(3840n)
    expect(writes[3]!.subarray(28)).toEqual(Buffer.from([0x50, 0x0B]))

    await vi.advanceTimersByTimeAsync(40)
    expect(writes).toHaveLength(5)
    expect(writes[4]!.readBigInt64LE(6)).toBe(5760n)
    expect(writes[4]!.subarray(28)).toEqual(Buffer.from([0x50, 0x0C]))

    sink[Symbol.dispose]()
  })

  it('handles 409 busy conflict gracefully without retrying or throwing', async () => {
    const { sink, children, log, createTalkbackSession } = makeHarness({
      createTalkbackSession: async () => {
        throw new ProtectConflictError('POST /v1/cameras/cam1/talkback-session: conflict (409) — already in progress')
      },
    })

    sink.write(makeRtpOpus({ seq: 1, timestamp: 0 }))
    await vi.waitFor(() => expect(log.info).toHaveBeenCalled())
    expect(log.info.mock.calls.flat().join(' ')).toMatch(/busy/i)
    expect(log.warn).not.toHaveBeenCalled()
    expect(children).toHaveLength(0)

    // Further packets must not retry the session open.
    sink.write(makeRtpOpus({ seq: 2, timestamp: 960 }))
    await Promise.resolve()
    expect(createTalkbackSession).toHaveBeenCalledTimes(1)
  })

  it('logs a clean warning message (never raw error) on non-409 open failure and does not retry', async () => {
    const err = Object.assign(new Error('503 downstream'), { apiKey: 'SECRET-KEY' })
    const { sink, children, log, createTalkbackSession } = makeHarness({
      createTalkbackSession: async () => {
        throw err
      },
    })

    sink.write(makeRtpOpus({ seq: 1, timestamp: 0 }))
    await vi.waitFor(() => expect(log.warn).toHaveBeenCalled())
    expect(log.warn.mock.calls[0]).toHaveLength(1)
    expect(String(log.warn.mock.calls[0]![0])).toContain('503 downstream')
    expect(String(log.warn.mock.calls[0]![0])).not.toContain('SECRET-KEY')
    expect(children).toHaveLength(0)

    sink.write(makeRtpOpus({ seq: 2, timestamp: 960 }))
    await Promise.resolve()
    expect(createTalkbackSession).toHaveBeenCalledTimes(1)
  })

  it('warns and skips spawning when Protect requests Opus but ffmpeg lacks libopus', async () => {
    const { sink, children, log } = makeHarness({ hasOpus: false })

    sink.write(makeRtpOpus({ seq: 1, timestamp: 0 }))
    await vi.waitFor(() => expect(log.warn).toHaveBeenCalled())
    expect(log.warn.mock.calls.flat().join(' ')).toMatch(/libopus/i)
    expect(children).toHaveLength(0)
  })

  it('disposes cleanly via [Symbol.dispose], killing ffmpeg and preventing late spawns if disposed mid-open', async () => {
    const onDispose = vi.fn()
    let release!: (session: TalkbackSession) => void
    const { sink, children } = makeHarness({
      createTalkbackSession: () => new Promise<TalkbackSession>((r) => {
        release = r
      }),
      onDispose,
    })

    sink.write(makeRtpOpus({ seq: 1, timestamp: 0 }))
    sink[Symbol.dispose]()
    // Idempotent second dispose.
    sink[Symbol.dispose]()
    expect(onDispose).toHaveBeenCalledTimes(1)

    // Session resolves AFTER dispose: ffmpeg must NOT spawn.
    release(DEFAULT_SESSION)
    await new Promise(r => setImmediate(r))
    expect(children).toHaveLength(0)

    // And an already-running talkback process is killed on dispose.
    const active = makeHarness()
    active.sink.write(makeRtpOpus({ seq: 1, timestamp: 0 }))
    await vi.waitFor(() => expect(active.children).toHaveLength(1))
    active.sink[Symbol.dispose]()
    expect(active.children[0]!.child.kill).toHaveBeenCalledWith('SIGKILL')
  })

  it('re-anchors pacing on SSRC switches or large timestamp jumps and bounds clumped queues', async () => {
    vi.useFakeTimers()
    const { sink, children } = makeHarness({
      now: () => Date.now(),
    })

    sink.write(makeRtpOpus({
      ssrc: 1,
      seq: 1,
      timestamp: 0,
      payload: Buffer.from([0x78, 0x01]),
    }))
    await vi.advanceTimersByTimeAsync(0)
    const writes = children[0]!.child.stdin.written
    expect(writes).toHaveLength(3)

    // New SSRC (e.g. browser stream switch) re-anchors and writes immediately.
    sink.write(makeRtpOpus({
      ssrc: 2,
      seq: 1,
      timestamp: 50000,
      payload: Buffer.from([0x78, 0x02]),
    }))
    expect(writes).toHaveLength(4)

    // Large forward timestamp jump (> 2 s pause between sentences) re-anchors and writes immediately.
    sink.write(makeRtpOpus({
      ssrc: 2,
      seq: 2,
      timestamp: 50000 + 48 * 3000,
      payload: Buffer.from([0x78, 0x03]),
    }))
    expect(writes).toHaveLength(5)

    // Huge clumped burst caps the pending paced queue at TALKBACK_BUFFER_LIMIT.
    const baseTs = 50000 + 48 * 3000
    for (let i = 1; i <= TALKBACK_BUFFER_LIMIT + 5; i++) {
      sink.write(makeRtpOpus({
        ssrc: 2,
        seq: 2 + i,
        timestamp: baseTs + i * 960,
        payload: Buffer.from([0x78, i & 0xFF]),
      }))
    }

    // Unexpected ffmpeg exit stops pacing and ignores further packets cleanly.
    children[0]!.child.emit('close', 1)
    const countAfterExit = writes.length
    await vi.advanceTimersByTimeAsync(5_000)
    sink.write(makeRtpOpus({
      ssrc: 2,
      seq: 99,
      timestamp: baseTs + 99 * 960,
      payload: Buffer.from([0x78, 0xEE]),
    }))
    expect(writes).toHaveLength(countAfterExit)
    sink[Symbol.dispose]()
  })

  it('fails cleanly when the Console returns a non-rtp destination or ffmpeg cannot start', async () => {
    const badUrl = makeHarness({
      createTalkbackSession: async () => ({
        ...DEFAULT_SESSION,
        url: 'file:///etc/passwd',
      }),
    })
    badUrl.sink.write(makeRtpOpus({ seq: 1, timestamp: 0 }))
    await vi.waitFor(() => expect(badUrl.log.warn).toHaveBeenCalled())
    expect(badUrl.log.warn.mock.calls.flat().join(' ')).not.toContain('/etc/passwd')
    expect(badUrl.children).toHaveLength(0)

    const log = {
      info: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
    }
    const throwingSink = new ModernTalkbackSink({
      deviceId: 'cam1',
      label: 'Doorbell',
      ffmpegPath: '/usr/bin/ffmpeg',
      hasOpus: true,
      createTalkbackSession: async () => DEFAULT_SESSION,
      log,
      spawn: () => {
        throw new Error('ENOENT rtsps://10.0.0.1/tok?secret=1')
      },
    })
    throwingSink.write(makeRtpOpus({ seq: 1, timestamp: 0 }))
    await vi.waitFor(() => expect(log.warn).toHaveBeenCalled())
    expect(log.warn.mock.calls.flat().join(' ')).toContain('<stream-url-redacted>')

    const syncExitSink = new ModernTalkbackSink({
      deviceId: 'cam1',
      label: 'Doorbell',
      ffmpegPath: '/usr/bin/ffmpeg',
      hasOpus: true,
      createTalkbackSession: async () => DEFAULT_SESSION,
      log,
      spawn: () => {
        const child = makeFakeChild()
        const origOn = child.on.bind(child)
        child.on = ((event: string, listener: (...args: unknown[]) => void) => {
          origOn(event, listener)
          if (event === 'close')
            child.emit('close', 1)
          return child
        }) as typeof child.on
        return child as unknown as ChildProcess
      },
    })
    syncExitSink.write(makeRtpOpus({ seq: 1, timestamp: 0 }))
    await new Promise(r => setImmediate(r))
    syncExitSink[Symbol.dispose]()
  })

  it('rejects RTP packets with the padding bit set and no trailing bytes, ignores post-dispose session errors, and stops emitting if ffmpeg exits while draining buffered packets', async () => {
    // RTP v2 header with padding bit set (0xA0) and zero payload/padding bytes (end === offset).
    const emptyPadded = Buffer.alloc(12)
    emptyPadded[0] = 0xA0
    emptyPadded[1] = 110
    expect(parseRtpOpusPacket(emptyPadded)).toBeUndefined()

    // Session creation rejects AFTER dispose: no warning is logged.
    let rejectSession!: (error: Error) => void
    const disposedHarness = makeHarness({
      createTalkbackSession: () => new Promise<TalkbackSession>((_resolve, reject) => {
        rejectSession = reject
      }),
    })
    disposedHarness.sink.write(makeRtpOpus({ seq: 1, timestamp: 0 }))
    disposedHarness.sink[Symbol.dispose]()
    rejectSession(new Error('late network error'))
    await new Promise(r => setImmediate(r))
    expect(disposedHarness.log.warn).not.toHaveBeenCalled()
    expect(disposedHarness.log.info).not.toHaveBeenCalled()

    // If ffmpeg exits synchronously on header write while draining buffered packets,
    // emitOggPacket returns early without writing any further pages.
    let childRef!: FakeChild
    const log = {
      info: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
    }
    const drainingExitSink = new ModernTalkbackSink({
      deviceId: 'cam1',
      label: 'Doorbell',
      ffmpegPath: '/usr/bin/ffmpeg',
      hasOpus: true,
      createTalkbackSession: async () => DEFAULT_SESSION,
      log,
      spawn: () => {
        childRef = makeFakeChild()
        childRef.stdin.write = (buf: Buffer) => {
          childRef.stdin.written.push(buf)
          if (childRef.stdin.written.length === 2)
            childRef.emit('close', 1)
          return true
        }
        return childRef as unknown as ChildProcess
      },
    })
    drainingExitSink.write(makeRtpOpus({ seq: 1, timestamp: 0 }))
    await vi.waitFor(() => expect(childRef).toBeDefined())
    expect(childRef.stdin.written).toHaveLength(2)
    drainingExitSink[Symbol.dispose]()

    // Omitting `codec` defaults to opus in both buildTalkbackArgs and ModernTalkbackSink.
    const defaultCodecArgs = buildTalkbackArgs({
      destination: 'rtp://10.0.0.1:7004',
      sampleRate: 24000,
    })
    expect(defaultCodecArgs).toContain('libopus')

    const noCodecHarness = makeHarness({
      createTalkbackSession: async () => ({
        url: 'rtp://10.0.0.1:7004',
        samplingRate: 24000,
        bitsPerSample: 16,
      } as unknown as TalkbackSession),
    })
    noCodecHarness.sink.write(makeRtpOpus({ seq: 1, timestamp: 0 }))
    await vi.waitFor(() => expect(noCodecHarness.children).toHaveLength(1))
    expect(noCodecHarness.children[0]!.args).toContain('libopus')
    noCodecHarness.sink[Symbol.dispose]()
  })
})
