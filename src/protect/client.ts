import type { HttpRequestFn } from './http.js'
import type { RequestQueueOptions, RunPolicy } from './queue.js'
import type { ChannelQuality, SnapshotChannel } from './schemas.js'
import type { ConsoleTrustAnchor } from './trust.js'
import { Buffer } from 'node:buffer'
import { z } from 'zod'
import { API_BASE_PATH } from '../settings.js'
import {
  errorMessage,
  ProtectAuthError,
  ProtectConflictError,
  ProtectError,
  ProtectNotFoundError,
  ProtectRateLimitError,
  ProtectUnavailableError,
} from './errors.js'
import { httpsRequestFn } from './http.js'
import { RequestQueue } from './queue.js'
import {
  cameraSchema,
  chimeSchema,
  createdRtspsStreamsSchema,
  existingRtspsStreamsSchema,
  lightSchema,
  liveviewSchema,
  nvrSchema,
  sensorSchema,
  talkbackSessionSchema,
  viewerSchema,
} from './schemas.js'

/** Structurally compatible with Homebridge's `Logging`, without importing it. */
export interface ProtectLogger {
  debug: (message: string, ...params: unknown[]) => void
  info: (message: string, ...params: unknown[]) => void
  warn: (message: string, ...params: unknown[]) => void
  error: (message: string, ...params: unknown[]) => void
}

export interface ProtectClientOptions {
  host: string
  apiKey: string
  log?: ProtectLogger
  /** Injected in tests. Defaults to the node:https transport. */
  httpRequest?: HttpRequestFn
  queue?: RequestQueueOptions
  timeoutMs?: number
  /** Shared Console Trust anchor queried read-only on every request. */
  trust?: ConsoleTrustAnchor
  /** Static trusted PEM shorthand for direct unit tests that do not construct a `ConsoleTrust`. */
  consoleCert?: string
}

const noopLog: ProtectLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

/** `/v1/meta/info` is the one endpoint the spec declares inline, so it has no generated schema. */
const metaInfoSchema = z.looseObject({
  applicationVersion: z.string(),
})

export type { ChannelQuality, SnapshotChannel } from './schemas.js'

/** What one request may spend. Unset fields fall back to the client and queue defaults. */
interface RequestPolicy extends RunPolicy {
  /** Per-attempt transport timeout, capped by the client's own `timeoutMs`. */
  timeoutMs?: number
}

/**
 * HomeKit shows a tile's last image when a snapshot fails, but the request
 * itself is abandoned at ~25 s — and while it waits it holds a queue slot that a
 * write or another camera's tile needs. A slow snapshot is a stale snapshot:
 * fail fast, retry once, and let the delegate serve its cached JPEG.
 */
const SNAPSHOT_POLICY: RequestPolicy = { timeoutMs: 5_000, maxRetries: 1, deadlineMs: 10_000 }

/**
 * HAP abandons a set handler 9 s after it is called (`TIMEOUT_WARNING` +
 * `TIMEOUT_AFTER_WARNING`) and shows No Response. Bounding the whole write,
 * queue wait included, to 7 s makes it fail FIRST, so the handler's
 * HapStatusError is what HomeKit sees — and a write HomeKit has already given
 * up on is not left holding a slot.
 */
const WRITE_POLICY: RequestPolicy = { timeoutMs: 5_000, deadlineMs: 7_000 }

/**
 * Not idempotent: each POST opens a session or a stream on the console. After a
 * timeout, a dropped connection or a 5xx the console may well have acted on it,
 * so a retry would open a second one. Only a 429 — the console explicitly
 * refusing to act — is safe to send again.
 */
const CREATE_POLICY: RequestPolicy = {
  retryable: error => error instanceof ProtectRateLimitError,
}

export class ProtectClient {
  private readonly baseUrl: string
  private readonly apiKey: string
  private readonly log: ProtectLogger
  private readonly httpRequest: HttpRequestFn
  private readonly queue: RequestQueue
  private readonly timeoutMs: number
  /** Schema drift is permanent for a session; warning once per message keeps the log usable. */
  private readonly warned = new Set<string>()
  /**
   * Read-only Console Trust anchor queried on every request. Until it returns a
   * verified PEM, `httpsRequestFn` refuses to send.
   */
  private readonly trust: ConsoleTrustAnchor

  constructor(options: ProtectClientOptions) {
    this.baseUrl = `https://${options.host}${API_BASE_PATH}`
    this.apiKey = options.apiKey
    this.log = options.log ?? noopLog
    this.httpRequest = options.httpRequest ?? httpsRequestFn
    this.queue = new RequestQueue(options.queue)
    this.timeoutMs = options.timeoutMs ?? 15_000
    const staticCert = options.consoleCert
    this.trust = options.trust ?? {
      getCert: () => staticCert,
    }
  }

