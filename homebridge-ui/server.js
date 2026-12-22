import process from 'node:process'
import { HomebridgePluginUiServer, RequestError } from '@homebridge/plugin-ui-utils'
import { fetchConsoleCert, fingerprintOf, parseConsoleHost, pinnedHttpsRequest } from './transport.js'

const fail = message => new RequestError(message, {})

/**
 * Validates and normalizes the Console address using the shared ADR-0002
 * helper, translating failures into user-facing `RequestError` messages.
 */
function consoleHost(host) {
  const parsed = parseConsoleHost(host)
  if (parsed.ok)
    return parsed.host
  if (parsed.reason === 'missing')
    throw fail('Enter the IP address or hostname of your UniFi console.')
  throw fail('That is not a valid console address. Enter only the IP address or hostname of your UniFi console (for example 192.168.1.1 or unifi.local), optionally with a port, and no https://, path or slashes. Put an IPv6 address in brackets, like [fd00::1].')
}

function baseUrl(host) {
  return `https://${consoleHost(host)}/proxy/protect/integration/v1`
}

/**
 * Fetch-shaped adapter over the shared pinned-TLS, absolute-deadline HTTPS
 * transport (`./transport.js`, ADR-0002).
 */
async function httpsFetch(url, { headers, consoleCert, timeoutMs } = {}) {
  const res = await pinnedHttpsRequest(url, { headers, consoleCert, timeoutMs })
  return {
    status: res.status,
    ok: res.status >= 200 && res.status < 300,
    json: async () => JSON.parse(res.body.toString('utf8') || 'null'),
  }
}

async function get(path, payload, deps) {
  const { apiKey, consoleCert } = payload
  // Resolved before the network attempt, so a missing or malformed host fails
  // without ever touching fetchImpl. Every message below interpolates this
  // validated value, never the raw input.
  const host = consoleHost(payload.host)
  const url = `${baseUrl(host)}${path}`
  const fetchImpl = deps?.fetchImpl ?? httpsFetch
  // Fail closed: the request below carries the API key, so it is not made at
  // all until the browser has trusted a certificate for this console.
  if (typeof consoleCert !== 'string' || !consoleCert)
    throw fail('The console\'s certificate has not been trusted yet. Press Test Connection to check it first.')
  // Checked here rather than left to node's header validation, whose error
  // would surface as "could not reach". The key itself is never echoed.
  if (typeof apiKey !== 'string' || !apiKey)
    throw fail('Enter the API key from UniFi Site Manager → Integrations.')
  // Printable ASCII only. Control characters could inject a header, and
  // anything past Latin-1 (a zero-width space or a dash pasted from a notes
  // app) makes node throw ERR_INVALID_CHAR, reported as "could not reach".
  if (/[^\u0020-\u007E]/.test(apiKey))
    throw fail('That API key contains invalid characters. Paste it again from UniFi Site Manager → Integrations.')

  let response
  try {
    // Never log apiKey - it is sent only as the X-API-KEY header value.
    const init = {
      headers: { 'X-API-KEY': apiKey },
      consoleCert,
    }
    if (deps?.timeoutMs !== undefined)
      init.timeoutMs = deps.timeoutMs
    response = await fetchImpl(url, init)
  }
  catch (error) {
    // A certificate error here means the pin rejected the peer during the
    // handshake - the key was never written to the socket. Say so, rather than
    // blaming the network.
    if (typeof error?.code === 'string' && error.code.includes('CERT'))
      throw fail(`${host} presented a certificate this plugin does not trust, so the API key was not sent. Check the fingerprint below.`)
    throw fail(`Could not reach ${host}. Check the address, and that the console is on and reachable from Homebridge.`)
  }

  if (response.status === 401 || response.status === 403)
    throw fail('That API key was rejected. Create one in UniFi Site Manager → Integrations, and make sure it has Protect access.')
  if (response.status === 404)
    throw fail(`${host} responded, but the Protect Integration API is not there. Check that UniFi Protect is installed and up to date.`)
  if (!response.ok)
    throw fail(`The console returned ${response.status}. Try again shortly.`)
  try {
    return await response.json()
  }
  catch {
    throw unexpected(path)
  }
}

