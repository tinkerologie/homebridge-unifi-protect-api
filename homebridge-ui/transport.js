// Shared plain-ESM Console host validation, certificate pinning, and
// absolute-deadline HTTPS transport (ADR-0002). Imported directly by both
// `homebridge-ui/server.js` and `src/` with zero build-order coupling.

import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { request as httpsRequest } from 'node:https'
import { isIPv4, isIPv6 } from 'node:net'
import { connect } from 'node:tls'

const HOSTNAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i
const BRACKETED = /^\[([0-9a-f:.]+)\](?::(\d{1,5}))?$/i
const PLAIN = /^([^:[\]]+)(?::(\d{1,5}))?$/

/**
 * Validates and normalizes a Console address: a hostname, an IPv4 address, or
 * a bracketed IPv6 address, with an optional port. Rejects anything that could
 * inject a path, query, fragment, credentials, or whitespace into a URL that
 * carries the API key (`1.2.3.4/x#` drops the API path entirely).
 */
export function parseConsoleHost(raw) {
  const trimmed = typeof raw === 'string'
    ? raw.trim()
    : ''
  if (!trimmed)
    return { ok: false, reason: 'missing' }

  const bracketed = BRACKETED.exec(trimmed)
  const plain = bracketed
    ? null
    : PLAIN.exec(trimmed)
  const name = bracketed?.[1] ?? plain?.[1]
  const port = bracketed?.[2] ?? plain?.[2]
  if (name === undefined)
    return { ok: false, reason: 'invalid' }

  const validName = bracketed
    ? isIPv6(name)
    // An all-numeric name is only ever meant as an IPv4 address - do not let
    // `999.1.1.1` through as a "hostname".
    : /^[\d.]+$/.test(name)
      ? isIPv4(name)
      : HOSTNAME.test(name)
  if (!validName || (port !== undefined && !(Number(port) >= 1 && Number(port) <= 65_535)))
    return { ok: false, reason: 'invalid' }

  return { ok: true, host: trimmed }
}

function derOf(pem) {
  return Buffer.from(pem.replace(/-----[^-]*-----/g, '').replace(/\s+/g, ''), 'base64')
}

function toPem(der) {
  const body = der.toString('base64').replace(/.{1,64}/g, '$&\n')
  return `-----BEGIN CERTIFICATE-----\n${body}-----END CERTIFICATE-----\n`
}

/** SHA-256 of the DER bytes, uppercase colon-separated - the form UniFi shows. */
export function fingerprintOf(pem) {
  return createHash('sha256').update(derOf(pem)).digest('hex').toUpperCase().replace(/..(?!$)/g, '$&:')
}

/**
 * TLS options that pin a connection to one specific certificate.
 *
 * `checkServerIdentity` replaces ONLY the hostname check (the Console's
 * certificate is issued for the appliance hostname while connections use its
 * IP) and is NOT a no-op: it compares the presented leaf certificate against
 * the trusted certificate byte for byte during the handshake, before a single
 * byte of the request (including `X-API-KEY`) is written to the socket.
 */
export function pinnedTlsOptions(pem) {
  const trusted = derOf(pem)
  return {
    rejectUnauthorized: true,
    ca: [pem],
    checkServerIdentity: (_host, cert) =>
      cert.raw.equals(trusted)
        ? undefined
        : Object.assign(new Error('The UniFi console presented a certificate that does not match the pinned one.'), { code: 'ERR_TLS_CERT_PIN_MISMATCH' }),
  }
}

/**
 * Reads the certificate the Console presents, without trusting it and without
 * sending any data (no headers, no API key). Drops the socket immediately once
 * the peer certificate is in hand.
 */
export function fetchConsoleCert(host, timeoutMs = 10_000, connectFn = connect) {
  const url = new URL(`https://${host}`)
  return new Promise((resolve, reject) => {
    let settled = false
    let deadline
    let socket
    const settle = (err, value) => {
      if (settled)
        return
      settled = true
      clearTimeout(deadline)
      socket?.destroy()
      if (err)
        reject(err)
      else
        resolve(value)
    }
    socket = connectFn({
      // WHATWG keeps IPv6 brackets in `hostname`; the resolver needs them gone.
      host: url.hostname.replace(/^\[(.*)\]$/, '$1'),
      port: Number(url.port || 443),
      rejectUnauthorized: false,
    }, () => {
      const raw = socket.getPeerCertificate().raw
      if (!raw?.length) {
        settle(new Error(`${host} completed a TLS handshake but presented no certificate`))
        return
      }
      const pem = toPem(raw)
      settle(undefined, {
        pem,
        fingerprint: fingerprintOf(pem),
      })
    })
    deadline = setTimeout(() => socket.destroy(new Error(`Timed out reading the certificate of ${host}`)), timeoutMs)
    socket.on('close', () => settle(new Error(`${host} closed the connection before completing the TLS handshake`)))
    socket.on('error', err => settle(err))
  })
}

/**
 * Pinned HTTPS request with fail-closed Console Trust and an absolute request
 * deadline. Non-2xx responses resolve rather than reject.
 *
 * `fetch` is deliberately not used: it cannot be given a custom trust anchor in
 * Node without an undici dispatcher and silently ignores an `agent` option.
 */
export function pinnedHttpsRequest(url, options = {}) {
  return new Promise((resolve, reject) => {
    // Fail closed. Without a pinned certificate this request could only be sent
    // by disabling verification, and the headers carry the API key - so it is
    // not sent at all.
    if (!options.consoleCert) {
      reject(new Error('Refusing to send a request before the console\'s certificate has been trusted.'))
      return
    }
    const req = httpsRequest(
      url,
      {
        method: options.method ?? 'GET',
        headers: options.headers,
        // Pinned to the Console's own certificate - scoped to this request,
        // never process-wide NODE_TLS_REJECT_UNAUTHORIZED.
        ...pinnedTlsOptions(options.consoleCert),
      },
      (res) => {
        const chunks = []
        res.on('data', chunk => chunks.push(chunk))
        res.on('end', () => resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        }))
        res.on('error', reject)
      },
    )
    // Absolute deadline from now. `req.setTimeout` is an idle timer that every
    // trickled chunk resets, so a slow Console could outlive the budget.
    const deadline = setTimeout(() => req.destroy(new Error('Request timed out')), options.timeoutMs ?? 15_000)
    req.on('close', () => clearTimeout(deadline))
    req.on('error', reject)
    if (options.body)
      req.write(options.body)
    req.end()
  })
}
