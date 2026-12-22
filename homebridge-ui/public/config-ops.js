// Pure configuration transforms. No DOM, no network - unit tested directly.

// Must track `defaultsSchema` in src/config.ts: `ensureConfig` writes these into
// config.json on every UI save, so a stale value here silently overrides the
// plugin's own default for every user who touches the settings page.
export const DEFAULTS = {
  exposeNewDevices: true,
  quality: 'auto',
  hksv: false,
  recording: 'on-demand',
  icloudTier: '200gb',
}

/**
 * Valid HKSV3 recording modes, `[value, label]`. Every value MUST match
 * `recordingModeSchema` in src/config.ts.
 */
export const RECORDING_OPTIONS = [
  ['on-demand', 'On-demand (recommended - away views, no idle load)'],
  ['prebuffer', 'Prebuffered (5s pre-motion buffer, continuous stream)'],
  ['off', 'Off (disables recording and away-from-home views)'],
]

const RECORDING_MODE_SET = new Set(RECORDING_OPTIONS.map(([value]) => value))

/**
 * Falls back to the default recording mode for any unrecognised value from a
 * hand-edited config.json.
 */
export function parseRecordingMode(raw) {
  return typeof raw === 'string' && RECORDING_MODE_SET.has(raw)
    ? raw
    : DEFAULTS.recording
}

/**
 * Resolves a device's effective HKSV3 recording mode, honouring both the modern
 * `recording` setting and legacy `hksv` boolean overrides/defaults.
 */
export function effectiveRecordingMode(config, deviceId) {
  const override = config.devices?.[deviceId]
  if (override?.recording !== undefined)
    return parseRecordingMode(override.recording)
  if (override?.hksv !== undefined)
    return override.hksv ? 'prebuffer' : 'on-demand'
  if (config.defaults?.recording !== undefined)
    return parseRecordingMode(config.defaults.recording)
  return config.defaults?.hksv ? 'prebuffer' : DEFAULTS.recording
}

/**
 * Warns when recording is turned completely off: on iOS 27, a camera without
 * recording services cannot open away-from-home live views over WebRTC (Apple
 * Home shows No Response when away).
 */
export function awayViewWarning(mode) {
  if (mode !== 'off')
    return undefined
  return 'Turning recording off removes HomeKit recording services and prevents away-from-home live views over WebRTC in Apple Home (iOS 27 shows No Response when away). Choose On-demand instead for zero idle load with working away views.'
}

/** Cameras each iCloud tier permits to record. Apple caps by COUNT, not storage. */
export const RECORDING_LIMITS = { '50gb': 1, '200gb': 5, '2tb': Number.POSITIVE_INFINITY }

/**
 * How each tier is written for a human. The keys are config values, not prose -
 * without this the warning read "…supports 1 on the 50gb tier", printing the
 * raw config key back at someone who chose "50 GB" from a menu. Must cover
 * every key of RECORDING_LIMITS; a test pins the two together.
 */
export const TIER_LABELS = { '50gb': '50 GB', '200gb': '200 GB', '2tb': '2 TB or more' }

/**
 * Normalises the platform block WITHOUT dropping anything it does not know
 * about. `updatePluginConfig` replaces the whole block ("Existing blocks not
 * included will be removed"), and Homebridge stores the child bridge's
 * username, port and PIN under `_bridge` right here. Rebuilding from a
 * whitelist unpaired the bridge on every save - re-pairing every accessory and
 * losing rooms, scenes and automations. So: spread first, normalise over it.
 */
export function ensureConfig(raw) {
  const config = raw ?? {}
  return {
    ...config,
    platform: 'UniFiProtect',
    name: config.name ?? 'UniFi Protect',
    host: config.host ?? '',
    apiKey: config.apiKey ?? '',
    defaults: {
      ...DEFAULTS,
      ...(config.defaults ?? {}),
      recording: parseRecordingMode(
        config.defaults?.recording ?? (config.defaults?.hksv ? 'prebuffer' : DEFAULTS.recording),
      ),
      icloudTier: parseIcloudTier(config.defaults?.icloudTier),
    },
    devices: {
      ...(config.devices ?? {}),
    },
    discoveredDevices: Array.isArray(config.discoveredDevices)
      ? [...config.discoveredDevices]
      : [],
  }
}

/**
 * Falls back to the default tier for anything `RECORDING_LIMITS` does not
 * recognise. Mirrors `parseMaxStreams`: without this, a hand-edited
 * `"1tb"` in config.json would be merged unvalidated by `ensureConfig`,
 * written straight back on the next save, and then fail `parseConfig` at
 * the next plugin start - the exact "UI wrote a value it can't load back"
 * failure `parseMaxStreams` already exists to prevent.
 */
export function parseIcloudTier(raw) {
  return Object.hasOwn(RECORDING_LIMITS, raw)
    ? raw
    : DEFAULTS.icloudTier
}

