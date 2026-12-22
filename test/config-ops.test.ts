import type { DeviceOverride, IcloudTier } from '../homebridge-ui/public/config-ops.js'
import { describe, expect, it } from 'vitest'
import { awayViewWarning, cameraToggles, clearDeviceSetting, defaultFor, DEFAULTS, effectiveRecordingMode, ensureConfig, isOverridden, MAX_STREAMS_RANGE, NEEDS_RESTART, PACKAGE_LABEL, parseIcloudTier, parseMaxStreams, parseRecordingMode, QUALITY_OPTIONS, RECORDING_LIMITS, RECORDING_OPTIONS, recordingCount, setDeviceSetting, setDiscoveredDevices, setGlobalSetting, shouldOfferPackageCamera, TIER_LABELS, tierWarning } from '../homebridge-ui/public/config-ops.js'
import { parseConfig, settingsFor } from '../src/config.js'

describe('ensureConfig', () => {
  it('fills in the shape the UI expects', () => {
    expect(ensureConfig({})).toEqual({
      platform: 'UniFiProtect',
      name: 'UniFi Protect',
      host: '',
      apiKey: '',
      defaults: DEFAULTS,
      devices: {},
      discoveredDevices: [],
    })
  })

  it('defaults discoveredDevices to [] when absent', () => {
    expect(ensureConfig({ platform: 'UniFiProtect', host: '10.0.0.1', apiKey: 'k' }).discoveredDevices).toEqual([])
  })

  // `updatePluginConfig` replaces the whole platform block, so anything
  // ensureConfig drops is deleted from config.json. `_bridge` is where
  // Homebridge keeps the child bridge's username, port and PIN — rebuilding
  // from a whitelist unpaired the bridge on every save.
  it('preserves keys it does not know about through a full round-trip', () => {
    const bridge = { username: '0E:11:22:33:44:55', port: 51234, pin: '031-45-154' }
    const saved = {
      platform: 'UniFiProtect',
      host: '10.0.0.1',
      apiKey: 'k',
      _bridge: bridge,
    }

    const config = setDeviceSetting(ensureConfig(saved), 'cam1', 'expose', false)

    expect(config._bridge).toEqual(bridge)
    expect(config.host).toBe('10.0.0.1')
    expect(config.devices.cam1).toEqual({ expose: false })
  })

  // Same hazard, sharper consequence: dropping `consoleCert` on a save would
  // throw away the pinned certificate, and the next start would silently trust
  // whatever answered — the exact failure this plugin refuses to have.
  it('preserves the trusted console certificate through a save', () => {
    const saved = {
      platform: 'UniFiProtect',
      host: '10.0.0.1',
      apiKey: 'k',
      consoleCert: 'PEM',
    }

    const config = setDeviceSetting(ensureConfig(saved), 'cam1', 'expose', false)

    expect(config.consoleCert).toBe('PEM')
  })
})

describe('setDeviceSetting', () => {
  it('stores a value that differs from the default', () => {
    const config = setDeviceSetting(ensureConfig({}), 'cam1', 'hksv', true)
    expect(config.devices.cam1).toEqual({ hksv: true })
  })

  it('removes an override that matches the default', () => {
    let config = setDeviceSetting(ensureConfig({}), 'cam1', 'hksv', true)
    config = setDeviceSetting(config, 'cam1', 'hksv', false)
    expect(config.devices.cam1).toBeUndefined()
  })

  it('keys by device id so a rename cannot lose settings', () => {
    const config = setDeviceSetting(ensureConfig({}), '665e623c01493103e401c8bf', 'quality', 'low')
    expect(Object.keys(config.devices)).toEqual(['665e623c01493103e401c8bf'])
  })

  it('does not mutate the input config', () => {
    const original = ensureConfig({})
    setDeviceSetting(original, 'cam1', 'hksv', true)
    expect(original.devices).toEqual({})
  })
})

