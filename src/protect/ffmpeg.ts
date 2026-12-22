import type { Buffer } from 'node:buffer'
import type { ChildProcess } from 'node:child_process'
import { execFile, spawn as nodeSpawn } from 'node:child_process'
import { promisify } from 'node:util'
import { errorMessage } from './errors.js'

const execFileAsync = promisify(execFile)

/** Candidate binaries, best-known-hardware first. */
export const FFMPEG_CANDIDATES = ['/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg', 'ffmpeg']

export type HevcEncoder = 'hevc_qsv' | 'hevc_vaapi' | 'libx265'
export type Hwaccel = 'qsv' | 'vaapi'

export interface VideoEncoderCandidate<E extends string = HevcEncoder> {
  encoder: E
  hwaccel?: Hwaccel
}

export interface FfmpegCapabilities {
  path: string
  hevcEncoder?: HevcEncoder
  hevcHwaccel?: Hwaccel
  hasOpus: boolean
}

export type RunFfmpeg = (path: string, args: string[]) => Promise<string>

export const runFfmpeg: RunFfmpeg = async (path, args) => {
  const { stdout } = await execFileAsync(path, args, { timeout: 10_000 })
  return stdout
}

/**
 * An encoder line looks like ` V..... hevc_qsv  HEVC (Intel Quick Sync) ... `.
 * Anchoring on a word boundary matters: the same list contains `h264_qsv` and
 * `mjpeg_qsv`, and a substring match on "qsv" would select an unrelated codec.
 */
export function hasEncoder(encoders: string, name: string): boolean {
  return new RegExp(`^\\s*\\S+\\s+${name}\\b`, 'm').test(encoders)
}

function hasHwaccel(hwaccels: string, name: string): boolean {
  return new RegExp(`^\\s*${name}\\s*$`, 'm').test(hwaccels)
}

/**
 * Every HEVC encoder this build claims, best first: Intel Quick Sync, then
 * VAAPI, then software `libx265` if compiled into this build.
 *
 * A LIST and not a single pick, because claiming is not working: measured on
 * the reference console (i7-8700K / UHD 630), `/usr/bin/ffmpeg` lists both
 * QSV and VAAPI, and QSV fails outright (`Device creation failed: -1313558101`)
 * while VAAPI encodes fine. Trying each hardware candidate before falling back
 * to software ensures hardware acceleration is used whenever available.
 */
export function hevcEncoderCandidates(hwaccels: string, encoders: string): VideoEncoderCandidate<HevcEncoder>[] {
  const candidates: VideoEncoderCandidate<HevcEncoder>[] = []
  if (hasHwaccel(hwaccels, 'qsv') && hasEncoder(encoders, 'hevc_qsv'))
    candidates.push({ encoder: 'hevc_qsv', hwaccel: 'qsv' })
  if (hasHwaccel(hwaccels, 'vaapi') && hasEncoder(encoders, 'hevc_vaapi'))
    candidates.push({ encoder: 'hevc_vaapi', hwaccel: 'vaapi' })
  if (hasEncoder(encoders, 'libx265'))
    candidates.push({ encoder: 'libx265' })
  return candidates
}

/**
 * A short 720p encode at a target bitrate. Being *listed* by `-encoders` says only
 * that the build was compiled with the encoder — not that this container can
 * open `/dev/dri`, that the driver is installed, or that the GPU is not already
 * exhausted. Committing to VAAPI on a listing alone makes every live view fail
 * at the moment a user presses play, with no fallback. A bitrate-free trial can
 * also pass on a CQP-only driver that rejects live view's bitrate-controlled output.
 */
export function viabilityArgs(caps: VideoEncoderCandidate<string>): string[] {
  const source = [
    '-hide_banner',
    '-f',
    'lavfi',
    '-i',
    'nullsrc=s=1280x720:r=30:d=0.1',
  ]
  const output = ['-b:v', '600k', '-f', 'null', '-']
  if (caps.hwaccel === 'vaapi') {
    return [
      ...source,
      '-vaapi_device',
      '/dev/dri/renderD128',
      '-vf',
      'format=nv12,hwupload',
      '-c:v',
      caps.encoder,
      ...output,
    ]
  }
  return [
    ...source,
    '-init_hw_device',
    'qsv=hw',
    '-filter_hw_device',
    'hw',
    '-vf',
    'format=nv12,hwupload=extra_hw_frames=64',
    '-c:v',
    caps.encoder,
    ...output,
  ]
}

