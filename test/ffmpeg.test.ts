import type { SpawnFn } from '../src/protect/ffmpeg.js'
import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { inspect } from 'node:util'
import { describe, expect, it, vi } from 'vitest'
import { FfmpegProcess, hevcEncoderCandidates, probeFfmpeg, redactStreamUrls, runFfmpeg, splitOnLastToken } from '../src/protect/ffmpeg.js'

const fixture = (n: string) => JSON.parse(readFileSync(`test/fixtures/ffmpeg/${n}.json`, 'utf8'))

describe('hevcEncoderCandidates', () => {
  it('offers every HEVC encoder the real hardware build claims, QSV then VAAPI then libx265', () => {
    const { hwaccels, encoders } = fixture('hardware')
    expect(hevcEncoderCandidates(hwaccels, encoders)).toEqual([
      { encoder: 'hevc_qsv', hwaccel: 'qsv' },
      { encoder: 'hevc_vaapi', hwaccel: 'vaapi' },
      { encoder: 'libx265' },
    ])
  })

  it('offers libx265 alone on the real software-only build', () => {
    const { hwaccels, encoders } = fixture('software')
    expect(hevcEncoderCandidates(hwaccels, encoders)).toEqual([
      { encoder: 'libx265' },
    ])
  })

  it('returns an empty list when neither hardware HEVC nor libx265 is compiled in', () => {
    expect(hevcEncoderCandidates('vaapi\n', ' V....D libx264 libx264 H.264\n')).toEqual([])
  })

  it('does not mistake an hevc_qsv mention in a description or prefix for an hevc_qsv encoder', () => {
    const encoders = [
      ' V..... h264_qsv H.264 (alternatives: hevc_qsv)',
      ' V..... hevc_qsv_experimental Experimental HEVC',
    ].join('\n')
    expect(hevcEncoderCandidates('qsv\n', encoders)).toEqual([])
  })
})