describe('setDiscoveredDevices', () => {
  const DEVICE = {
    id: 'cam1',
    name: 'Front Door',
    type: 'camera',
    hasSpeaker: true,
    hasMic: true,
    hasLedStatus: false,
    hasPackageCamera: false,
    smartDetectTypes: [],
  }

  it('replaces the discoveredDevices field', () => {
    const config = ensureConfig({})
    const next = setDiscoveredDevices(config, [DEVICE])
    expect(next.discoveredDevices).toEqual([DEVICE])
  })

  it('does not mutate the original config', () => {
    const config = ensureConfig({})
    setDiscoveredDevices(config, [DEVICE])
    expect(config.discoveredDevices).toEqual([])
  })

  it('copies the supplied list so later mutation cannot alter the config', () => {
    const config = ensureConfig({})
    const input = [DEVICE]
    const next = setDiscoveredDevices(config, input)
    input.push({ ...DEVICE, id: 'cam2' })
    expect(next.discoveredDevices).toEqual([DEVICE])
  })

  it('preserves all other config fields', () => {
    const config = ensureConfig({ platform: 'UniFiProtect', host: '10.0.0.1', apiKey: 'k' })
    const next = setDiscoveredDevices(config, [DEVICE])
    expect(next.host).toBe('10.0.0.1')
    expect(next.apiKey).toBe('k')
  })
})

describe('isOverridden / clearDeviceSetting', () => {
  const base = ensureConfig({})

  it('reports override state per key, per device', () => {
    const config = {
      ...base,
      devices: {
        a: { audio: true },
      },
    }
    expect(isOverridden(config, 'a', 'audio')).toBe(true)
    // Same device, a key it never set — inherited, not overridden.
    expect(isOverridden(config, 'a', 'quality')).toBe(false)
    // A different device entirely, same key — no entry at all.
    expect(isOverridden(config, 'b', 'audio')).toBe(false)
  })

  // An explicit `false` IS an override — the test above only ever asserted
  // `true`, so a truthiness check in place of the `!== undefined` would have
  // survived: a camera deliberately switched off would show "default" and
  // offer no reset.
  it('reports an explicit false as overridden, not as an absent key', () => {
    const config = {
      ...base,
      devices: {
        a: { audio: false },
      },
    }
    expect(isOverridden(config, 'a', 'audio')).toBe(true)
    // And the absent key next to it still is not.
    expect(isOverridden(config, 'a', 'talkback')).toBe(false)
  })

  it('clears one key and keeps the others', () => {
    const config = {
      ...base,
      devices: {
        a: { audio: true, quality: 'high' },
      },
    }
    const next = clearDeviceSetting(config, 'a', 'audio')
    expect(next.devices.a).toEqual({ quality: 'high' })
  })

  it('removes the device entry when its last override is cleared', () => {
    const config = {
      ...base,
      devices: {
        a: { audio: true },
      },
    }
    expect(clearDeviceSetting(config, 'a', 'audio').devices.a).toBeUndefined()
  })

  it('is a no-op when the key was never overridden', () => {
    const config = {
      ...base,
      devices: {
        a: { audio: true },
      },
    }
    const next = clearDeviceSetting(config, 'a', 'quality')
    expect(next).toBe(config)
  })

  it('is a no-op when the device has no overrides at all', () => {
    const next = clearDeviceSetting(base, 'unknown', 'audio')
    expect(next).toBe(base)
  })

  it('does not mutate the input config', () => {
    const config = {
      ...base,
      devices: {
        a: { audio: true, quality: 'high' },
      },
    }
    clearDeviceSetting(config, 'a', 'audio')
    expect(config.devices.a).toEqual({ audio: true, quality: 'high' })
  })
})