  getMetaInfo(): Promise<z.infer<typeof metaInfoSchema>> {
    return this.getValidated(metaInfoSchema, '/v1/meta/info')
  }

  getCameras(): Promise<z.infer<typeof cameraSchema>[]> {
    return this.getValidatedList(cameraSchema, '/v1/cameras')
  }

  getCamera(id: string): Promise<z.infer<typeof cameraSchema>> {
    return this.getValidated(cameraSchema, `/v1/cameras/${encodeURIComponent(id)}`)
  }

  getLights(): Promise<z.infer<typeof lightSchema>[]> {
    return this.getValidatedList(lightSchema, '/v1/lights')
  }

  getSensors(): Promise<z.infer<typeof sensorSchema>[]> {
    return this.getValidatedList(sensorSchema, '/v1/sensors')
  }

  getChimes(): Promise<z.infer<typeof chimeSchema>[]> {
    return this.getValidatedList(chimeSchema, '/v1/chimes')
  }

  getViewers(): Promise<z.infer<typeof viewerSchema>[]> {
    return this.getValidatedList(viewerSchema, '/v1/viewers')
  }

  getLiveviews(): Promise<z.infer<typeof liveviewSchema>[]> {
    return this.getValidatedList(liveviewSchema, '/v1/liveviews')
  }

  /** `GET /v1/nvrs` returns a single object, not an array. */
  getNvr(): Promise<z.infer<typeof nvrSchema>> {
    return this.getValidated(nvrSchema, '/v1/nvrs')
  }

  /** Existing streams — qualities are nullable until a stream has been created. */
  getRtspsStream(id: string): Promise<z.infer<typeof existingRtspsStreamsSchema>> {
    return this.getValidated(existingRtspsStreamsSchema, `/v1/cameras/${encodeURIComponent(id)}/rtsps-stream`)
  }

  /** Enables streams for the given qualities. Different response schema to the GET. */
  async createRtspsStream(id: string, qualities: ChannelQuality[]): Promise<z.infer<typeof createdRtspsStreamsSchema>> {
    const path = `/v1/cameras/${encodeURIComponent(id)}/rtsps-stream`
    return this.validate(createdRtspsStreamsSchema, await this.getJson(path, 'POST', { qualities }, CREATE_POLICY), path)
  }

  /** Rejects with ProtectConflictError (409) while another talkback session is in progress. */
  async createTalkbackSession(id: string): Promise<z.infer<typeof talkbackSessionSchema>> {
    const path = `/v1/cameras/${encodeURIComponent(id)}/talkback-session`
    return this.validate(talkbackSessionSchema, await this.getJson(path, 'POST', undefined, CREATE_POLICY), path)
  }

  async patchCamera(id: string, patch: Record<string, unknown>): Promise<z.infer<typeof cameraSchema>> {
    const path = `/v1/cameras/${encodeURIComponent(id)}`
    return this.validate(cameraSchema, await this.getJson(path, 'PATCH', patch, WRITE_POLICY), path)
  }

  async patchLight(id: string, patch: Record<string, unknown>): Promise<z.infer<typeof lightSchema>> {
    const path = `/v1/lights/${encodeURIComponent(id)}`
    return this.validate(lightSchema, await this.getJson(path, 'PATCH', patch, WRITE_POLICY), path)
  }

  async patchChime(id: string, patch: Record<string, unknown>): Promise<z.infer<typeof chimeSchema>> {
    const path = `/v1/chimes/${encodeURIComponent(id)}`
    return this.validate(chimeSchema, await this.getJson(path, 'PATCH', patch, WRITE_POLICY), path)
  }

  /** Raw `image/jpeg` bytes — never JSON-parsed. */
  async getSnapshot(id: string, options: { highQuality?: boolean, channel?: SnapshotChannel } = {}): Promise<Buffer> {
    const query = new URLSearchParams()
    if (options.highQuality !== undefined)
      query.set('highQuality', String(options.highQuality))
    if (options.channel !== undefined)
      query.set('channel', options.channel)
    const suffix = query.size > 0
      ? `?${query.toString()}`
      : ''
    const response = await this.send(`/v1/cameras/${encodeURIComponent(id)}/snapshot${suffix}`, 'GET', undefined, SNAPSHOT_POLICY)
    return response.body
  }

  private async getValidated<S extends z.ZodType>(schema: S, path: string): Promise<z.infer<S>> {
    return this.validate(schema, await this.getJson(path), path)
  }

  private async getValidatedList<S extends z.ZodType>(schema: S, path: string): Promise<z.infer<S>[]> {
    const payload = await this.getJson(path)
    // A non-array is a broken response, NEVER "no devices". Degrading to []
    // here would let a rebooting console's empty body or HTML error page look
    // like a successful discovery of zero devices, and callers that reconcile
    // against that would delete the user's accessories irreversibly.
    if (!Array.isArray(payload)) {
      throw new ProtectUnavailableError(
        `GET ${path} returned ${typeof payload}, not a list`,
        'The console is probably still starting up.',
      )
    }
    // Validated per item so one malformed device does not discard the rest.
    return payload.map(item => this.validate(schema, item, path))
  }