describe('probeFfmpeg', () => {
  const log = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }

  it('picks the hardware-capable path even when a software one comes first', async () => {
    const hw = fixture('hardware')
    const sw = fixture('software')
    const run = vi.fn(async (path: string, args: string[]) => {
      const f = path === '/usr/bin/ffmpeg'
        ? hw
        : sw
      return args.includes('-hwaccels')
        ? f.hwaccels
        : f.encoders
    })
    const caps = await probeFfmpeg({
      log,
      run,
      candidates: ['/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg'],
    })
    expect(caps).toEqual({
      path: '/usr/bin/ffmpeg',
      hevcEncoder: 'hevc_qsv',
      hevcHwaccel: 'qsv',
      hasOpus: true,
    })
    // Single pass per binary: `-encoders` is never run more than once per path, and H.264 is never trialled.
    expect(run.mock.calls.filter(([p, args]) => p === '/usr/bin/ffmpeg' && args.includes('-encoders'))).toHaveLength(1)
    expect(run.mock.calls.filter(([, args]) => args.includes('h264_qsv') || args.includes('h264_vaapi'))).toHaveLength(0)
  })

  it('honours a configured path without probing others', async () => {
    const hw = fixture('hardware')
    const run = vi.fn(async (_p: string, args: string[]) => args.includes('-hwaccels')
      ? hw.hwaccels
      : hw.encoders)
    const caps = await probeFfmpeg({
      log,
      run,
      candidates: ['/a', '/b'],
      configuredPath: '/custom/ffmpeg',
    })
    expect(caps.path).toBe('/custom/ffmpeg')
    expect(run).toHaveBeenCalledWith('/custom/ffmpeg', expect.arrayContaining(['-hwaccels']))
    expect(run).not.toHaveBeenCalledWith('/a', expect.anything())
  })

  it('falls back to a runnable software binary when none support hardware', async () => {
    const sw = fixture('software')
    const run = vi.fn(async (path: string, args: string[]) => {
      if (path === '/missing')
        throw new Error('ENOENT')
      return args.includes('-hwaccels')
        ? sw.hwaccels
        : sw.encoders
    })
    const caps = await probeFfmpeg({
      log,
      run,
      candidates: ['/missing', '/usr/local/bin/ffmpeg'],
    })
    expect(caps).toEqual({
      path: '/usr/local/bin/ffmpeg',
      hevcEncoder: 'libx265',
      hasOpus: true,
    })
  })

  it('falls through to vaapi when the qsv trial fails, rather than demoting to software', async () => {
    const hw = fixture('hardware')
    const run = vi.fn(async (_path: string, args: string[]) => {
      if (args.includes('hevc_qsv'))
        throw new Error('Device creation failed: -1313558101')
      if (args.includes('hevc_vaapi'))
        return ''
      return args.includes('-hwaccels')
        ? hw.hwaccels
        : hw.encoders
    })
    const caps = await probeFfmpeg({
      log,
      run,
      candidates: ['/usr/bin/ffmpeg'],
    })
    expect(caps).toEqual({
      path: '/usr/bin/ffmpeg',
      hevcEncoder: 'hevc_vaapi',
      hevcHwaccel: 'vaapi',
      hasOpus: true,
    })
  })

  it('falls back to libx265 and logs software warning when HEVC hardware trials fail', async () => {
    log.warn.mockClear()
    const hw = fixture('hardware')
    const run = vi.fn(async (_path: string, args: string[]) => {
      if (args.includes('hevc_qsv') || args.includes('hevc_vaapi'))
        throw new Error('HEVC hardware encode unsupported')
      if (args.includes('-hwaccels'))
        return hw.hwaccels
      if (args.includes('-encoders'))
        return hw.encoders
      return ''
    })
    const caps = await probeFfmpeg({
      log,
      run,
      candidates: ['/usr/bin/ffmpeg'],
    })
    expect(caps).toEqual({
      path: '/usr/bin/ffmpeg',
      hevcEncoder: 'libx265',
      hasOpus: true,
    })
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('software encoding (libx265)'))
  })

  it('omits hevcEncoder when no hardware HEVC works and libx265 is unavailable', async () => {
    log.warn.mockClear()
    const run = vi.fn(async (_path: string, args: string[]) => {
      if (args.includes('-hwaccels'))
        return ''
      if (args.includes('-encoders'))
        return ' V....D libx264 libx264 H.264\n'
      return ''
    })
    const caps = await probeFfmpeg({
      log,
      run,
      candidates: ['/usr/bin/ffmpeg'],
    })
    expect(caps).toEqual({
      path: '/usr/bin/ffmpeg',
      hasOpus: false,
    })
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('without an HEVC encoder'))
  })

  it('demotes to software only when every listed hardware HEVC encoder fails its trial', async () => {
    const hw = fixture('hardware')
    const run = vi.fn(async (_path: string, args: string[]) => {
      if (args.includes('-c:v'))
        throw new Error('Device creation failed: -22')
      return args.includes('-hwaccels')
        ? hw.hwaccels
        : hw.encoders
    })
    const caps = await probeFfmpeg({
      log,
      run,
      candidates: ['/usr/bin/ffmpeg'],
    })
    expect(caps).toEqual({
      path: '/usr/bin/ffmpeg',
      hevcEncoder: 'libx265',
      hasOpus: true,
    })
    expect(run.mock.calls.filter(([, args]) => args.includes('hevc_qsv'))).toHaveLength(1)
    expect(run.mock.calls.filter(([, args]) => args.includes('hevc_vaapi'))).toHaveLength(1)
  })

  it.each(['qsv', 'vaapi'] as const)('rejects a %s driver that only accepts bitrate-free encoding', async (hwaccel) => {
    const hw = fixture('hardware')
    const run = vi.fn(async (_path: string, args: string[]) => {
      if (args.includes('-hwaccels'))
        return hwaccel
      if (args.includes('-encoders'))
        return hw.encoders
      if (args.includes('-b:v'))
        throw new Error('Driver does not support any RC mode compatible with selected options (supported modes: CQP).')
      return ''
    })

    const caps = await probeFfmpeg({
      log,
      run,
      candidates: ['/usr/bin/ffmpeg'],
    })

    expect(caps.hevcEncoder).toBe('libx265')
    expect(caps.hevcHwaccel).toBeUndefined()
    expect(run).toHaveBeenCalledWith(
      '/usr/bin/ffmpeg',
      expect.arrayContaining([
        '-i',
        'nullsrc=s=1280x720:r=30:d=0.1',
        '-c:v',
        `hevc_${hwaccel}`,
        '-b:v',
        '600k',
      ]),
    )
  })

  it('tries vaapi when qsv accepts bitrate-free encoding but rejects a target bitrate', async () => {
    const hw = fixture('hardware')
    const run = vi.fn(async (_path: string, args: string[]) => {
      if (args.includes('-hwaccels'))
        return hw.hwaccels
      if (args.includes('-encoders'))
        return hw.encoders
      if (args.includes('hevc_qsv') && args.includes('-b:v'))
        throw new Error('Requested bitrate control is unavailable')
      return ''
    })

    const caps = await probeFfmpeg({
      log,
      run,
      candidates: ['/usr/bin/ffmpeg'],
    })

    expect(caps).toEqual({
      path: '/usr/bin/ffmpeg',
      hevcEncoder: 'hevc_vaapi',
      hevcHwaccel: 'vaapi',
      hasOpus: true,
    })
    expect(run.mock.calls.filter(([, args]) => args.includes('-b:v'))).toHaveLength(2)
  })

  it('stops at the first HEVC hardware encoder that works, without trialling the rest', async () => {
    const hw = fixture('hardware')
    const run = vi.fn(async (_path: string, args: string[]) =>
      args.includes('-hwaccels')
        ? hw.hwaccels
        : hw.encoders)
    const caps = await probeFfmpeg({
      log,
      run,
      candidates: ['/usr/bin/ffmpeg'],
    })
    expect(caps.hevcEncoder).toBe('hevc_qsv')
    expect(run.mock.calls.filter(([, args]) => args.includes('hevc_vaapi'))).toHaveLength(0)
  })

  it('continues past a software-only candidate to find a later candidate with hardware HEVC', async () => {
    const hw = fixture('hardware')
    const sw = fixture('software')
    const run = vi.fn(async (path: string, args: string[]) => {
      if (path === '/sw/ffmpeg') {
        return args.includes('-hwaccels')
          ? sw.hwaccels
          : sw.encoders
      }
      if (args.includes('hevc_qsv'))
        throw new Error('unsupported')
      if (args.includes('hevc_vaapi'))
        return ''
      return args.includes('-hwaccels')
        ? hw.hwaccels
        : hw.encoders
    })
    const caps = await probeFfmpeg({
      log,
      run,
      candidates: ['/sw/ffmpeg', '/hw/ffmpeg'],
    })
    expect(caps).toEqual({
      path: '/hw/ffmpeg',
      hevcEncoder: 'hevc_vaapi',
      hevcHwaccel: 'vaapi',
      hasOpus: true,
    })
  })

  it('throws when no candidate runs at all', async () => {
    const run = vi.fn(async () => {
      throw new Error('ENOENT')
    })
    await expect(probeFfmpeg({
      log,
      run,
      candidates: ['/a'],
    })).rejects.toThrow(/no usable ffmpeg/i)
  })
})

