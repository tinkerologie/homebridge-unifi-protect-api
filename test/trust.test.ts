import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fingerprintOf } from '../src/protect/cert.js'
import { ConsoleTrust } from '../src/protect/trust.js'
import { makeSelfSigned } from './support/tls.js'

const CERT_A = makeSelfSigned('console-a').cert
const CERT_B = makeSelfSigned('console-b').cert
const FP_A = fingerprintOf(CERT_A)
const FP_B = fingerprintOf(CERT_B)

function makeLog() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }
}

describe('consoleTrust', () => {
  let dir: string
  let configPath: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'protect-trust-test-'))
    configPath = join(dir, 'config.json')
    writeFileSync(configPath, JSON.stringify({
      bridge: { name: 'Homebridge' },
      platforms: [
        {
          platform: 'UniFiProtect',
          name: 'UniFi Protect',
          host: '10.0.0.1',
          apiKey: 'secret-key',
        },
      ],
    }, null, 4))
  })

  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('starts untrusted until ensureTrusted verifies the Console certificate', () => {
    const trust = new ConsoleTrust({
      host: '10.0.0.1',
      storedCert: CERT_A,
      log: makeLog(),
      readCert: vi.fn(async () => ({ pem: CERT_A, fingerprint: FP_A })),
    })

    expect(trust.getCert()).toBeUndefined()
  })

  it('trusts on first use, exposes the PEM via getCert, logs the fingerprint, and persists atomically to config.json', async () => {
    const log = makeLog()
    const readCert = vi.fn(async () => ({ pem: CERT_A, fingerprint: FP_A }))
    const trust = new ConsoleTrust({
      host: '10.0.0.1',
      log,
      getConfigPath: () => configPath,
      readCert,
    })

    await expect(trust.ensureTrusted()).resolves.toBe('trusted')
    expect(trust.getCert()).toBe(CERT_A)
    expect(JSON.stringify(log.info.mock.calls)).toContain(FP_A)

    const saved = JSON.parse(readFileSync(configPath, 'utf8'))
    expect(saved.platforms[0].consoleCert).toBe(CERT_A)
    expect(saved.bridge).toEqual({ name: 'Homebridge' })

    // Subsequent calls return immediately without opening another TLS handshake.
    await expect(trust.ensureTrusted()).resolves.toBe('trusted')
    expect(readCert).toHaveBeenCalledTimes(1)
  })

  it('pins silently on a later run when the presented certificate matches storedCert', async () => {
    const log = makeLog()
    const readCert = vi.fn(async () => ({ pem: CERT_A, fingerprint: FP_A }))
    const trust = new ConsoleTrust({
      host: '10.0.0.1',
      storedCert: CERT_A,
      log,
      getConfigPath: () => configPath,
      readCert,
    })

    await expect(trust.ensureTrusted()).resolves.toBe('trusted')
    expect(trust.getCert()).toBe(CERT_A)
    expect(JSON.stringify(log.info.mock.calls)).not.toContain('Trusting')
    expect(JSON.parse(readFileSync(configPath, 'utf8')).platforms[0].consoleCert).toBeUndefined()
  })

  it('fails closed and latches when the presented certificate does not match storedCert', async () => {
    const log = makeLog()
    const readCert = vi.fn(async () => ({ pem: CERT_B, fingerprint: FP_B }))
    const trust = new ConsoleTrust({
      host: '10.0.0.1',
      storedCert: CERT_A,
      log,
      getConfigPath: () => configPath,
      readCert,
    })

    await expect(trust.ensureTrusted()).resolves.toBe('mismatch')
    expect(trust.getCert()).toBeUndefined()

    const errors = JSON.stringify(log.error.mock.calls)
    expect(errors).toContain(FP_A)
    expect(errors).toContain(FP_B)
    expect(errors).toContain('Trust this certificate')
    expect(JSON.parse(readFileSync(configPath, 'utf8')).platforms[0].consoleCert).toBeUndefined()

    // Latched: never retries or silently re-trusts on later calls.
    await expect(trust.ensureTrusted()).resolves.toBe('mismatch')
    expect(readCert).toHaveBeenCalledTimes(1)
    expect(trust.getCert()).toBeUndefined()
  })

  it('returns unavailable when the Console certificate cannot be read and allows a later retry', async () => {
    const log = makeLog()
    const readCert = vi.fn()
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockResolvedValueOnce({ pem: CERT_A, fingerprint: FP_A })
    const trust = new ConsoleTrust({
      host: '10.0.0.1',
      log,
      getConfigPath: () => configPath,
      readCert,
    })

    await expect(trust.ensureTrusted()).resolves.toBe('unavailable')
    expect(trust.getCert()).toBeUndefined()
    expect(JSON.stringify(log.warn.mock.calls)).toContain('ECONNREFUSED')

    await expect(trust.ensureTrusted()).resolves.toBe('trusted')
    expect(trust.getCert()).toBe(CERT_A)
    expect(readCert).toHaveBeenCalledTimes(2)
  })

  it('still trusts for the session when config.json cannot be persisted', async () => {
    const log = makeLog()
    const trust = new ConsoleTrust({
      host: '10.0.0.1',
      log,
      readCert: vi.fn(async () => ({ pem: CERT_A, fingerprint: FP_A })),
    })

    await expect(trust.ensureTrusted()).resolves.toBe('trusted')
    expect(trust.getCert()).toBe(CERT_A)
    expect(JSON.stringify(log.warn.mock.calls)).toContain('could not save it to config.json')
  })

  it('aborts cleanly without persisting when cancelled before or during certificate fetch', async () => {
    const log = makeLog()
    let stopped = false
    let resolveCert!: (value: { pem: string, fingerprint: string }) => void
    const readCert = vi.fn(() => new Promise<{ pem: string, fingerprint: string }>((resolve) => {
      resolveCert = resolve
    }))
    const trust = new ConsoleTrust({
      host: '10.0.0.1',
      log,
      getConfigPath: () => configPath,
      readCert,
    })

    const pending = trust.ensureTrusted(() => !stopped)
    stopped = true
    resolveCert({ pem: CERT_A, fingerprint: FP_A })

    await expect(pending).resolves.toBe('cancelled')
    expect(trust.getCert()).toBeUndefined()
    expect(JSON.parse(readFileSync(configPath, 'utf8')).platforms[0].consoleCert).toBeUndefined()

    // Already stopped before calling ensureTrusted -> does not even invoke readCert.
    await expect(trust.ensureTrusted(() => false)).resolves.toBe('cancelled')
    expect(readCert).toHaveBeenCalledTimes(1)

    // Stopped while readCert rejects -> returns cancelled without logging a warning.
    let rejectCert!: (err: Error) => void
    const failingRead = vi.fn(() => new Promise<{ pem: string, fingerprint: string }>((_, reject) => {
      rejectCert = reject
    }))
    let active = true
    const trust2 = new ConsoleTrust({
      host: '10.0.0.1',
      log,
      readCert: failingRead,
    })
    const pendingFail = trust2.ensureTrusted(() => active)
    active = false
    rejectCert(new Error('ECONNRESET'))
    await expect(pendingFail).resolves.toBe('cancelled')
    expect(log.warn).not.toHaveBeenCalled()
  })

  it('uses the default certificate reader when readCert is not overridden', () => {
    const trust = new ConsoleTrust({
      host: '10.0.0.1',
      log: makeLog(),
    })
    expect(trust.getCert()).toBeUndefined()
  })
})