describe('the streaming settings the UI now writes', () => {
  const minimal = { platform: 'UniFiProtect', host: '10.0.0.1', apiKey: 'k' }

  it('stores a quality override and drops it again when set back to the default', () => {
    let config = setDeviceSetting(ensureConfig({}), 'cam1', 'quality', 'low')
    expect(config.devices.cam1).toEqual({ quality: 'low' })

    config = setDeviceSetting(config, 'cam1', 'quality', 'auto')

    // Back to the default, so nothing is written — otherwise changing the
    // global default would leave every "untouched" camera pinned.
    expect(config.devices.cam1).toBeUndefined()
  })

  it('stores an audio opt-in and drops it again when switched off', () => {
    let config = setDeviceSetting(ensureConfig({}), 'cam1', 'audio', true)
    expect(config.devices.cam1).toEqual({ audio: true })

    config = setDeviceSetting(config, 'cam1', 'audio', false)

    expect(config.devices.cam1).toBeUndefined()
  })

  // What the UI writes must be what the plugin can load. Zod does NOT
  // re-validate a `.default()` value, so a UI-only value would sail through
  // every other test here and then refuse to load at startup.
  it('offers only quality values the plugin schema accepts', () => {
    for (const [value] of QUALITY_OPTIONS) {
      const parsed = parseConfig({
        ...minimal,
        devices: {
          cam1: { quality: value },
        },
      })
      expect(parsed.success, value).toBe(true)
      expect(parsed.success && settingsFor(parsed.data, 'cam1').quality).toBe(value)
    }
    // ...and every value the schema accepts is offered, or a setting exists
    // that the UI can never reach.
    expect(QUALITY_OPTIONS.map(([value]) => value).sort()).toEqual(['auto', 'high', 'low', 'medium'])
  })

  // `ensureConfig` writes DEFAULTS into config.json on every save, so a value
  // that has drifted from the schema silently overrides the plugin's own
  // default for everyone who opens the settings page.
  it('keeps the UI defaults identical to the schema defaults', () => {
    const parsed = parseConfig(minimal)
    expect(parsed.success && parsed.data.defaults).toEqual(DEFAULTS)
    // And a camera with no override resolves to audio off on both sides.
    expect(parsed.success && settingsFor(parsed.data, 'cam1').audio).toBe(false)
    expect(setDeviceSetting(ensureConfig({}), 'cam1', 'audio', false).devices.cam1).toBeUndefined()
    // And the iCloud tier default is available from the UI.
    expect(defaultFor(ensureConfig(minimal), 'icloudTier')).toBe('200gb')
  })
})

describe('the global settings the UI now writes', () => {
  const minimal = { platform: 'UniFiProtect', host: '10.0.0.1', apiKey: 'k' }

  it('stores a stream cap the plugin schema accepts, at both ends of the range', () => {
    for (const value of [MAX_STREAMS_RANGE.min, 4, MAX_STREAMS_RANGE.max]) {
      const config = setGlobalSetting(ensureConfig({ ...minimal }), 'maxStreams', parseMaxStreams(String(value)))
      expect(config.maxStreams).toBe(value)
      const parsed = parseConfig(config)
      expect(parsed.success, String(value)).toBe(true)
      expect(parsed.success && parsed.data.maxStreams).toBe(value)
    }
  })

  // The bounds the UI enforces must be the bounds the schema enforces. Wider
  // here and the plugin refuses to load a config the settings page happily
  // saved; narrower and a setting exists that the UI can never reach.
  it('rejects exactly what the plugin schema rejects', () => {
    for (const raw of ['', '0', '17', '2.5', 'abc', '-3']) {
      expect(parseMaxStreams(raw), raw).toBeUndefined()
      // ...and the schema agrees, for everything that is a number at all.
      const numeric = Number(raw)
      if (Number.isFinite(numeric) && raw !== '')
        expect(parseConfig({ ...minimal, maxStreams: numeric }).success, raw).toBe(false)
    }
    expect(parseConfig({ ...minimal, maxStreams: MAX_STREAMS_RANGE.min - 1 }).success).toBe(false)
    expect(parseConfig({ ...minimal, maxStreams: MAX_STREAMS_RANGE.max + 1 }).success).toBe(false)
    expect(parseConfig({ ...minimal, maxStreams: MAX_STREAMS_RANGE.min }).success).toBe(true)
    expect(parseConfig({ ...minimal, maxStreams: MAX_STREAMS_RANGE.max }).success).toBe(true)
  })

  // Both settings are OPTIONAL. Clearing the field has to REMOVE the key: an
  // empty `ffmpegPath` would send probeFfmpeg after a binary at the empty path
  // instead of letting it search, and the config would still parse — so nothing
  // downstream would flag it.
  it('removes the key when the field is cleared rather than storing a blank', () => {
    const withValues = setGlobalSetting(
      setGlobalSetting(ensureConfig({ ...minimal }), 'maxStreams', 3),
      'ffmpegPath',
      '/opt/ffmpeg',
    )
    expect(withValues.maxStreams).toBe(3)
    expect(withValues.ffmpegPath).toBe('/opt/ffmpeg')

    const cleared = setGlobalSetting(setGlobalSetting(withValues, 'maxStreams', undefined), 'ffmpegPath', '')
    expect('maxStreams' in cleared).toBe(false)
    expect('ffmpegPath' in cleared).toBe(false)
    const parsed = parseConfig(cleared)
    expect(parsed.success && parsed.data.maxStreams).toBeUndefined()
    expect(parsed.success && parsed.data.ffmpegPath).toBeUndefined()
  })

  // `updatePluginConfig` replaces the whole platform block, so anything these
  // helpers drop is deleted from config.json — including the child bridge's
  // pairing credentials.
  it('preserves every other key, including the child bridge block', () => {
    const config = ensureConfig({
      ...minimal,
      _bridge: { username: 'AA:BB', port: 1234 },
      devices: {
        cam1: { audio: true },
      },
    })
    const next = setGlobalSetting(config, 'ffmpegPath', '/opt/ffmpeg')
    expect(next._bridge).toEqual({ username: 'AA:BB', port: 1234 })
    expect(next.devices).toEqual({
      cam1: { audio: true },
    })
  })
})