/** For a console that answered with something other than what the API documents - often one mid-reboot. */
function unexpected(path) {
  return fail(`The console sent an unexpected response for ${path}. It may still be starting up - try again shortly.`)
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function getRecord(path, payload, deps) {
  const body = await get(path, payload, deps)
  if (!isRecord(body))
    throw unexpected(path)
  return body
}

async function getList(path, payload, deps) {
  const body = await get(path, payload, deps)
  if (!Array.isArray(body))
    throw unexpected(path)
  return body.filter(isRecord)
}

/**
 * Reports what certificate the console is presenting and whether it matches the
 * one already trusted. The browser calls this BEFORE anything that carries the
 * API key, so a mismatch is caught with the credential still unsent.
 */
export async function consoleCertRequest(payload = {}, deps) {
  const { consoleCert } = payload
  const host = consoleHost(payload.host)
  const read = deps?.readCert ?? (target => fetchConsoleCert(target, deps?.timeoutMs ?? 15_000))

  let presented
  try {
    presented = await read(host)
  }
  catch (error) {
    throw fail(`Could not read the certificate of ${host} (${error?.message ?? error}). Check the address, and that the console is on and reachable from Homebridge.`)
  }

  const trustedFingerprint = typeof consoleCert === 'string' && consoleCert
    ? fingerprintOf(consoleCert)
    : null
  return {
    pem: presented.pem,
    fingerprint: presented.fingerprint,
    trustedFingerprint,
    // `null` where nothing is trusted yet - the UI treats that as first use,
    // which is a different thing from a mismatch.
    matches: trustedFingerprint === null
      ? null
      : trustedFingerprint === presented.fingerprint,
  }
}

export async function testConnectionRequest(payload = {}, deps) {
  const info = await getRecord('/meta/info', payload, deps)
  const nvr = await get('/nvrs', payload, deps)
  return {
    version: typeof info.applicationVersion === 'string'
      ? info.applicationVersion
      : 'unknown',
    consoleName: isRecord(nvr) && typeof nvr.name === 'string'
      ? nvr.name
      : 'UniFi Protect',
  }
}

export async function discoverRequest(payload = {}, deps) {
  const [cameras, lights, sensors, chimes] = await Promise.all([
    getList('/cameras', payload, deps),
    getList('/lights', payload, deps),
    getList('/sensors', payload, deps),
    getList('/chimes', payload, deps),
  ])

  const slim = (device, type) => ({
    id: device.id,
    name: device.name,
    type,
    hasSpeaker: device.featureFlags?.hasSpeaker ?? false,
    // Capability-driven UI: the audio toggle is only offered for a camera that
    // actually has a microphone.
    hasMic: device.featureFlags?.hasMic ?? false,
    hasLedStatus: device.featureFlags?.hasLedStatus ?? false,
    hasPackageCamera: device.hasPackageCamera ?? false,
    smartDetectTypes: device.featureFlags?.smartDetectTypes ?? [],
  })

  return {
    devices: [
      ...cameras.map(d => slim(d, 'camera')),
      ...lights.map(d => slim(d, 'light')),
      ...sensors.map(d => slim(d, 'sensor')),
      ...chimes.map(d => slim(d, 'chime')),
    ],
  }
}

class UiServer extends HomebridgePluginUiServer {
  constructor() {
    super()
    this.onRequest('/console-cert', payload => consoleCertRequest(payload))
    this.onRequest('/test-connection', payload => testConnectionRequest(payload))
    this.onRequest('/discover', payload => discoverRequest(payload))
    this.ready()
  }
}

// Only start a server when spawned by Homebridge (a child process talking
// over IPC), never on a plain module import - that's how the test suite
// loads these handlers directly.
if (process.send && process.env.NODE_ENV !== 'test')
  void new UiServer()
