import { randomBytes } from 'node:crypto'
import { closeSync, fchmodSync, fchownSync, fsyncSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import process from 'node:process'
import { z } from 'zod'
import { parseConsoleHost } from '../homebridge-ui/transport.js'
import { PLATFORM_NAME } from './settings.js'

/**
 * `auto` maps each modern HomeKit video Tier (`HIGH`, `MEDIUM`, `LOW`) to its
 * matching Protect Substream (`high`, `medium`, `low`), which is right for
 * almost everyone — the named values pin a Substream instead.
 */
export const qualitySchema = z.enum(['auto', 'high', 'medium', 'low'])

/**
 * How a modern iOS 27 camera participates in HomeKit Secure Video (HKSV3):
 * - `'on-demand'` (default): advertises recording services so WebRTC away-from-home
 *   views work with zero idle ffmpeg load, starting tier streams only on demand.
 * - `'prebuffer'`: enables the 5-second HKSV3 prebuffer (equivalent to legacy `hksv: true`).
 * - `'off'`: sets `recording: false`, removing recording services completely (note:
 *   Apple Home on iOS 27 refuses WebRTC away views when recording services are absent).
 */
export const recordingModeSchema = z.enum(['on-demand', 'prebuffer', 'off'])
export type RecordingMode = z.infer<typeof recordingModeSchema>
export type QualityPreference = z.infer<typeof qualitySchema>

const deviceSettingsSchema = z.object({
  expose: z.boolean().optional(),
  quality: qualitySchema.optional(),
  // Off unless asked for. Australian surveillance-devices law treats audio far
  // more strictly than video and varies by state; outdoor cameras capture people
  // who have not consented.
  audio: z.boolean().optional(),
  /** Legacy boolean kept for backward compatibility: `true` maps to `'prebuffer'`, `false` to `'on-demand'`. */
  hksv: z.boolean().optional(),
  recording: recordingModeSchema.optional(),
  smartDetect: z.array(z.string()).optional(),
  talkback: z.boolean().optional(),
  /**
   * The Doorbell's downward Package Lens, published natively as a secondary
   * view-only `PACKAGE` video sensor on the single Doorbell Bridged Accessory.
   * Off by default: the Console serves it at 2 fps and scaling it requires
   * video encoding when viewed, so it appears only when someone asks for it.
   */
  packageCamera: z.boolean().optional(),
})

const defaultsSchema = z.object({
  exposeNewDevices: z.boolean().default(true),
  quality: qualitySchema.default('auto'),
  // Legacy boolean default kept for backward compatibility. When `recording` is
  // omitted, `hksv: false` resolves to `'on-demand'` (zero idle load, WebRTC away
  // views working) and `hksv: true` resolves to `'prebuffer'`.
  hksv: z.boolean().default(false),
  recording: recordingModeSchema.optional(),
  /**
   * Apple caps HKSV by camera COUNT, not storage: 50GB=1, 200GB=5, 2TB+=unlimited,
   * and footage never counts against the quota. The plugin cannot see the
   * subscription, so this is the user telling us — used only to warn before they
   * enable prebuffered recording on more cameras than the tier allows.
   */
  icloudTier: z.enum(['50gb', '200gb', '2tb']).default('200gb'),
}).default({
  exposeNewDevices: true,
  quality: 'auto',
  hksv: false,
  icloudTier: '200gb',
}).transform(defaults => ({
  ...defaults,
  recording: defaults.recording ?? (defaults.hksv ? 'prebuffer' as const : 'on-demand' as const),
}))

export const configSchema = z.object({
  platform: z.string(),
  name: z.string().default('UniFi Protect'),
  host: z.string({ error: 'host is required — the IP or hostname of your UniFi console' })
    .trim()
    .min(1, 'host is required — the IP or hostname of your UniFi console')
    .refine(value => parseConsoleHost(value).ok, {
      error: 'host is not a valid Console address — enter only the IP address or hostname (for example 192.168.1.1 or unifi.local), optionally with a port, and no https://, path, or slashes. Put an IPv6 address in brackets, like [fd00::1].',
    }),
  apiKey: z.string({ error: 'apiKey is required — create one in UniFi Site Manager → Integrations' })
    .min(1, 'apiKey is required — create one in UniFi Site Manager → Integrations')
    // Sent as a header value. Anything outside printable ASCII fails there as a
    // misleading network error, so report it here as the config error it is.
    .regex(/^[\u0020-\u007E]+$/, 'apiKey contains invalid characters — paste it again from UniFi Site Manager → Integrations'),
  defaults: defaultsSchema,
  /**
   * PEM of the console certificate this install trusts, written on first
   * connection and pinned on every later one. NOT shipped with the plugin and
   * never committed: it is this user's own hardware identity, and UniFi
   * regenerates it — a bundled PEM would rot and lock everyone out.
   */
  consoleCert: z.string().optional(),
  /**
   * Maximum concurrent live-view sessions per camera (forwarded to both
   * `streaming.maxSessions` and `webrtc.maxSessions`). Left unset, HAP-NodeJS
   * uses its built-in per-camera session defaults.
   */
  maxStreams: z.number().int().min(1).max(16).optional(),
  /** Overrides the ffmpeg search when the usable binary is somewhere unusual. */
  ffmpegPath: z.string().optional(),
  /** Keyed by Protect device id, NEVER by name, so renames preserve settings. */
  devices: z.record(z.string(), deviceSettingsSchema).default({}),
  /**
   * Slim device metadata cached from the last successful `/discover` run.
   * Written by the UI after Test Connection succeeds so the settings page can
   * show the device list on every subsequent load without a network round-trip.
   * Never read by the plugin itself — discovery is always fully dynamic.
   *
   * Uses `.catch` at every level so that a single malformed/hand-edited entry
   * (or an entirely wrong field type from an older config version) is silently
   * dropped rather than aborting platform startup.
   */
  discoveredDevices: z.array(z.object({
    id: z.string(),
    name: z.string(),
    type: z.string(),
    hasSpeaker: z.boolean(),
    hasMic: z.boolean(),
    hasLedStatus: z.boolean(),
    hasPackageCamera: z.boolean(),
    smartDetectTypes: z.array(z.string()).catch([]),
  }).catch({
    id: '',
    name: '',
    type: '',
    hasSpeaker: false,
    hasMic: false,
    hasLedStatus: false,
    hasPackageCamera: false,
    smartDetectTypes: [],
  }))
    .transform(arr => arr.filter(d => d.id !== ''))
    .catch([])
    .optional(),
})

export type ProtectPluginConfig = z.infer<typeof configSchema>
export type DeviceSettings = z.infer<typeof deviceSettingsSchema>

export interface ResolvedDeviceSettings {
  expose: boolean
  quality: QualityPreference
  audio: boolean
  hksv: boolean
  recording: RecordingMode
  smartDetect: string[]
  talkback: boolean
  packageCamera: boolean
}

export function parseConfig(raw: unknown) {
  return configSchema.safeParse(raw)
}

/**
 * Persists the trusted certificate into config.json.
 *
 * Homebridge gives plugins no API for writing their own config, so the file is
 * edited in place — the same thing every plugin that has to remember something
 * does. Only the one key is touched; the rest of the block (including the
 * child bridge's `_bridge` credentials) is left exactly as found.
 */
export function storeConsoleCert(configPath: string, host: string, pem: string): void {
  const raw = JSON.parse(readFileSync(configPath, 'utf8')) as { platforms?: Record<string, unknown>[] }
  const blocks = Array.isArray(raw.platforms)
    ? raw.platforms
    : []
  const ours = blocks.filter(block => block?.platform === PLATFORM_NAME)
  // Host-matched first: `singular: true` makes more than one block unusual, but
  // writing the certificate into the wrong console's block would be worse than
  // not writing it at all.
  const block = ours.find(candidate => candidate.host === host) ?? (ours.length === 1
    ? ours[0]
    : undefined)
  if (!block)
    throw new Error(`no ${PLATFORM_NAME} platform block for ${host} in ${configPath}`)
  block.consoleCert = pem
  // 4 spaces — what Homebridge itself writes, so this does not reformat the file.
  writeFileAtomic(configPath, `${JSON.stringify(raw, null, 4)}\n`)
}

/**
 * Replaces a file without ever leaving it half-written: a crash or power loss
 * mid-write would otherwise truncate config.json and Homebridge could not start.
 * The temp file sits in the same directory so the rename stays on one
 * filesystem (and so is atomic), and takes the original's mode so a
 * deliberately private config.json stays private.
 */
function writeFileAtomic(path: string, data: string): void {
  // Through any symlink: Docker and NAS setups often link config.json to a
  // mounted volume, and renaming over the link would replace it with a file.
  const target = realpathSync(path)
  // Permission bits only. Copying setuid/setgid/sticky can make fchmod fail
  // with EPERM for a non-root Homebridge user.
  const original = statSync(target)
  const mode = original.mode & 0o777
  const temp = join(dirname(target), `.${basename(target)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  try {
    // `wx`: never follow or reuse something already at the temp name. Owner
    // only until it carries the original's owner and group: a new file takes
    // the process's group, and applying a 0640 mode to that group could expose
    // the API key to it.
    const fd = openSync(temp, 'wx', 0o600)
    try {
      // Throws EPERM when the owner or group cannot be kept. The original is
      // then left exactly as it was. (libuv makes this a no-op on Windows.)
      fchownSync(fd, original.uid, original.gid)
      // openSync's mode is filtered through the umask; set it exactly.
      fchmodSync(fd, mode)
      // writeFileSync loops until every byte is written; a single writeSync
      // may write only part of the data on some filesystems.
      writeFileSync(fd, data)
      fsyncSync(fd)
    }
    finally {
      closeSync(fd)
    }
    renameSync(temp, target)
  }
  catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
}

/** Device overrides layered over the global defaults. */
export function settingsFor(config: ProtectPluginConfig, deviceId: string): ResolvedDeviceSettings {
  const override = config.devices[deviceId]
  const recording: RecordingMode = override?.recording
    ?? (override?.hksv !== undefined
      ? (override.hksv ? 'prebuffer' : 'on-demand')
      : config.defaults.recording)
  return {
    expose: override?.expose ?? config.defaults.exposeNewDevices,
    quality: override?.quality ?? config.defaults.quality,
    // No global default: audio is opt-in per camera, deliberately. See the
    // schema comment — one console-wide switch is exactly the wrong shape for a
    // setting whose legality depends on where the individual camera points.
    audio: override?.audio ?? false,
    hksv: recording === 'prebuffer',
    recording,
    smartDetect: override?.smartDetect ?? [],
    talkback: override?.talkback ?? false,
    // No global default, same reasoning as audio: opt-in per doorbell, since
    // the Console serves the Package Lens at 2 fps and viewing it transcodes.
    packageCamera: override?.packageCamera ?? false,
  }
}