describe('package camera toggle', () => {
  const doorbell = {
    id: 'cam1',
    type: 'camera',
    hasMic: true,
    hasSpeaker: true,
    hasPackageCamera: true,
  }

  it('offers packageCamera for a camera with the lens and defaults it off', () => {
    expect(shouldOfferPackageCamera(doorbell)).toBe(true)
    expect(cameraToggles(doorbell).map(t => t.key)).toContain('packageCamera')
    expect(defaultFor(ensureConfig(null), 'packageCamera')).toBe(false)
  })

  it('omits packageCamera for a camera without the lens', () => {
    const keys = cameraToggles({ ...doorbell, hasPackageCamera: false }).map(t => t.key)
    expect(keys).not.toContain('packageCamera')
    expect(keys).toContain('audio')
  })

  it('offers the package toggle only for a camera', () => {
    expect(shouldOfferPackageCamera({ type: 'chime', hasPackageCamera: true })).toBe(false)
    expect(cameraToggles({ ...doorbell, type: 'chime' }).map(t => t.key)).not.toContain('packageCamera')
  })

  it('labels the toggle as a native Package Lens rather than a separate accessory', () => {
    expect(PACKAGE_LABEL).toBe('Package Lens')
    expect(PACKAGE_LABEL.toLowerCase()).not.toContain('separate accessory')
    expect(NEEDS_RESTART.has('packageCamera')).toBe(true)
  })
})

// U2: the toggle-to-section mapping used to live in index.html's untested
// inline script (`TOGGLE_SECTION`). It now travels with the toggle itself,
// where `cameraToggles` already has full test coverage.
describe('cameraToggles sections', () => {
  const doorbell = {
    id: 'cam1',
    type: 'camera',
    hasMic: true,
    hasSpeaker: true,
    hasPackageCamera: true,
  }

  it('files each toggle under the section index.html renders it in', () => {
    const bySection = Object.fromEntries(cameraToggles(doorbell).map(t => [t.key, t.section]))
    expect(bySection).toEqual({
      audio: 'Live view',
      talkback: 'Live view',
      packageCamera: 'Live view',
    })
  })
})