const SECRET = 'SENTINEL-TOKEN-DO-NOT-LOG'
const URL = `rtsps://192.0.2.1:7441/live?token=${SECRET}`

function fakeSpawn() {
  const proc = Object.assign(new EventEmitter(), {
    stderr: new EventEmitter(),
    stdout: new EventEmitter(),
    stdin: Object.assign(new EventEmitter(), {
      write: vi.fn(),
      end: vi.fn(),
    }),
    // Real child.kill() returns true once the signal was actually delivered.
    kill: vi.fn(() => true),
    killed: false,
  })
  const spawn: SpawnFn = vi.fn(() => proc as unknown as ReturnType<SpawnFn>)
  return { proc, spawn }
}

describe('redactStreamUrls', () => {
  it('removes an rtsps url', () => {
    expect(redactStreamUrls(`opening ${URL} now`)).not.toContain(SECRET)
  })

  it('removes a url from a full ffmpeg command echo', () => {
    const echo = `ffmpeg -rtsp_transport tcp -i ${URL} -c:v libx264 -f rtp srtp://...`
    const out = redactStreamUrls(echo)
    expect(out).not.toContain(SECRET)
    expect(out).toContain('-c:v libx264')
  })

  it('leaves text without urls untouched', () => {
    expect(redactStreamUrls('no url here')).toBe('no url here')
  })

  it('redacts srtp key parameters', () => {
    const line = '-srtp_out_params AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA== -f rtp'
    expect(redactStreamUrls(line)).not.toContain('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==')
    expect(redactStreamUrls(line)).toContain('-srtp_out_params')
  })

  it('redacts inbound srtp key parameters', () => {
    const line = '-srtp_in_params SECRETKEYSECRETKEYSECRETKEY== -i srtp://127.0.0.1:5000'
    expect(redactStreamUrls(line)).not.toContain('SECRETKEYSECRETKEYSECRETKEY==')
  })

  // The form the TALKBACK key actually travels in. That path emits no
  // -srtp_in_params/-srtp_out_params at all: the key is on the `a=crypto` line
  // of an SDP fed on stdin, and ffmpeg echoes the offending SDP line back on
  // stderr when it cannot parse it — straight into a warn on a non-zero exit.
  it('redacts the srtp key on an echoed sdp crypto line', () => {
    const line = 'Failed to parse: a=crypto:1 AES_CM_128_HMAC_SHA1_80 inline:U0VDUkVUS0VZU0VDUkVUU0FMVA=='
    const out = redactStreamUrls(line)
    expect(out).not.toContain('U0VDUkVUS0VZU0VDUkVUU0FMVA==')
    expect(out).toContain('inline:<srtp-key-redacted>')
    // The rest of the diagnostic survives, or the line explains nothing.
    expect(out).toContain('AES_CM_128_HMAC_SHA1_80')
  })

  it('still redacts stream urls', () => {
    expect(redactStreamUrls('rtsps://host:7441/token')).toBe('<stream-url-redacted>')
  })
})

