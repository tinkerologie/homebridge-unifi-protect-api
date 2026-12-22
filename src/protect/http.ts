import type { Buffer } from 'node:buffer'
import { pinnedHttpsRequest } from '../../homebridge-ui/transport.js'

export interface HttpResponse {
  status: number
  headers: NodeJS.Dict<string | string[]>
  body: Buffer
}

export interface HttpOptions {
  method?: string
  headers?: Record<string, string>
  body?: string
  timeoutMs?: number
  /**
   * PEM of the console's certificate, used as the only trust anchor for this
   * request. Optional in the type because `HttpOptions` also describes plain
   * method/header calls, but the transport REFUSES to send anything without it.
   */
  consoleCert?: string
}

/** Injected in tests. The client depends on this type, never on node:https directly. */
export type HttpRequestFn = (url: string, options?: HttpOptions) => Promise<HttpResponse>

/**
 * Non-2xx responses resolve rather than reject — mapping status codes to typed
 * errors is the client's job, so this stays a dumb pipe.
 *
 * Delegates to the shared plain-ESM transport under `homebridge-ui/transport.js`
 * (ADR-0002) so the plugin and the settings UI server share one fail-closed,
 * pinned-TLS, absolute-deadline implementation.
 */
export const httpsRequestFn: HttpRequestFn = pinnedHttpsRequest