describe('recording mode selector and away-view guidance', () => {
  const minimal = { platform: 'UniFiProtect', host: '10.0.0.1', apiKey: 'k' }

  it('offers only recording modes the plugin schema accepts and marks recording as restart-required', () => {
    expect(NEEDS_RESTART.has('recording')).toBe(true)
    for (const [value] of RECORDING_OPTIONS) {
      const parsed = parseConfig({
        ...minimal,
        devices: {
          cam1: { recording: value },
        },
      })
      expect(parsed.success, value).toBe(true)
      expect(parsed.success && settingsFor(parsed.data, 'cam1').recording).toBe(value)
    }
    expect(RECORDING_OPTIONS.map(([v]) => v).sort()).toEqual(['off', 'on-demand', 'prebuffer'])
  })

  it('warns about away-from-home WebRTC views when recording is off and stays quiet otherwise', () => {
    expect(awayViewWarning('on-demand')).toBeUndefined()
    expect(awayViewWarning('prebuffer')).toBeUndefined()
    const warning = awayViewWarning('off')
    expect(warning).toMatch(/away-from-home/i)
    expect(warning).toMatch(/WebRTC/i)
    expect(warning).toMatch(/No Response/i)
  })

  it('maps legacy hksv booleans and unknown values cleanly in parseRecordingMode and effectiveRecordingMode', () => {
    expect(parseRecordingMode('invalid')).toBe('on-demand')
    expect(parseRecordingMode('prebuffer')).toBe('prebuffer')
    expect(parseRecordingMode('off')).toBe('off')

    const legacyDefault = ensureConfig({
      defaults: { hksv: true } as never,
    })
    expect(legacyDefault.defaults.recording).toBe('prebuffer')
    expect(effectiveRecordingMode(legacyDefault, 'cam1')).toBe('prebuffer')

    const legacyDevice = ensureConfig({
      devices: {
        cam1: { hksv: true },
      },
    })
    expect(effectiveRecordingMode(legacyDevice, 'cam1')).toBe('prebuffer')
    expect(isOverridden(legacyDevice, 'cam1', 'recording')).toBe(true)
    expect(clearDeviceSetting(legacyDevice, 'cam1', 'recording').devices.cam1).toBeUndefined()

    const updated = setDeviceSetting(legacyDevice, 'cam1', 'recording', 'off')
    expect(updated.devices.cam1).toEqual({ recording: 'off' })
  })
})

describe('talkback toggle', () => {
  it('offers talkback on a speaker camera and applies live without a restart marker', () => {
    const toggles = cameraToggles({ hasSpeaker: true, hasMic: true, hasPackageCamera: false })
    const talkback = toggles.find(t => t.key === 'talkback')
    expect(talkback).toBeDefined()
    expect(NEEDS_RESTART.has('talkback')).toBe(false)
    expect(NEEDS_RESTART.has('audio')).toBe(false)
  })

  it('offers no talkback without a speaker', () => {
    const toggles = cameraToggles({ hasSpeaker: false, hasMic: true, hasPackageCamera: false })
    expect(toggles.find(t => t.key === 'talkback')).toBeUndefined()
  })
})

describe('iCloud tier recording limits', () => {
  it('maps each tier to its camera count', () => {
    expect(RECORDING_LIMITS['50gb']).toBe(1)
    expect(RECORDING_LIMITS['200gb']).toBe(5)
    expect(RECORDING_LIMITS['2tb']).toBe(Number.POSITIVE_INFINITY)
  })

  // Found by driving the real UI: the warning printed the raw config key back
  // at a user who had chosen "50 GB" from a menu — "…supports 1 on the 50gb
  // tier". A tier with no label would reintroduce that, so cover the whole set.
  it('has a human label for every tier it knows a limit for', () => {
    expect(Object.keys(TIER_LABELS).sort()).toEqual(Object.keys(RECORDING_LIMITS).sort())
    for (const label of Object.values(TIER_LABELS))
      expect(label).toMatch(/\d/)
  })
})