// The structural half of the redaction fix: redaction only ever runs on whole
// whitespace-delimited tokens, so a URL cut anywhere by a chunk boundary is
// still one token when it is matched. Asserted on VALUES, not on the log line —
// the log-line tests below cannot tell a correct split from a lucky one.
describe('splitOnLastToken', () => {
  it('holds back the unterminated tail and releases everything before it', () => {
    expect(splitOnLastToken('opening rtsps://host/a?token=abc')).toEqual({
      complete: 'opening ',
      pending: 'rtsps://host/a?token=abc',
    })
  })

  it('holds nothing back once the token is terminated', () => {
    expect(splitOnLastToken('opening rtsps://host/a?token=abc\n')).toEqual({
      complete: 'opening rtsps://host/a?token=abc\n',
      pending: '',
    })
  })

  it('treats every kind of whitespace as a terminator', () => {
    expect(splitOnLastToken('a\tb').pending).toBe('b')
    expect(splitOnLastToken('a\r\nb').pending).toBe('b')
    expect(splitOnLastToken('a b ').pending).toBe('')
  })

  // The tail is held until it completes, so it has to be bounded or it is an
  // unbounded buffer on a process that can emit megabytes.
  it('drops a tail past the limit instead of holding it forever', () => {
    expect(splitOnLastToken('x'.repeat(4097), 4096).pending).toBe('')
    expect(splitOnLastToken('x'.repeat(4096), 4096).pending).toHaveLength(4096)
    // The default bound is the one FfmpegProcess actually runs with.
    expect(splitOnLastToken('x'.repeat(100_000)).pending).toBe('')
  })

  // `-srtp_out_params SECRET` is TWO tokens, so holding back only the last one
  // is not enough: a chunk ending at the space looks complete (a flag with
  // nothing after it to redact) and the next chunk arrives as a bare key with no
  // flag in front of it for redactStreamUrls to match on.
  it('holds back a dangling srtp flag whose value has not arrived yet', () => {
    expect(splitOnLastToken('opening -srtp_out_params ')).toEqual({
      complete: 'opening ',
      pending: '-srtp_out_params ',
    })
    expect(splitOnLastToken('opening -srtp_in_params SEC')).toEqual({
      complete: 'opening ',
      pending: '-srtp_in_params SEC',
    })
  })

  it('releases an srtp flag once its value is terminated', () => {
    expect(splitOnLastToken('-srtp_out_params KEY== -f rtp\n')).toEqual({
      complete: '-srtp_out_params KEY== -f rtp\n',
      pending: '',
    })
  })
})

// Codex reproduced the leak this describes against the checkout: the key
// survived a chunk boundary between the flag and its value and reached
// log.warn. Every plausible boundary is exercised, because the one that leaked
// was the one nobody had thought of.
describe('an srtp key split across chunk boundaries', () => {
  const SENTINEL = 'PLANTED-SRTP-SENTINEL-DO-NOT-LOG=='
  const lines = [
    `Error: -srtp_out_params ${SENTINEL} -f rtp\n`,
    `Error: -srtp_in_params ${SENTINEL} -i srtp://127.0.0.1:5000\n`,
    `a=crypto:1 AES_CM_128_HMAC_SHA1_80 inline:${SENTINEL}\r\n`,
    // No trailing whitespace at all: ffmpeg's last line often has none, so the
    // key is never terminated by anything but the process ending.
    `Error: -srtp_out_params ${SENTINEL}`,
  ]

  /** Runs one two-chunk split and returns what actually reached the log. */
  function leakThrough(line: string, split: number): string {
    const log = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    }
    const { proc, spawn } = fakeSpawn()
    const p = new FfmpegProcess({
      path: '/usr/bin/ffmpeg',
      args: [],
      log,
      spawn,
    })
    p.start()
    proc.stderr.emit('data', Buffer.from(line.slice(0, split)))
    proc.stderr.emit('data', Buffer.from(line.slice(split)))
    proc.emit('close', 1)
    // Positive first: an empty log satisfies every negative assertion below.
    expect(log.warn).toHaveBeenCalledTimes(1)
    expect(inspect(log.warn.mock.calls, { depth: 10 })).not.toContain(SENTINEL.slice(0, 10))
    return log.warn.mock.calls[0]![0] as string
  }

  for (const line of lines) {
    // EVERY index, not a hand-picked few: the boundary that leaked in
    // production — between the flag and its value — is precisely the one a
    // hand-picked list had missed.
    it(`survives every split of ${JSON.stringify(line.slice(0, 30))}…`, () => {
      for (let split = 0; split <= line.length; split++) {
        const message = leakThrough(line, split)
        const where = `split at ${split}: ${JSON.stringify(message)}`
        expect(message, where).toContain('ffmpeg exited with code 1')
        // The VALUE, not merely the absence of the key: a redactor that dropped
        // the whole line would leak nothing and diagnose nothing either.
        expect(message, where).toContain('<srtp-key-redacted>')
        expect(message, where).not.toContain(SENTINEL)
        // Fragments count too — half a key is still key material.
        expect(message, where).not.toContain(SENTINEL.slice(0, 10))
      }
    })
  }

  // Three chunks, so the flag, the key and the terminator each land alone: the
  // middle chunk is a bare key with no context on either side.
  it('never leaks a key that arrives entirely on its own', () => {
    const log = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    }
    const { proc, spawn } = fakeSpawn()
    const p = new FfmpegProcess({
      path: '/usr/bin/ffmpeg',
      args: [],
      log,
      spawn,
    })
    p.start()
    proc.stderr.emit('data', Buffer.from('Error: -srtp_out_params '))
    proc.stderr.emit('data', Buffer.from(SENTINEL))
    proc.stderr.emit('data', Buffer.from(' -f rtp\n'))
    proc.emit('close', 1)

    const message = log.warn.mock.calls[0]?.[0] as string
    expect(message).toContain('-srtp_out_params <srtp-key-redacted>')
    expect(message).not.toContain(SENTINEL.slice(0, 10))
  })
})