  /**
   * Validation degrades, never throws: a firmware update that reshapes a field
   * must not take the plugin down. The raw payload is returned instead, which
   * is load-bearing for the two `strictObject` RTSPS schemas — the only place
   * in the API where an unknown field fails validation.
   */
  private validate<S extends z.ZodType>(schema: S, payload: unknown, path: string): z.infer<S> {
    const result = schema.safeParse(payload)
    if (result.success)
      return result.data
    const detail = result.error.issues
      .map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ')
    this.warnOnce(`${path}: response did not match the expected schema (${detail}). Using the raw payload — update the plugin if something misbehaves.`)
    return payload as z.infer<S>
  }

  private warnOnce(message: string): void {
    if (this.warned.has(message))
      return
    this.warned.add(message)
    this.log.warn(this.redact(message))
  }

  private async getJson(path: string, method = 'GET', body?: unknown, policy: RequestPolicy = {}): Promise<unknown> {
    const response = await this.send(path, method, body, policy)
    if (response.body.length === 0)
      return undefined
    try {
      return JSON.parse(response.body.toString('utf8'))
    }
    catch (error) {
      throw new ProtectUnavailableError(
        `${method} ${path} returned a malformed JSON body`,
        this.redact(errorMessage(error)),
      )
    }
  }

  private send(path: string, method = 'GET', body?: unknown, policy: RequestPolicy = {}) {
    const payload = body === undefined
      ? undefined
      : JSON.stringify(body)
    return this.queue.run(async (remainingMs) => {
      // At least 1 ms: node treats a socket timeout of 0 as "no timeout at all".
      const timeoutMs = Math.max(1, Math.min(this.timeoutMs, policy.timeoutMs ?? Infinity, remainingMs ?? Infinity))
      let response
      try {
        response = await this.httpRequest(`${this.baseUrl}${path}`, {
          method,
          headers: {
            'X-API-KEY': this.apiKey,
            'Accept': 'application/json',
            ...(payload === undefined
              ? {}
              : {
                  'Content-Type': 'application/json',
                  'Content-Length': String(Buffer.byteLength(payload)),
                }),
          },
          body: payload,
          timeoutMs,
          consoleCert: this.trust.getCert(),
        })
      }
      catch (error) {
        // The cause is stored as a redacted string, never the raw error: `cause`
        // is an own enumerable property, so util.inspect (which is what
        // log.error(err) and node's unhandled-rejection printer use) renders it,
        // bypassing the message-level redaction entirely.
        throw new ProtectUnavailableError(
          this.redact(`${method} ${path} failed: ${errorMessage(error)}`),
          this.redact(errorMessage(error)),
        )
      }
      if (response.status >= 200 && response.status < 300)
        return response
      throw this.toError(response.status, response.headers, method, path)
    }, policy)
  }

  private toError(status: number, headers: NodeJS.Dict<string | string[]>, method: string, path: string): ProtectError {
    const where = this.redact(`${method} ${path}`)
    switch (status) {
      case 401:
      case 403:
        return new ProtectAuthError(`${where}: rejected (${status}). Check the API key in UniFi Site Manager → Integrations.`)
      case 404:
        return new ProtectNotFoundError(`${where}: not found (404)`)
      case 409:
        return new ProtectConflictError(`${where}: conflict (409) — already in progress`)
      case 429:
        return new ProtectRateLimitError(`${where}: rate limited (429)`, retryAfterMs(headers['retry-after']))
      default:
        if (status >= 500)
          return new ProtectUnavailableError(`${where}: console unavailable (${status})`)
        return new ProtectError(`${where}: request failed (${status})`)
    }
  }

  /** Belt and braces — nothing is expected to carry the key, but nothing may leak it either. */
  private redact(text: string): string {
    return this.apiKey.length > 0
      ? text.split(this.apiKey).join('***')
      : text
  }
}

/**
 * `Retry-After` is in seconds. A non-numeric value (an HTTP-date) is ignored, and
 * so is zero — the queue treats any non-nullish delay as authoritative, so a `0`
 * would turn the backoff off entirely and burn every retry instantly against a
 * console that just said it was rate-limiting.
 */
// ponytail: capped at 60s so a `Retry-After: 3600` cannot park a queue slot for
// an hour. Make the cap an option if a console ever legitimately asks for longer.
const MAX_RETRY_AFTER_MS = 60_000

function retryAfterMs(header: string | string[] | undefined): number | undefined {
  const raw = Array.isArray(header)
    ? header[0]
    : header
  if (raw === undefined)
    return undefined
  const seconds = Number(raw)
  if (!Number.isFinite(seconds) || seconds <= 0)
    return undefined
  return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS)
}