/**
 * The per-camera concurrent live-view cap's accepted range. MUST match
 * `maxStreams` in src/config.ts: a value only this file allows would be
 * written to config.json on save and then refuse to load, leaving the plugin
 * dead with a validation error the user never saw while typing it. There is a
 * test pinning these against the real schema.
 */
export const MAX_STREAMS_RANGE = { min: 1, max: 16 }

/**
 * The stream cap as the schema wants it, or `undefined` for "let the plugin
 * decide". Anything out of range - including the empty field, which is how a
 * user clears it - becomes `undefined` rather than being stored: `maxStreams`
 * is optional, and an empty string or a NaN written into config.json would fail
 * `parseConfig` on the next start.
 */
export function parseMaxStreams(raw) {
  const value = Number(String(raw).trim())
  if (!Number.isInteger(value) || value < MAX_STREAMS_RANGE.min || value > MAX_STREAMS_RANGE.max)
    return undefined
  return value
}

/**
 * Writes a top-level optional setting, or removes it when the value is absent.
 * Removing matters: both `maxStreams` and `ffmpegPath` are optional, and storing
 * `""` for the path would send `probeFfmpeg` after a binary at the empty path
 * instead of letting it search.
 */
export function setGlobalSetting(config, key, value) {
  const next = { ...config }
  if (value === undefined || value === '')
    delete next[key]
  else
    next[key] = value
  return next
}

/**
 * Per-device defaults, derived from the global defaults. Exported because
 * index.html needs the same answer when it renders a checkbox unchecked; a
 * second copy of this table there would drift and write overrides that equal
 * the default.
 */