// U6: a hand-edited config.json can carry any string. Without validation,
// ensureConfig would merge it unchanged, the UI would write it straight back
// on the next save, and `parseConfig` would then refuse to load it — the
// plugin left dead by a value the settings page itself persisted.
describe('icloudTier validation', () => {
  it('rejects a tier outside the three the schema knows, falling back to the default', () => {
    expect(parseIcloudTier('1tb')).toBe(DEFAULTS.icloudTier)
    expect(parseIcloudTier(undefined)).toBe(DEFAULTS.icloudTier)
  })

  it('keeps a recognised tier as-is', () => {
    for (const tier of Object.keys(RECORDING_LIMITS))
      expect(parseIcloudTier(tier)).toBe(tier)
  })

  it('ensureConfig falls back rather than persisting an unrecognised tier from config.json', () => {
    // Cast: a hand-edited config.json is exactly the untyped input this test
    // guards against — `Partial<ConfigShape>` promises a legal tier, real
    // config.json on disk does not.
    const badConfig = {
      platform: 'UniFiProtect',
      host: '10.0.0.1',
      apiKey: 'k',
      defaults: { icloudTier: '1tb' },
    } as unknown as Parameters<typeof ensureConfig>[0]
    const config = ensureConfig(badConfig)
    expect(config.defaults.icloudTier).toBe(DEFAULTS.icloudTier)
    // And the fallback itself is one parseConfig accepts, so the round-trip
    // this test guards against actually terminates.
    expect(parseConfig(config).success).toBe(true)
  })
})

