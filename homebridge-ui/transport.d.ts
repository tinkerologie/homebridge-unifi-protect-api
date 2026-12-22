import type { Buffer } from 'node:buffer'
import type { IncomingHttpHeaders } from 'node:http'
import type { PeerCertificate } from 'node:tls'

export type ConsoleHostResult
  = | { ok: true, host: string }
    | { ok: false, reason: 'missing' | 'invalid' }

export interface ConsoleCert {
  /** PEM text, exactly as it is stored in config.json. */
  pem: string
  /** SHA-256 of the DER bytes, colon-separated — the form UniFi's own UI shows. */
  fingerprint: string
}

export interface PinnedTlsOptions {
  rejectUnauthorized: true
  ca: [string]
  checkServerIdentity: (host: string, cert: PeerCertificate) => Error | undefined
}

export interface PinnedHttpOptions {
  method?: string
  headers?: Record<string, string>
  body?: string
  timeoutMs?: number
  consoleCert?: string
}

export interface PinnedHttpResponse {
  status: number
  headers: IncomingHttpHeaders
  body: Buffer
}

export function parseConsoleHost(raw: unknown): ConsoleHostResult
export function fingerprintOf(pem: string): string
export function pinnedTlsOptions(pem: string): PinnedTlsOptions
export function fetchConsoleCert(
  host: string,
  timeoutMs?: number,
  connectFn?: typeof import('node:tls').connect,
): Promise<ConsoleCert>
export function pinnedHttpsRequest(url: string, options?: PinnedHttpOptions): Promise<PinnedHttpResponse>