interface ProbeOptions {
  log: { info: (m: string) => void, warn: (m: string) => void, debug: (m: string) => void }
  run?: RunFfmpeg
  candidates?: string[]
  configuredPath?: string
}

async function selectViableEncoder<E extends string>(
  path: string,
  candidates: VideoEncoderCandidate<E>[],
  run: RunFfmpeg,
  log: ProbeOptions['log'],
): Promise<VideoEncoderCandidate<E> | undefined> {
  for (const candidate of candidates) {
    if (!candidate.hwaccel)
      return candidate
    try {
      await run(path, viabilityArgs(candidate))
      return candidate
    }
    catch (error) {
      // Listed but not usable — no /dev/dri in the container, no driver, or
      // the GPU is busy. Try the next hardware encoder before giving up on
      // hardware altogether.
      log.debug(`ffmpeg at ${path} lists ${candidate.encoder} but cannot use it: ${errorMessage(error)}`)
    }
  }
  return undefined
}

export async function probeFfmpeg(options: ProbeOptions): Promise<FfmpegCapabilities> {
  const run = options.run ?? runFfmpeg
  const paths = options.configuredPath
    ? [options.configuredPath]
    : (options.candidates ?? FFMPEG_CANDIDATES)

  let fallback: FfmpegCapabilities | undefined
  for (const path of paths) {
    let hwaccels: string
    let encoders: string
    try {
      [hwaccels, encoders] = await Promise.all([
        run(path, ['-hide_banner', '-hwaccels']),
        run(path, ['-hide_banner', '-encoders']),
      ])
    }
    catch (error) {
      options.log.debug(`ffmpeg at ${path} is not usable: ${errorMessage(error)}`)
      continue
    }

    const hevcCandidates = hevcEncoderCandidates(hwaccels, encoders)
    const hasOpus = hasEncoder(encoders, 'libopus')

    const hevc = await selectViableEncoder(path, hevcCandidates, run, options.log)

    const resolved: FfmpegCapabilities = {
      path,
      ...(hevc
        ? {
            hevcEncoder: hevc.encoder,
            ...(hevc.hwaccel
              ? { hevcHwaccel: hevc.hwaccel }
              : {}),
          }
        : {}),
      hasOpus,
    }

    if (resolved.hevcHwaccel !== undefined) {
      options.log.info(`Using ffmpeg at ${path} with hardware encoding (${resolved.hevcEncoder}).`)
      return resolved
    }
    // Keep looking: a later candidate may have hardware support. `/usr/local/bin`
    // precedes `/usr/bin` on PATH in the Homebridge image, and the binary it
    // shadows is the one WITHOUT Intel support.
    fallback ??= resolved
  }

  if (!fallback) {
    throw new Error(options.configuredPath
      ? `Configured ffmpeg path "${options.configuredPath}" is not usable. Check the ffmpegPath plugin setting.`
      : 'Found no usable ffmpeg. Set ffmpegPath in the plugin settings.')
  }

  // warn, not info: software HEVC transcoding is CPU-expensive, and this line
  // is the user's signal that hardware acceleration isn't reaching the process.
  if (fallback.hevcEncoder) {
    options.log.warn(`Using ffmpeg at ${fallback.path} with software encoding (${fallback.hevcEncoder}). Live view transcoding will be CPU-expensive; see the README on enabling hardware transcoding.`)
  }
  else {
    options.log.warn(`Using ffmpeg at ${fallback.path} without an HEVC encoder. Native HEVC cameras will still stream via passthrough, while H.264 cameras and scaled tiers require hevc_qsv, hevc_vaapi, or libx265.`)
  }
  return fallback
}

/**
 * Redacts stream URLs and any SRTP/SDP key material that ffmpeg may echo on
 * stderr on failure:
 *
 * - `rtsps://…` / `rtsp://…` — Protect input URLs carrying an auth token.
 * - `-srtp_in_params` / `-srtp_out_params <key|salt>` — defense-in-depth if
 *   any invocation ever echoes SRTP flags.
 * - `inline:<base64>` — defense-in-depth if an echoed SDP `a=crypto` line
 *   reaches stderr.
 *
 * Redaction happens BEFORE anything is logged — filtering afterwards means the
 * secret has already been formatted into a string somebody may hold a
 * reference to.
 */