// Apple caps HKSV by camera COUNT, not storage. `recordingCount` takes the
// discovered device list (not just `config.devices`) so a device with no
// override entry — inheriting `defaults.hksv` — is still counted, and so
// `hasPackageCamera` (a device-list-only fact) gates the package-lens
// double-count instead of trusting a possibly-stale config.json flag.
describe('recordingCount / tierWarning', () => {
  const base = ensureConfig({})
  const devices = (ids: string[]) => ids.map(id => ({ id, type: 'camera', hasPackageCamera: true }))
  const withDevices = (deviceConfig: Record<string, DeviceOverride>, tier: IcloudTier = '200gb') =>
    ({
      ...base,
      defaults: { ...base.defaults, icloudTier: tier },
      devices: deviceConfig,
    })

  // Package Lens is published as a view-only secondary `PACKAGE` video sensor on
  // the single Doorbell Bridged Accessory, so its Tiers never record and enabling
  // the lens cannot occupy an extra Apple iCloud+ camera slot.
  it('does not count the package lens, which never records', () => {
    const withLens = withDevices({
      a: { hksv: true, packageCamera: true },
    })
    const withoutLens = withDevices({
      a: { hksv: true },
    })
    expect(recordingCount(withLens, devices(['a']))).toBe(1)
    // Enabling the lens moves nothing: asserted against the same config minus
    // the flag, so a re-introduced double-count fails here rather than being
    // absorbed by a hardcoded expectation.
    expect(recordingCount(withLens, devices(['a']))).toBe(recordingCount(withoutLens, devices(['a'])))
  })

  // A light, sensor or chime is never an HKSV camera, even if it somehow
  // carries an hksv override or inherits a true default from
  // `defaults.hksv` — only `device.type === 'camera'` counts.
  it('does not count a non-camera device, override or inherited default', () => {
    const config = withDevices({
      a: { hksv: true },
      b: {},
    })
    config.defaults.recording = 'prebuffer'
    config.defaults.hksv = true
    const mixed = [
      { id: 'a', type: 'light', hasPackageCamera: false },
      { id: 'b', type: 'camera', hasPackageCamera: false },
    ]
    expect(recordingCount(config, mixed)).toBe(1)

    // Direction check: a lone non-camera with hksv on must count zero. Without
    // this, a flipped `type === 'camera'` comparison above still passes the
    // mixed-list assertion by coincidence (skip the camera, count the light).
    const lightOnly = withDevices({
      a: { hksv: true },
    })
    expect(recordingCount(lightOnly, [
      { id: 'a', type: 'light', hasPackageCamera: false },
    ])).toBe(0)
  })

  it('does not count a device that is not recording, lens or no lens', () => {
    const config = withDevices({
      a: { hksv: false, packageCamera: true },
    })
    expect(recordingCount(config, devices(['a']))).toBe(0)
  })

  it('counts a device with no override entry when defaults.hksv is on — the gap a literal config.devices scan misses', () => {
    const config = withDevices({}, '200gb')
    config.defaults.recording = 'prebuffer'
    config.defaults.hksv = true
    expect(recordingCount(config, devices(['a', 'b']))).toBe(2)
  })

  // The `??` in `settings?.hksv ?? defaultFor(...)` has to be `??` and not
  // `||`: an explicit `false` override against a `true` default is the only
  // input that tells the two apart, and `||` would fall through to the default
  // and count a camera the user switched off.
  it('lets an explicit false override a true default rather than falling through to it', () => {
    const config = withDevices({
      a: { hksv: false },
    })
    config.defaults.recording = 'prebuffer'
    config.defaults.hksv = true
    expect(recordingCount(config, devices(['a', 'b']))).toBe(1)
  })

  it('does not warn at the limit', () => {
    const config = withDevices({
      a: { hksv: true },
      b: { hksv: true },
      c: { hksv: true },
      d: { hksv: true },
      e: { hksv: true },
    })
    expect(tierWarning(config, devices(['a', 'b', 'c', 'd', 'e']))).toBeUndefined()
  })

  it('warns above the limit, naming the count and the limit', () => {
    const config = withDevices({
      a: { hksv: true },
      b: { hksv: true },
      c: { hksv: true },
      d: { hksv: true },
      e: { hksv: true },
      f: { hksv: true },
    })
    const message = tierWarning(config, devices(['a', 'b', 'c', 'd', 'e', 'f']))
    expect(message).toContain('6')
    expect(message).toContain('5')
  })

  it('never warns on the unlimited tier', () => {
    const ids = Array.from({ length: 20 }, (_, i) => String(i))
    const many = Object.fromEntries(ids.map(id => [
      id,
      { hksv: true },
    ]))
    expect(tierWarning(withDevices(many, '2tb'), devices(ids))).toBeUndefined()
  })

  // A hand-edited `icloudTier: "1tb"` has no RECORDING_LIMITS entry. Read raw,
  // `limit` was `undefined`, `count <= undefined` is false for any count, and
  // every user with a hand-edited tier saw "…supports undefined on the 1tb
  // tier" permanently — including one recording camera on what should be a
  // silent default. `parseIcloudTier` is what makes the banner honest.
  it('judges an unrecognised tier by the default tier, never by undefined', () => {
    const unknownTier = {
      a: { hksv: true },
    }
    // Cast for the same reason ensureConfig's test does: config.json on disk
    // can hold any string, the type cannot.
    const config = withDevices(unknownTier, '1tb' as unknown as IcloudTier)
    // One camera is inside the 200gb default's limit of 5, so: no warning.
    expect(tierWarning(config, devices(['a']))).toBeUndefined()

    const many = Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f'].map(id => [
      id,
      { hksv: true },
    ]))
    const over = withDevices(many, '1tb' as unknown as IcloudTier)
    const message = tierWarning(over, devices(['a', 'b', 'c', 'd', 'e', 'f']))
    // And when it does warn, it names the tier and limit actually in force —
    // never the string 'undefined', and never the unrecognised tier. The tier
    // is named the way the user picked it ("200 GB"), not by its config key —
    // this assertion used to require the key, which pinned that defect in place.
    expect(message).toContain(TIER_LABELS[DEFAULTS.icloudTier as keyof typeof TIER_LABELS])
    expect(message).not.toContain('undefined')
    expect(message).not.toContain('1tb')
    expect(message).not.toContain('200gb')
    expect(message).toContain('5')
  })

  it('is advisory only — the config it warns about is returned unchanged, never blocked or reverted', () => {
    const config = withDevices({
      a: { hksv: true, packageCamera: true },
      b: { hksv: true },
      c: { hksv: true },
      d: { hksv: true },
      e: { hksv: true },
      f: { hksv: true },
    })
    expect(tierWarning(config, devices(['a', 'b', 'c', 'd', 'e', 'f']))).toBeDefined()
    expect(config.devices.a?.hksv).toBe(true)
  })
})

describe('settings that need a restart', () => {
  it('names exactly the settings that need a restart', () => {
    expect([...NEEDS_RESTART].sort()).toEqual([
      'packageCamera',
      'recording',
    ])
  })
})