export function defaultFor(config, key) {
  if (key === 'expose')
    return config.defaults.exposeNewDevices
  if (key === 'quality')
    return config.defaults.quality
  if (key === 'hksv')
    return config.defaults.hksv
  if (key === 'recording')
    return parseRecordingMode(config.defaults?.recording ?? (config.defaults?.hksv ? 'prebuffer' : DEFAULTS.recording))
  if (key === 'icloudTier')
    return config.defaults.icloudTier
  if (key === 'smartDetect')
    return undefined
  // Both default off with no global override, exactly as `settingsFor` resolves
  // them in src/config.ts - audio deliberately has no console-wide default,
  // since whether recording it is legal depends on where each camera points.
  if (key === 'talkback' || key === 'audio' || key === 'packageCamera')
    return false
  return undefined
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

/**
 * The live-view quality choices, `[value, label]`. Every value MUST be one the
 * `qualitySchema` enum in src/config.ts accepts - a value only this file knows
 * about would be written to config.json on save and then refuse to load, and
 * Zod does not re-validate defaults, so nothing else would notice. There is a
 * test pinning these against the real schema.
 *
 * The resolutions are the substreams measured on the live console, not marketing
 * numbers: someone choosing "low" deserves to know it is 640x360.
 */
export const QUALITY_OPTIONS = [
  ['auto', 'Auto - follow what HomeKit asks for'],
  ['high', 'High - 2688 × 1512'],
  ['medium', 'Medium - 1280 × 720'],
  ['low', 'Low - 640 × 360'],
]

/**
 * The audio toggle's label. Modern iOS 27 cameras update live via
 * `replaceController` without a Homebridge restart.
 */
export const AUDIO_LABEL = 'Live view audio'

/**
 * The two-way talkback toggle's label. Modern iOS 27 cameras add or remove the
 * Speaker service live via `replaceController` without a Homebridge restart.
 */
export const TALKBACK_LABEL = 'Two-way audio'

/**
 * The HKSV recording label. Switching recording between `off` and enabled
 * requires a Homebridge restart (per HAP-NodeJS 2.4), signalled by the marker
 * driven off `NEEDS_RESTART` rather than baked into this text.
 */
export const HKSV_LABEL = 'HomeKit Secure Video'

/**
 * The Package Lens toggle label. Published natively as a secondary view-only
 * `PACKAGE` video sensor on the single Doorbell Bridged Accessory.
 */
export const PACKAGE_LABEL = 'Package Lens'

/**
 * Only cameras, and only where `hasPackageCamera` is `true` on the device
 * itself - a TOP-LEVEL field on the discover payload (not under
 * `featureFlags`), read straight off what the console already sent. No probe:
 * nothing here makes a request to learn whether the lens exists.
 */
export function shouldOfferPackageCamera(device) {
  return device.type === 'camera' && device.hasPackageCamera === true
}

/**
 * Which per-device checkboxes a camera gets, in render order - index.html
 * renders exactly this list and nothing else, so the package toggle's
 * appearance is decided in tested code rather than in an untestable inline
 * branch. Audio, talkback, the package lens and hksv are all live: every
 * toggle here is a working control, and there is no "inert, arriving later"
 * rendering path any more - bring one back with a test when something needs
 * it, not before.
 *
 * `section` names the detail-pane section (see `renderDetail`'s `SECTIONS`
 * in ui-render.js) index.html files the toggle under. It lives here, next
 * to the decision of which toggles a device gets, rather than in index.html's
 * untested inline script - same file, same test seam.
 */
export function cameraToggles(device) {
  const toggles = []
  if (device.hasMic)
    toggles.push({ key: 'audio', label: AUDIO_LABEL, section: 'Live view' })
  if (device.hasSpeaker)
    toggles.push({ key: 'talkback', label: TALKBACK_LABEL, section: 'Live view' })
  if (shouldOfferPackageCamera(device))
    toggles.push({ key: 'packageCamera', label: PACKAGE_LABEL, section: 'Live view' })
  return toggles
}

/**
 * Settings that require a Homebridge restart to re-advertise to HomeKit.
 * Audio and talkback apply live via Homebridge 2.6 `replaceController`, while
 * switching `recording` between `off` and enabled adds or removes HomeKit
 * recording services at the next start, and toggling `packageCamera` adds or
 * removes the secondary `PACKAGE` video sensor on the Doorbell controller.
 */
export const NEEDS_RESTART = new Set([
  'recording',
  'packageCamera',
])

/**
 * Accessories that would record. The Package Lens is published as a secondary
 * view-only `PACKAGE` video sensor on the single Doorbell Bridged Accessory:
 * every Package Lens Tier uses `use: 'view'`, so it never records and never
 * occupies an extra Apple iCloud+ camera slot.
 *
 * Takes the discovered device list, not just `config.devices`: a device with
 * no override entry still inherits `defaults.hksv`, and counting only the
 * entries that happen to exist in config.json would miss every camera
 * relying on the default (e.g. a user who flips `defaults.hksv` on).
 */
export function recordingCount(config, devices) {
  let count = 0
  for (const device of devices) {
    if (device.type !== 'camera')
      continue
    if (effectiveRecordingMode(config, device.id) === 'prebuffer')
      count++
  }
  return count
}

/**
 * Advisory, never enforcement: the plugin cannot see the user's iCloud
 * subscription, and refusing a setting on a guess would be worse than a
 * warning the user can ignore. Apple caps HKSV by camera COUNT, not
 * storage - footage never touches the quota.
 */
export function tierWarning(config, devices) {
  // Through `parseIcloudTier`, not raw: a hand-edited `"1tb"` has no entry in
  // RECORDING_LIMITS, so `limit` was `undefined`, `count <= limit` was never
  // true, and the banner read "…supports undefined on the 1tb tier" forever.
  const tier = parseIcloudTier(config.defaults?.icloudTier)
  const limit = RECORDING_LIMITS[tier]
  const count = recordingCount(config, devices)
  if (count <= limit)
    return undefined
  return `${count} accessories are set to record, but your iCloud+ plan supports ${limit} on the ${TIER_LABELS[tier]} tier. HomeKit will refuse the extras - this is a heads-up, not a block.`
}

/**
 * True only when this device carries its OWN value for the key - the flat UI
 * showed just the resolved value, with no way to tell whether it came from
 * the global default or a per-device override.
 */
export function isOverridden(config, deviceId, key) {
  const entry = config.devices?.[deviceId]
  if (key === 'recording')
    return entry?.recording !== undefined || entry?.hksv !== undefined
  return entry?.[key] !== undefined
}

/**
 * Drops one override. An emptied device entry is removed rather than left as
 * `{}`, so config.json does not accumulate husks for devices that are back on
 * the defaults - the same rule `setDeviceSetting` already applies when a
 * value is set back to the default.
 */
export function clearDeviceSetting(config, deviceId, key) {
  const current = config.devices?.[deviceId]
  if (!current)
    return config
  if (key === 'recording') {
    if (current.recording === undefined && current.hksv === undefined)
      return config
    const { recording: _r, hksv: _h, ...rest } = current
    const devices = { ...config.devices }
    if (Object.keys(rest).length === 0)
      delete devices[deviceId]
    else
      devices[deviceId] = rest
    return { ...config, devices }
  }
  if (current[key] === undefined)
    return config
  const { [key]: _dropped, ...rest } = current
  const devices = { ...config.devices }
  if (Object.keys(rest).length === 0)
    delete devices[deviceId]
  else
    devices[deviceId] = rest
  return { ...config, devices }
}

/**
 * Writes an override only when it differs from the effective default, so an
 * untouched device contributes nothing to config.json and changing a default
 * actually moves every untouched device.
 */
export function setDeviceSetting(config, deviceId, key, value) {
  const devices = { ...config.devices }
  const entry = {
    ...(devices[deviceId] ?? {}),
  }

  if (key === 'recording')
    delete entry.hksv
  else if (key === 'hksv')
    delete entry.recording

  if (same(value, defaultFor(config, key)))
    delete entry[key]
  else
    entry[key] = value

  if (Object.keys(entry).length === 0)
    delete devices[deviceId]
  else
    devices[deviceId] = entry

  return { ...config, devices }
}

/**
 * Replaces the cached device list. Called after a successful `/discover` so the
 * settings page can restore the list on the next load without a network request.
 * Pure transform - the caller is responsible for persisting the result.
 */
export function setDiscoveredDevices(config, devices) {
  return {
    ...config,
    discoveredDevices: [...devices],
  }
}