export function redactStreamUrls(text: string): string {
  return text
    .replace(/rtsps?:\/\/\S+/gi, '<stream-url-redacted>')
    .replace(/(-srtp_(?:in|out)_params\s+)\S+/gi, '$1<srtp-key-redacted>')
    .replace(/(inline:)\S+/gi, '$1<srtp-key-redacted>')
}

/** How much redacted stderr is kept to explain a failure. */
const STDERR_LIMIT = 4000
/**
 * A whitespace-free run longer than this is not diagnostics, and holding it
 * unbounded waiting for a terminator would be the memory leak. Dropped rather
 * than redacted-and-kept: dropping cannot leak, redacting a fragment can.
 */
const TOKEN_LIMIT = 4096

/**
 * A trailing `-srtp_out_params` / `-srtp_in_params` whose VALUE has not arrived
 * yet, with everything after it. Two tokens, not one, which is exactly why
 * `\S*$` alone was not enough: a chunk ending `"-srtp_out_params "` looks
 * complete (a flag with nothing to redact), and the next chunk arrives as a bare
 * key with no flag in front of it to match on. Matching from the flag to the end
 * of the text keeps flag and value together until both are in hand.
 */
const DANGLING_SRTP_FLAG = /-srtp_(?:in|out)_params\s*\S*$/i

/**
 * Splits `text` into the part that is safe to redact now and the part that may
 * still be growing. A stream URL is one whitespace-delimited token, and a `data`
 * event can land anywhere inside it — including between `rtsps:` and the token —
 * so redaction must never run on a trailing fragment. `\S*$` matches exactly the
 * unterminated tail, and `search` returns where it starts.
 *
 * An SRTP key is held back further still: `redactStreamUrls` can only redact a
 * key it can SEE the flag for, so a boundary between the flag and its value
 * would let the value through as an innocent-looking token. The earlier of the
 * two boundaries wins.
 *
 * A tail past `tokenLimit` is DROPPED, not returned: holding it until a
 * terminator that may never come is the unbounded buffer, and a run that long is
 * not diagnostics anyway. Dropping cannot leak; redacting a fragment of it can.
 */
export function splitOnLastToken(text: string, tokenLimit = TOKEN_LIMIT): { complete: string, pending: string } {
  const flag = text.search(DANGLING_SRTP_FLAG)
  const tail = text.search(/\S*$/)
  const boundary = flag === -1
    ? tail
    : Math.min(flag, tail)
  const pending = text.slice(boundary)
  return {
    complete: text.slice(0, boundary),
    pending: pending.length > tokenLimit
      ? ''
      : pending,
  }
}

export type SpawnFn = (command: string, args: string[]) => ChildProcess

interface FfmpegProcessOptions {
  path: string
  args: string[]
  log: { warn: (m: string) => void }
  spawn?: SpawnFn
  /** Called once when the process ends, however it ends. Receives the redacted failure summary on error/non-zero exit. */
  onExit?: (failure?: string) => void
  /**
   * Written to the child's stdin at spawn, then closed.
   */
  stdin?: string
  /**
   * Keeps the child's stdin open after spawn so callers can stream binary media
   * via `writeStdin()` / `endStdin()` (used by modern talkback's Ogg Opus pipe).
   * Attaches a no-op error listener on `child.stdin` so EPIPE on child death
   * never crashes the Homebridge process.
   */
  keepStdinOpen?: boolean
  /**
   * Consumes stdout. Recording reads fragmented MP4 from here.
   *
   * Deliberately NOT routed through the stderr machinery: that path redacts and
   * retains text for diagnostics, and this is binary media — buffering it there
   * would leak memory and log nothing useful. stdout is never logged.
   */
  onStdout?: (chunk: Buffer) => void
}

/** Spawns, tracks and kills a single ffmpeg process. */
export class FfmpegProcess {
  private child?: ChildProcess
  /** Already redacted, always. Nothing unredacted is ever appended here. */
  private stderr = ''
  /** The unterminated trailing token, held back until it is complete. */
  private pendingStderr = ''
  /** Set once a kill signal has actually been delivered; guards stop()'s re-entry. */
  private killed = false
  /** Set once the process has actually exited; guards onExit's exactly-once contract. */
  private ended = false

  constructor(private readonly options: FfmpegProcessOptions) {}

  get running(): boolean {
    return this.child !== undefined && !this.ended
  }

