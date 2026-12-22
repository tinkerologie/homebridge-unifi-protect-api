import type { ConsoleCert } from './cert.js'
import type { ProtectLogger } from './client.js'
import { storeConsoleCert } from '../config.js'
import { certMismatchMessage, fetchConsoleCert, fingerprintOf } from './cert.js'
import { errorMessage } from './errors.js'

/** Read-only Console Trust contract consumed by Protect transports (`ProtectClient`, `ProtectEvents`). */
export interface ConsoleTrustAnchor {
  getCert: () => string | undefined
}

export type TrustVerificationResult = 'trusted' | 'mismatch' | 'unavailable' | 'cancelled'

export interface ConsoleTrustOptions {
  host: string
  /** Stored PEM from `config.json`, if the Console was trusted on an earlier run. */
  storedCert?: string
  log: ProtectLogger
  /** Returns the Homebridge `config.json` path for atomic TOFU persistence. */
  getConfigPath?: () => string | undefined
  /** Injectable TLS certificate reader for tests. Defaults to `fetchConsoleCert`. */
  readCert?: (host: string) => Promise<ConsoleCert>
  /** Injectable atomic config persistence for tests. Defaults to `storeConsoleCert`. */
  storeCert?: (configPath: string, host: string, pem: string) => void
}

/**
 * Shared Console Trust adapter (trust-on-first-use, pinned afterwards).
 *
 * Owns reading the Console's TLS certificate without sending any credentials,
 * comparing its SHA-256 fingerprint against any stored pin, persisting newly
 * trusted certificates atomically to `config.json`, and exposing the verified
 * PEM read-only to both `ProtectClient` and `ProtectEvents` via `getCert()`.
 */
export class ConsoleTrust implements ConsoleTrustAnchor {
  private readonly host: string
  private readonly log: ProtectLogger
  private readonly getConfigPath?: () => string | undefined
  private readonly readCert: (host: string) => Promise<ConsoleCert>
  private readonly storeCert: (configPath: string, host: string, pem: string) => void
  private storedCert?: string
  private activeCert?: string
  /**
   * Latched on a certificate mismatch. A retry cannot fix it — only the user
   * deciding to re-trust can, and that means a restart.
   */
  private certMismatch = false

  constructor(options: ConsoleTrustOptions) {
    this.host = options.host
    this.storedCert = options.storedCert
    this.log = options.log
    this.getConfigPath = options.getConfigPath
    this.readCert = options.readCert ?? fetchConsoleCert
    this.storeCert = options.storeCert ?? storeConsoleCert
  }

  /**
   * Returns the verified Console certificate PEM, or `undefined` until
   * `ensureTrusted()` succeeds. Transports fail closed whenever this returns
   * `undefined`, so the API key is never sent before Console Trust is verified.
   */
  getCert(): string | undefined {
    return this.activeCert
  }

  /**
   * Verifies the Console's certificate against any stored pin, or learns and
   * persists it on first use. Returns `'trusted'` once pinned for this session,
   * `'mismatch'` (latched fail-closed) when the certificate changed,
   * `'unavailable'` when the handshake failed, or `'cancelled'` if
   * `shouldContinue` returned `false`.
   */
  async ensureTrusted(shouldContinue: () => boolean = () => true): Promise<TrustVerificationResult> {
    if (this.activeCert !== undefined)
      return 'trusted'
    if (this.certMismatch)
      return 'mismatch'
    if (!shouldContinue())
      return 'cancelled'

    let presented: ConsoleCert
    try {
      presented = await this.readCert(this.host)
    }
    catch (error) {
      if (!shouldContinue())
        return 'cancelled'
      this.log.warn(`Could not read the certificate of the console at ${this.host}. ${errorMessage(error)}`)
      return 'unavailable'
    }

    if (!shouldContinue())
      return 'cancelled'

    if (this.storedCert) {
      const trustedFingerprint = fingerprintOf(this.storedCert)
      if (trustedFingerprint !== presented.fingerprint) {
        // Fail closed. Silently re-trusting here would undo the entire point.
        this.certMismatch = true
        this.log.error(certMismatchMessage(this.host, trustedFingerprint, presented.fingerprint))
        return 'mismatch'
      }
      this.activeCert = this.storedCert
      return 'trusted'
    }

    this.storedCert = presented.pem
    this.activeCert = presented.pem
    this.log.info(`Trusting the certificate of the UniFi console at ${this.host} — SHA-256 ${presented.fingerprint}. Compare it with the fingerprint your console shows if you want to be certain; every later connection is pinned to it.`)
    this.persist(presented.pem)
    return 'trusted'
  }

  private persist(pem: string): void {
    try {
      const configPath = this.getConfigPath?.()
      if (!configPath)
        throw new Error('Homebridge did not report a config path')
      this.storeCert(configPath, this.host, pem)
    }
    catch (error) {
      // Not fatal: the certificate is trusted for this session either way, it
      // just gets re-learned (and re-logged) after a restart.
      this.log.warn(`Trusted the console certificate for this session but could not save it to config.json (${errorMessage(error)}). It will be trusted again on the next restart.`)
    }
  }
}