describe('ffmpegProcess', () => {
  const log = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }

  it('never lets a stream url reach the log on failure', () => {
    log.warn.mockClear()
    const { proc, spawn } = fakeSpawn()
    const p = new FfmpegProcess({
      path: '/usr/bin/ffmpeg',
      args: ['-i', URL],
      log,
      spawn,
    })
    p.start()
    proc.stderr.emit('data', Buffer.from(`Error opening input ${URL}\n`))
    proc.emit('close', 1)

    // Positive assertion first: the vacuous-pass hole is that "no secret
    // present" is trivially true of an empty call list. Prove the warning
    // actually fired before proving it is clean.
    expect(log.warn).toHaveBeenCalledTimes(1)
    expect(log.warn.mock.calls[0]?.[0]).toContain('ffmpeg exited with code 1')

    const logged = inspect(log.warn.mock.calls, { depth: 10 })
    expect(logged).not.toContain(SECRET)
    expect(log.warn.mock.calls.flat().every(a => typeof a === 'string')).toBe(true)
  })

  it('redacts a chunk before truncation, so a scheme cut off by the 4000-char bound cannot leak a token', () => {
    log.warn.mockClear()
    const { proc, spawn } = fakeSpawn()
    const p = new FfmpegProcess({
      path: '/usr/bin/ffmpeg',
      args: [],
      log,
      spawn,
    })
    p.start()

    // Pad past the buffer's 4000-char bound so a naive "append then slice"
    // would cut the `rtsps://` scheme off the URL, leaving redactStreamUrls
    // (which only matches an intact scheme) nothing to match.
    const padding = 'x'.repeat(4000)
    proc.stderr.emit('data', Buffer.from(`${padding}${URL}\n`))
    proc.emit('close', 1)

    expect(log.warn).toHaveBeenCalledTimes(1)
    const logged = inspect(log.warn.mock.calls, { depth: 10 })
    expect(logged).not.toContain(SECRET)
  })

  // The third distinct shape of this leak on this branch. Per-chunk redaction
  // fixed truncate-then-redact but could never match a URL whose `rtsps://`
  // arrives in one `data` event and whose token arrives in the next — which is
  // simply what a pipe does to a long line.
  it('redacts a url whose scheme and token arrive in separate data events', () => {
    log.warn.mockClear()
    const { proc, spawn } = fakeSpawn()
    const p = new FfmpegProcess({
      path: '/usr/bin/ffmpeg',
      args: [],
      log,
      spawn,
    })
    p.start()

    // Split inside the scheme AND inside the token: two boundaries, one URL.
    proc.stderr.emit('data', Buffer.from('Error opening input rtsp'))
    proc.stderr.emit('data', Buffer.from('s://192.0.2.1:7441/live?token=SENTINEL-'))
    proc.stderr.emit('data', Buffer.from('TOKEN-DO-NOT-LOG failed\n'))
    proc.emit('close', 1)

    expect(log.warn).toHaveBeenCalledTimes(1)
    const message = log.warn.mock.calls[0]?.[0] as string
    // Positive first: prove the line carries the diagnostic before proving it
    // carries no secret. An empty stderr would satisfy the negative alone.
    expect(message).toContain('ffmpeg exited with code 1')
    expect(message).toContain('Error opening input')
    expect(message).not.toContain(SECRET)
    expect(message).not.toContain('SENTINEL')
  })

  // ffmpeg's last line frequently has no trailing newline, so the token that
  // ends the stream is never terminated by whitespace at all.
  it('redacts a split url that the process never terminates with whitespace', () => {
    log.warn.mockClear()
    const { proc, spawn } = fakeSpawn()
    const p = new FfmpegProcess({
      path: '/usr/bin/ffmpeg',
      args: [],
      log,
      spawn,
    })
    p.start()

    proc.stderr.emit('data', Buffer.from('opening rtsps://192.0.2.1:7441/live?token='))
    proc.stderr.emit('data', Buffer.from(SECRET))
    proc.emit('close', 1)

    expect(log.warn).toHaveBeenCalledTimes(1)
    const message = log.warn.mock.calls[0]?.[0] as string
    // The placeholder, not just the absence of the secret: a held-back tail that
    // is silently DROPPED at close would also contain no secret, while throwing
    // away the line that explains the failure.
    expect(message).toContain('opening <stream-url-redacted>')
  })

  // The sentinel: same shape as the stream-url leak test above, but for the
  // SRTP key ffmpeg echoes when talkback fails. `util.inspect` on the whole
  // captured call list is the same check that has caught a raw-error leak
  // before, so it stays the assertion even though nothing here throws.
  it('never leaks an srtp key through a failed process', () => {
    log.warn.mockClear()
    const SRTP_SECRET = 'PLANTEDSENTINELKEY=='
    const { proc, spawn } = fakeSpawn()
    const p = new FfmpegProcess({
      path: '/usr/bin/ffmpeg',
      args: ['-srtp_out_params', SRTP_SECRET],
      log,
      spawn,
    })
    p.start()
    proc.stderr.emit('data', Buffer.from(`-srtp_out_params ${SRTP_SECRET} -f rtp\n`))
    proc.emit('close', 1)

    expect(log.warn).toHaveBeenCalledTimes(1)
    expect(log.warn.mock.calls[0]?.[0]).toContain('ffmpeg exited with code 1')

    const logged = inspect(log.warn.mock.calls, { depth: 10 })
    expect(logged).not.toContain(SRTP_SECRET)
  })

  it('tracks and releases an active slot', () => {
    const { proc, spawn } = fakeSpawn()
    const p = new FfmpegProcess({
      path: '/usr/bin/ffmpeg',
      args: [],
      log,
      spawn,
    })
    p.start()
    expect(p.running).toBe(true)
    proc.emit('close', 0)
    expect(p.running).toBe(false)
  })

  it('stop() is idempotent', () => {
    const { proc, spawn } = fakeSpawn()
    const p = new FfmpegProcess({
      path: '/usr/bin/ffmpeg',
      args: [],
      log,
      spawn,
    })
    p.start()
    p.stop()
    p.stop()
    expect(proc.kill).toHaveBeenCalledTimes(1)
  })

  it('start() refuses to spawn a second child on the same instance', () => {
    const { spawn } = fakeSpawn()
    const p = new FfmpegProcess({
      path: '/usr/bin/ffmpeg',
      args: [],
      log,
      spawn,
    })
    p.start()
    expect(() => p.start()).toThrow(/start\(\) called twice/)
    expect(spawn).toHaveBeenCalledTimes(1)
  })

  it('stop() retries when the kill signal was not actually delivered, and stops retrying once it is', () => {
    const { proc, spawn } = fakeSpawn()
    proc.kill.mockReturnValueOnce(false) // first delivery fails
    const p = new FfmpegProcess({
      path: '/usr/bin/ffmpeg',
      args: [],
      log,
      spawn,
    })
    p.start()
    p.stop() // fails: does not latch `killed`
    p.stop() // retries, succeeds (fakeSpawn's default kill() returns true)
    p.stop() // already killed: no further attempt
    expect(proc.kill).toHaveBeenCalledTimes(2)
  })

  // The return value is how the caller learns it is holding an orphan: false
  // means the process is still running and must stay tracked for a retry.
  it('stop() reports whether the kill actually landed', () => {
    const { proc, spawn } = fakeSpawn()
    proc.kill.mockReturnValueOnce(false)
    const p = new FfmpegProcess({
      path: '/usr/bin/ffmpeg',
      args: [],
      log,
      spawn,
    })
    p.start()

    expect(p.stop()).toBe(false)
    // Still running, so it still holds its slot — the count must not have moved.
    expect(p.running).toBe(true)
    expect(p.stop()).toBe(true)

    proc.emit('close', null)
  })

  // Nothing left to kill: a process that already exited needs no retry, and
  // reporting false for it would keep a corpse in the caller's map forever.
  it('stop() reports success for a process that already exited, and for one never started', () => {
    const { proc, spawn } = fakeSpawn()
    const p = new FfmpegProcess({
      path: '/usr/bin/ffmpeg',
      args: [],
      log,
      spawn,
    })
    p.start()
    proc.emit('close', 0)
    proc.kill.mockReturnValue(false)

    expect(p.stop()).toBe(true)
    expect(proc.kill).not.toHaveBeenCalled()

    expect(new FfmpegProcess({
      path: '/usr/bin/ffmpeg',
      args: [],
      log,
      spawn,
    }).stop()).toBe(true)
  })

  it('calls onExit exactly once when a failed spawn emits error then close', () => {
    const onExit = vi.fn()
    const { proc, spawn } = fakeSpawn()
    const p = new FfmpegProcess({
      path: '/usr/bin/ffmpeg',
      args: [],
      log,
      spawn,
      onExit,
    })
    p.start()
    proc.emit('error', new Error('ENOENT'))
    proc.emit('close', null)
    expect(onExit).toHaveBeenCalledTimes(1)
    expect(p.running).toBe(false)
  })

  it('is a pure process runner with no static concurrency globals', () => {
    expect('activeCount' in FfmpegProcess).toBe(false)
  })

  it('writes the stdin payload and ends the stream', () => {
    const { proc, spawn } = fakeSpawn()
    new FfmpegProcess({
      path: '/usr/bin/ffmpeg',
      args: [],
      log,
      spawn,
      stdin: 'v=0\r\n',
    }).start()
    expect(proc.stdin.write).toHaveBeenCalledExactlyOnceWith('v=0\r\n')
    expect(proc.stdin.end).toHaveBeenCalledOnce()
  })

  it('leaves stdin alone when no payload is given', () => {
    const { proc, spawn } = fakeSpawn()
    new FfmpegProcess({
      path: '/usr/bin/ffmpeg',
      args: [],
      log,
      spawn,
    }).start()
    expect(proc.stdin.write).not.toHaveBeenCalled()
    expect(proc.stdin.end).not.toHaveBeenCalled()
  })

  it('streams chunks to stdin and closes cleanly when keepStdinOpen is enabled', () => {
    const { proc, spawn } = fakeSpawn()
    const ffmpeg = new FfmpegProcess({
      path: '/usr/bin/ffmpeg',
      args: [],
      log,
      spawn,
      keepStdinOpen: true,
    })
    expect(ffmpeg.writeStdin(Buffer.from('before-start'))).toBe(false)

    ffmpeg.start()
    expect(proc.stdin.end).not.toHaveBeenCalled()
    expect(ffmpeg.writeStdin(Buffer.from('OggS'))).toBe(true)
    expect(proc.stdin.write).toHaveBeenCalledWith(Buffer.from('OggS'))
    expect(() => proc.stdin.emit('error', Object.assign(new Error('EPIPE'), { code: 'EPIPE' }))).not.toThrow()

    ffmpeg.endStdin()
    expect(proc.stdin.end).toHaveBeenCalledOnce()

    proc.emit('close', 0)
    expect(ffmpeg.writeStdin(Buffer.from('after-close'))).toBe(false)
  })

  it('delivers stdout chunks in order', () => {
    const seen: string[] = []
    const { proc, spawn } = fakeSpawn()
    new FfmpegProcess({
      path: '/usr/bin/ffmpeg',
      args: [],
      log,
      onStdout: c => seen.push(c.toString()),
      spawn,
    }).start()
    proc.stdout.emit('data', Buffer.from('a'))
    proc.stdout.emit('data', Buffer.from('b'))
    expect(seen).toEqual(['a', 'b'])
  })

  it('does not read stdout when no consumer is given', () => {
    const { proc, spawn } = fakeSpawn()
    new FfmpegProcess({
      path: '/usr/bin/ffmpeg',
      args: [],
      log,
      spawn,
    }).start()
    expect(proc.stdout.listenerCount('data')).toBe(0)
  })

  it('does not throw when the child has no stdout stream', () => {
    const { proc, spawn } = fakeSpawn()
    // @ts-expect-error simulating a ChildProcess whose stdout is null, as Node's types allow
    proc.stdout = undefined
    expect(() => new FfmpegProcess({
      path: '/usr/bin/ffmpeg',
      args: [],
      log,
      onStdout: () => {},
      spawn,
    }).start()).not.toThrow()
  })

  it('does not throw when the child has no stdin stream', () => {
    const { proc, spawn } = fakeSpawn()
    // @ts-expect-error simulating a ChildProcess whose stdin is null, as Node's types allow
    proc.stdin = undefined
    expect(() => new FfmpegProcess({
      path: '/usr/bin/ffmpeg',
      args: [],
      log,
      spawn,
      stdin: 'v=0\r\n',
    }).start()).not.toThrow()
  })

  // Node's EventEmitter treats 'error' specially: emitting it with zero
  // listeners throws synchronously, which is exactly how an unhandled EPIPE
  // on child.stdin would crash the host Homebridge process. Emitting through
  // the real EventEmitter (not a spy) is what makes this test fail honestly
  // without the fix, rather than merely checking a listener was registered.
  it('does not crash when child.stdin emits an error (e.g. EPIPE from a dead process)', () => {
    const { proc, spawn } = fakeSpawn()
    const p = new FfmpegProcess({
      path: '/usr/bin/ffmpeg',
      args: [],
      log,
      spawn,
      stdin: 'v=0\r\n',
    })
    p.start()
    expect(() => proc.stdin.emit('error', Object.assign(new Error('EPIPE'), { code: 'EPIPE' }))).not.toThrow()
  })

  // Same rule on the readable side: the recording delegate reads fMP4 from
  // stdout for hours, and an ECONNRESET or EPIPE there with no listener takes
  // the whole Homebridge process down.
  it('does not crash when child.stdout emits an error', () => {
    const { proc, spawn } = fakeSpawn()
    new FfmpegProcess({
      path: '/usr/bin/ffmpeg',
      args: [],
      log,
      spawn,
      onStdout: () => {},
    }).start()
    expect(() => proc.stdout.emit('error', Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' }))).not.toThrow()
  })

  it('passes the redacted failure summary to onExit on non-zero exit and undefined on clean exit', () => {
    const { proc, spawn } = fakeSpawn()
    const seen: (string | undefined)[] = []
    new FfmpegProcess({
      path: '/usr/bin/ffmpeg',
      args: [],
      log,
      spawn,
      onExit: failure => seen.push(failure),
    }).start()

    proc.stderr.emit('data', Buffer.from('error reading rtsps://10.0.0.1:7441/abc?token=SECRET\n'))
    proc.emit('close', 1)

    expect(seen).toHaveLength(1)
    expect(seen[0]).toContain('code 1')
    expect(seen[0]).toContain('<stream-url-redacted>')
    expect(seen[0]).not.toContain('SECRET')

    const { proc: cleanProc, spawn: cleanSpawn } = fakeSpawn()
    const cleanSeen: (string | undefined)[] = []
    new FfmpegProcess({
      path: '/usr/bin/ffmpeg',
      args: [],
      log,
      spawn: cleanSpawn,
      onExit: failure => cleanSeen.push(failure),
    }).start()
    cleanProc.emit('close', 0)
    expect(cleanSeen).toEqual([undefined])
  })

  it('returns false from writeStdin when stdin.write throws and ignores endStdin before start', () => {
    const { proc, spawn } = fakeSpawn()
    proc.stdin.write.mockImplementation(() => {
      throw new Error('EPIPE')
    })
    const ffmpeg = new FfmpegProcess({
      path: '/usr/bin/ffmpeg',
      args: [],
      log,
      spawn,
      keepStdinOpen: true,
    })

    expect(() => ffmpeg.endStdin()).not.toThrow()
    ffmpeg.start()
    expect(ffmpeg.writeStdin(Buffer.from('OggS'))).toBe(false)
  })
})

describe('runFfmpeg', () => {
  it('executes a binary and returns its stdout', async () => {
    const output = await runFfmpeg(process.execPath, ['-e', 'process.stdout.write("ffmpeg-ok")'])
    expect(output).toBe('ffmpeg-ok')
  })

  it('covers default probe runner, default candidates, configured-path failure message, and default spawn', async () => {
    const log = {
      info: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
    }

    // Default `run` (`runFfmpeg`) + `configuredPath` failure message.
    await expect(probeFfmpeg({
      log,
      configuredPath: '/nonexistent/homebridge-protect-ffmpeg-test',
    })).rejects.toThrow(/Configured ffmpeg path "\/nonexistent\/homebridge-protect-ffmpeg-test" is not usable/)

    // Default `FFMPEG_CANDIDATES` when neither `configuredPath` nor `candidates` is provided.
    await expect(probeFfmpeg({
      log,
      run: async () => {
        throw new Error('ENOENT')
      },
    })).rejects.toThrow(/Found no usable ffmpeg/)

    // Default `nodeSpawn` in FfmpegProcess.
    const exited = new Promise<string | undefined>((resolve) => {
      new FfmpegProcess({
        path: process.execPath,
        args: ['-e', 'process.exit(0)'],
        log,
        onExit: resolve,
      }).start()
    })
    await expect(exited).resolves.toBeUndefined()
  })
})