  start(): void {
    if (this.child)
      throw new Error('FfmpegProcess.start() called twice on the same instance')

    const spawn = this.options.spawn ?? (nodeSpawn as SpawnFn)
    const child = spawn(this.options.path, this.options.args)
    this.child = child

    child.stderr?.on('data', (chunk: Buffer) => this.absorb(chunk.toString()))

    if (this.options.onStdout) {
      child.stdout?.on('data', (chunk: Buffer) => this.options.onStdout!(chunk))
      // Load-bearing despite looking empty: Node crashes the HOST process on an
      // unhandled 'error' event, and a readable pipe raises one on EPIPE or
      // ECONNRESET when the child dies mid-write. Homebridge going down because
      // one camera's ffmpeg was killed is not an acceptable failure mode.
      // Swallowed rather than logged for the same reason as stdin: the death is
      // reported with better detail by the 'close'/'error' handlers below, and
      // nothing from stdout may reach a log — it is binary media.
      child.stdout?.on('error', () => {})
    }

    if (this.options.stdin !== undefined) {
      // A child that has already died (or closed its own stdin) turns this
      // write into an EPIPE, delivered as an 'error' event on the stream —
      // and Node crashes the host process on an unhandled 'error' event.
      // Deliberately swallowed rather than logged: the same death is already
      // reported, with better detail (exit code, stderr tail), by the
      // 'close'/'error' handlers on the child below. Routing this into
      // finish() too would just risk winning the idempotency race and
      // burying that richer message behind a bare "stdin failed".
      child.stdin?.on('error', () => {})
      child.stdin?.write(this.options.stdin)
      child.stdin?.end()
    }
    else if (this.options.keepStdinOpen) {
      child.stdin?.on('error', () => {})
    }

    child.on('close', (code: number | null) => {
      this.flushStderr()
      const message = (code !== null && code !== 0)
        ? `ffmpeg exited with code ${code}: ${this.stderr.trim().split('\n').slice(-3).join(' | ')}`
        : undefined
      this.finish(message)
    })

    child.on('error', (error: Error) => {
      this.finish(`ffmpeg could not start: ${redactStreamUrls(errorMessage(error))}`)
    })
  }

  /**
   * The single place stderr enters this object, and the reason redaction is
   * structural rather than per-chunk: it runs only on whole tokens, and the
   * 4000-char bound is applied to text that is ALREADY redacted, so truncation
   * can only ever cut a placeholder. Both of the earlier leaks on this path —
   * truncate-then-redact, and redact-per-chunk — are shapes this cannot take.
   */
  private absorb(text: string): void {
    const { complete, pending } = splitOnLastToken(this.pendingStderr + text)
    this.pendingStderr = pending
    if (complete !== '')
      this.stderr = `${this.stderr}${redactStreamUrls(complete)}`.slice(-STDERR_LIMIT)
  }

  /** ffmpeg's last line often has no trailing newline; it is still one token. */
  private flushStderr(): void {
    if (this.pendingStderr === '')
      return
    const tail = this.pendingStderr
    this.pendingStderr = ''
    this.stderr = `${this.stderr}${redactStreamUrls(tail)}`.slice(-STDERR_LIMIT)
  }

  /**
   * Runs exactly once however the process ends (close or error, never both):
   * notifies the caller. A failed spawn emits `error` and then `close`, and
   * onExit's contract is exactly-once.
   */
  private finish(message: string | undefined): void {
    if (this.ended)
      return
    this.ended = true
    if (message !== undefined)
      this.options.log.warn(message)
    this.options.onExit?.(message)
  }

  /** Writes a binary chunk to stdin while the process is running. Returns false if unavailable. */
  writeStdin(chunk: Buffer): boolean {
    if (!this.running || !this.child?.stdin)
      return false
    try {
      this.child.stdin.write(chunk)
      return true
    }
    catch {
      return false
    }
  }

  /** Closes stdin cleanly while leaving process termination to exit/stop. */
  endStdin(): void {
    if (!this.child?.stdin)
      return
    try {
      this.child.stdin.end()
    }
    catch {
      // Already closed or destroyed; nothing to do.
    }
  }

  /**
   * True when this process needs no further attention: it has exited, it was
   * never started, or the kill signal was actually delivered. FALSE means an
   * orphan — kill() failed and the process is still running. The caller must
   * keep its handle and retry, because nothing else can.
   */
  stop(): boolean {
    if (this.ended || this.killed || !this.child)
      return true
    // Only treat the process as stopped once the signal was actually
    // delivered — a failed kill() must not make `running` lie, and must not
    // stop a future stop() call from retrying.
    if (this.child.kill('SIGKILL'))
      this.killed = true
    return this.killed
  }
}
