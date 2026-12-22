import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { MAX_STREAMS_RANGE } from '../homebridge-ui/public/config-ops.js'
import { parseConfig, settingsFor, storeConsoleCert } from '../src/config.js'
import { PLATFORM_NAME } from '../src/settings.js'

// Passthrough, so storeConsoleCert's rename can be made to fail on demand.
const fsFaults = vi.hoisted(() => ({ failRename: false, failChown: false, chowns: [] as [number, number][] }))
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      if (fsFaults.failRename)
        throw new Error('EIO: rename failed')
      return actual.renameSync(...args)
    },
    fchownSync: (fd: number, uid: number, gid: number) => {
      fsFaults.chowns.push([uid, gid])
      if (fsFaults.failChown)
        throw Object.assign(new Error('EPERM: operation not permitted, fchown'), { code: 'EPERM' })
      return actual.fchownSync(fd, uid, gid)
    },
  }
})

const minimal = {
  platform: 'UniFiProtect',
  name: 'UniFi Protect',
  host: '10.0.0.1',
  apiKey: 'k',
}

describe('parseConfig', () => {
  it('rejects an api key with characters that cannot be sent in a header', () => {
    const result = parseConfig({ ...minimal, apiKey: 'secret\u200Bkey' })
    expect(result.success).toBe(false)
  })

  it('rejects a config with no host', () => {
    const result = parseConfig({ platform: 'UniFiProtect', apiKey: 'k' })
    expect(result.success).toBe(false)
    expect(!result.success && result.error.issues.map(issue => issue.message)).toContain(
      'host is required — the IP or hostname of your UniFi console',
    )
  })

  it('rejects a config with no api key', () => {
    const result = parseConfig({ platform: 'UniFiProtect', host: '10.0.0.1' })
    expect(result.success).toBe(false)
    expect(!result.success && result.error.issues.map(issue => issue.message)).toContain(
      'apiKey is required — create one in UniFi Site Manager → Integrations',
    )
  })

  // An empty string, not a missing key, is what a user who saves the settings
  // form blank actually produces.
  it('rejects an empty host or api key', () => {
    expect(parseConfig({ ...minimal, host: '' }).success).toBe(false)
    expect(parseConfig({ ...minimal, host: '   ' }).success).toBe(false)
    expect(parseConfig({ ...minimal, apiKey: '' }).success).toBe(false)
  })

  it.each([
    '10.0.0.1',
    '10.0.0.1:7443',
    'udm.local',
    'UDM-Pro.example.com:443',
    '[fe80::1]',
    '[::1]:7443',
  ])('accepts valid Console address %s', (host) => {
    const result = parseConfig({ ...minimal, host })
    expect(result.success, host).toBe(true)
    expect(result.success && result.data.host).toBe(host)
  })

  it('trims surrounding whitespace on Console host', () => {
    const result = parseConfig({ ...minimal, host: '  10.0.0.1  ' })
    expect(result.success).toBe(true)
    expect(result.success && result.data.host).toBe('10.0.0.1')
  })

  it.each([
    '1.2.3.4/x#',
    '1.2.3.4/path',
    '1.2.3.4?q=1',
    '1.2.3.4#frag',
    'user:pass@1.2.3.4',
    'evil.com@10.0.0.1',
    'https://10.0.0.1',
    '10.0.0 .1',
    '10.0.0.1:0',
    '10.0.0.1:65536',
    '10.0.0.1:abc',
    '999.1.1.1',
    'fe80::1',
    '[fe80::1%en0]',
    '[not-ipv6]',
    '-bad.example.com',
    'a\r\nb',
  ])('rejects malformed or URL-injecting Console host %j', (host) => {
    const result = parseConfig({ ...minimal, host })
    expect(result.success, host).toBe(false)
    expect(!result.success && result.error.issues.map(issue => issue.message).join(' '))
      .toMatch(/not a valid Console address/i)
  })

  // Trust-on-first-use has nothing to store on a fresh install, and a config
  // that demanded a certificate could never be created in the first place.
  it('accepts a config with no trusted certificate, and keeps one that has it', () => {
    expect(parseConfig(minimal).success).toBe(true)
    const result = parseConfig({ ...minimal, consoleCert: 'PEM' })
    expect(result.success && result.data.consoleCert).toBe('PEM')
  })

  it('preserves the discoveredDevices cache when present', () => {
    const devices = [
      {
        id: 'cam1',
        name: 'Front Door',
        type: 'camera',
        hasSpeaker: true,
        hasMic: true,
        hasLedStatus: false,
        hasPackageCamera: true,
        smartDetectTypes: ['person'],
      },
    ]
    const result = parseConfig({ ...minimal, discoveredDevices: devices })
    expect(result.success).toBe(true)
    expect(result.success && result.data.discoveredDevices).toEqual(devices)
  })

  it('accepts a config with no discoveredDevices field', () => {
    const result = parseConfig(minimal)
    expect(result.success).toBe(true)
    expect(result.success && result.data.discoveredDevices).toBeUndefined()
  })

  // The cache is UI-only and never read by the plugin, so a malformed or
  // hand-edited value must be recovered to a usable list rather than aborting
  // platform startup. Each `.catch` in the schema is exercised here.
  it('recovers a non-array discoveredDevices to an empty list', () => {
    const result = parseConfig({ ...minimal, discoveredDevices: 'nonsense' })
    expect(result.success).toBe(true)
    expect(result.success && result.data.discoveredDevices).toEqual([])
  })

  it('drops malformed entries but keeps valid cached devices', () => {
    const valid = {
      id: 'cam1',
      name: 'Front Door',
      type: 'camera',
      hasSpeaker: true,
      hasMic: true,
      hasLedStatus: false,
      hasPackageCamera: true,
      smartDetectTypes: ['person'],
    }
    const result = parseConfig({
      ...minimal,
      discoveredDevices: [
        valid,
        'garbage',
        { id: 42 },
      ],
    })
    expect(result.success).toBe(true)
    expect(result.success && result.data.discoveredDevices).toEqual([valid])
  })

  it('recovers an invalid smartDetectTypes to an empty array', () => {
    const result = parseConfig({
      ...minimal,
      discoveredDevices: [
        {
          id: 'cam1',
          name: 'Front Door',
          type: 'camera',
          hasSpeaker: false,
          hasMic: false,
          hasLedStatus: false,
          hasPackageCamera: false,
          smartDetectTypes: 'person',
        },
      ],
    })
    expect(result.success).toBe(true)
    expect(result.success && result.data.discoveredDevices?.[0]?.smartDetectTypes).toEqual([])
  })

  // Omitting `defaults` hits the OUTER `.default({...})` literal on the object,
  // which is a SEPARATE source of truth from the per-field `.default()`s. This
  // test therefore pins the literal, and the one below pins the fields — asserting
  // only this one is how three earlier defects here stayed green.
  it('applies the whole defaults block when it is absent', () => {
    const result = parseConfig(minimal)
    expect(result.success).toBe(true)
    expect(result.success && result.data.defaults).toEqual({
      exposeNewDevices: true,
      // 'auto', not a pinned substream: the right one depends on what HomeKit
      // asks for, and a 2688x1512 transcode for a phone thumbnail is 27x the CPU.
      quality: 'auto',
      hksv: false,
      recording: 'on-demand',
      icloudTier: '200gb',
    })
  })

  // A PARTIAL defaults block — what anyone who has ever changed one setting has
  // — falls through to the per-field defaults instead. `exposeNewDevices:
  // z.boolean().default(false)` would hide every camera from HomeKit for those
  // users, and nothing above would have noticed.
  it('applies each field default individually inside a partial defaults block', () => {
    const byQuality = parseConfig({
      ...minimal,
      defaults: { quality: 'low' },
    })
    expect(byQuality.success && byQuality.data.defaults).toEqual({
      exposeNewDevices: true,
      quality: 'low',
      hksv: false,
      recording: 'on-demand',
      icloudTier: '200gb',
    })

    const byExpose = parseConfig({
      ...minimal,
      defaults: { exposeNewDevices: false },
    })
    expect(byExpose.success && byExpose.data.defaults).toEqual({
      exposeNewDevices: false,
      quality: 'auto',
      hksv: false,
      recording: 'on-demand',
      icloudTier: '200gb',
    })

    const byHksv = parseConfig({
      ...minimal,
      defaults: { hksv: true },
    })
    expect(byHksv.success && byHksv.data.defaults).toEqual({
      exposeNewDevices: true,
      quality: 'auto',
      hksv: true,
      recording: 'prebuffer',
      icloudTier: '200gb',
    })

    const byRecording = parseConfig({
      ...minimal,
      defaults: { recording: 'off' },
    })
    expect(byRecording.success && byRecording.data.defaults).toEqual({
      exposeNewDevices: true,
      quality: 'auto',
      hksv: false,
      recording: 'off',
      icloudTier: '200gb',
    })
  })

  // The remaining `.default()`s in the schema. Each is a value the plugin runs
  // on, and each is invisible to every test that supplies the field explicitly.
  it('applies the top-level defaults for name and devices', () => {
    const result = parseConfig({ platform: 'UniFiProtect', host: '10.0.0.1', apiKey: 'k' })
    expect(result.success && result.data.name).toBe('UniFi Protect')
    expect(result.success && result.data.devices).toEqual({})
    // ...and an explicit value is still taken, not overwritten by the default.
    const named = parseConfig({ ...minimal, name: 'Garage Console' })
    expect(named.success && named.data.name).toBe('Garage Console')
  })

  it('accepts a per-camera quality override', () => {
    const parsed = parseConfig({
      ...minimal,
      devices: {
        cam1: { quality: 'high' },
      },
    })
    expect(parsed.success).toBe(true)
  })

  // Written out explicitly by the settings UI, which saves the default it read
  // rather than omitting it. Zod does NOT re-validate a `.default()` value, so
  // dropping 'auto' from the enum would leave every other test green while
  // rejecting the config of anyone who has ever opened the settings page.
  it('accepts an explicit auto quality, per camera and as the global default', () => {
    expect(parseConfig({
      ...minimal,
      devices: {
        cam1: { quality: 'auto' },
      },
    }).success).toBe(true)
    const parsed = parseConfig({
      ...minimal,
      defaults: { quality: 'auto' },
    })
    expect(parsed.success && settingsFor(parsed.data, 'cam1').quality).toBe('auto')
  })

  it('rejects a nonsense quality', () => {
    const parsed = parseConfig({
      ...minimal,
      devices: {
        cam1: { quality: 'ultra' },
      },
    })
    expect(parsed.success).toBe(false)
  })

  it('defaults the icloud tier to 200gb', () => {
    const parsed = parseConfig({ platform: 'UniFiProtect', host: 'h', apiKey: 'k' })
    expect(parsed.success && parsed.data.defaults.icloudTier).toBe('200gb')
  })

  it('rejects an unknown tier rather than coercing it', () => {
    const parsed = parseConfig({
      platform: 'UniFiProtect',
      host: 'h',
      apiKey: 'k',
      defaults: { icloudTier: '1tb' },
    })
    expect(parsed.success).toBe(false)
  })

  it('accepts the global streaming settings and rejects an out-of-range stream cap', () => {
    const parsed = parseConfig({ ...minimal, maxStreams: 4, ffmpegPath: '/opt/ffmpeg' })
    expect(parsed.success && parsed.data.maxStreams).toBe(4)
    expect(parsed.success && parsed.data.ffmpegPath).toBe('/opt/ffmpeg')
    // A cap of zero would advertise cameras that can never stream; 100 would
    // let HomeKit ask for 100 concurrent HEVC transcodes.
    expect(parseConfig({ ...minimal, maxStreams: 0 }).success).toBe(false)
    expect(parseConfig({ ...minimal, maxStreams: 100 }).success).toBe(false)
    expect(parseConfig({ ...minimal, maxStreams: 2.5 }).success).toBe(false)
  })
})

describe('settingsFor', () => {
  const config = parseConfig({
    ...minimal,
    defaults: {
      exposeNewDevices: true,
      quality: 'low',
      hksv: false,
      icloudTier: '200gb',
    },
    devices: {
      cam1: {
        hksv: true,
        smartDetect: ['person'],
      },
    },
  })
  const data = config.success
    ? config.data
    : (() => {
        throw new Error('config should parse')
      })()

  it('merges device overrides over defaults', () => {
    expect(settingsFor(data, 'cam1')).toMatchObject({
      quality: 'low',
      hksv: true,
      smartDetect: ['person'],
      expose: true,
    })
  })

  it('falls back to exposeNewDevices for an unknown device', () => {
    expect(settingsFor(data, 'unseen')).toMatchObject({ expose: true, quality: 'low', hksv: false })
  })

  it('hides new devices when exposeNewDevices is false', () => {
    const strict = parseConfig({
      ...minimal,
      defaults: { exposeNewDevices: false },
    })
    expect(strict.success && settingsFor(strict.data, 'unseen')).toMatchObject({
      expose: false,
      quality: 'auto',
      hksv: false,
    })
  })

  it('leaves hksv off by default and defaults recording to on-demand', () => {
    expect(settingsFor(data, 'unseen').hksv).toBe(false)
    expect(settingsFor(data, 'unseen').recording).toBe('on-demand')
  })

  it('maps explicit recording modes and legacy hksv overrides consistently', () => {
    const parsed = parseConfig({
      ...minimal,
      defaults: { recording: 'prebuffer' },
      devices: {
        camOff: { recording: 'off' },
        camLegacyFalse: { hksv: false },
        camOnDemand: { recording: 'on-demand' },
      },
    })
    expect(parsed.success).toBe(true)
    if (!parsed.success)
      return
    expect(settingsFor(parsed.data, 'inherited')).toMatchObject({ recording: 'prebuffer', hksv: true })
    expect(settingsFor(parsed.data, 'camOff')).toMatchObject({ recording: 'off', hksv: false })
    expect(settingsFor(parsed.data, 'camLegacyFalse')).toMatchObject({ recording: 'on-demand', hksv: false })
    expect(settingsFor(parsed.data, 'camOnDemand')).toMatchObject({ recording: 'on-demand', hksv: false })
    expect(parseConfig({
      ...minimal,
      devices: {
        bad: { recording: 'always' },
      },
    }).success).toBe(false)
  })

  // Recording audio is legally more restricted than video in many places, and
  // an outdoor camera hears passers-by who have not consented. It must never
  // become true because a camera simply exists in the config.
  it('defaults audio off for a camera that does not ask for it', () => {
    const parsed = parseConfig({
      ...minimal,
      devices: { cam1: {} },
    })
    expect(parsed.success && settingsFor(parsed.data, 'cam1').audio).toBe(false)
    expect(settingsFor(data, 'unseen').audio).toBe(false)
  })

  it('honours a per-camera audio opt-in', () => {
    const parsed = parseConfig({
      ...minimal,
      devices: {
        cam1: { audio: true },
      },
    })
    expect(parsed.success && settingsFor(parsed.data, 'cam1').audio).toBe(true)
    // ...and only for that camera.
    expect(parsed.success && settingsFor(parsed.data, 'cam2').audio).toBe(false)
  })

  it('defaults packageCamera to false for a camera that does not set it', () => {
    const parsed = parseConfig({
      platform: 'UniFiProtect',
      host: 'h',
      apiKey: 'k',
      devices: {
        cam1: { quality: 'high' },
      },
    })
    expect(parsed.success && settingsFor(parsed.data, 'cam1').packageCamera).toBe(false)
  })

  it('accepts an explicit packageCamera opt-in', () => {
    const parsed = parseConfig({
      platform: 'UniFiProtect',
      host: 'h',
      apiKey: 'k',
      devices: {
        cam1: { packageCamera: true },
      },
    })
    expect(parsed.success && settingsFor(parsed.data, 'cam1').packageCamera).toBe(true)
  })

  it('rejects a non-boolean packageCamera', () => {
    const parsed = parseConfig({
      platform: 'UniFiProtect',
      host: 'h',
      apiKey: 'k',
      devices: {
        cam1: { packageCamera: 'yes' },
      },
    })
    expect(parsed.success).toBe(false)
  })
})

describe('storeConsoleCert', () => {
  const write = (contents: unknown) => {
    const path = join(mkdtempSync(join(tmpdir(), 'protect-config-test-')), 'config.json')
    writeFileSync(path, JSON.stringify(contents, null, 4))
    return path
  }
  const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'))

  it('writes the certificate into our block and leaves everything else alone', () => {
    const path = write({
      bridge: { name: 'Homebridge', pin: '031-45-154' },
      platforms: [
        { platform: 'SomeoneElse', host: '10.0.0.1' },
        {
          ...minimal,
          _bridge: { username: 'AA:BB', port: 1234 },
          devices: {
            cam1: { expose: false },
          },
        },
      ],
    })

    storeConsoleCert(path, '10.0.0.1', 'PEM')

    const saved = read(path)
    expect(saved.platforms[1].consoleCert).toBe('PEM')
    // The child bridge's credentials survive — losing them re-pairs every
    // accessory and takes the user's rooms, scenes and automations with it.
    expect(saved.platforms[1]._bridge).toEqual({ username: 'AA:BB', port: 1234 })
    expect(saved.platforms[1].devices).toEqual({
      cam1: { expose: false },
    })
    expect(saved.platforms[0]).toEqual({ platform: 'SomeoneElse', host: '10.0.0.1' })
    expect(saved.bridge).toEqual({ name: 'Homebridge', pin: '031-45-154' })
  })

  it('writes to the block for the matching host when there is more than one', () => {
    const path = write({
      platforms: [
        { ...minimal, host: '10.0.0.2' },
        { ...minimal, host: '10.0.0.1' },
      ],
    })

    storeConsoleCert(path, '10.0.0.1', 'PEM')

    const saved = read(path)
    expect(saved.platforms[0].consoleCert).toBeUndefined()
    expect(saved.platforms[1].consoleCert).toBe('PEM')
  })

  // Better to re-learn the certificate on the next start than to write this
  // console's identity into some other console's block.
  it('refuses rather than guessing when no block matches', () => {
    const path = write({
      platforms: [
        { ...minimal, host: '10.0.0.2' },
        { ...minimal, host: '10.0.0.3' },
      ],
    })

    expect(() => storeConsoleCert(path, '10.0.0.1', 'PEM')).toThrow(/10\.0\.0\.1/)
    expect(read(path).platforms.some((block: { consoleCert?: string }) => block.consoleCert)).toBe(false)
  })

  // A crash mid-write must never leave a truncated config.json: Homebridge
  // cannot start without it.
  it('replaces config.json atomically, keeping its mode and leaving no temp file', () => {
    const path = write({
      platforms: [minimal],
    })
    chmodSync(path, 0o666)
    const before = statSync(path)

    storeConsoleCert(path, '10.0.0.1', 'PEM')

    const after = statSync(path)
    // A new inode: the file was renamed over, not rewritten in place.
    expect(after.ino).not.toBe(before.ino)
    expect(after.mode & 0o777).toBe(0o666)
    expect(readdirSync(dirname(path))).toEqual(['config.json'])
    expect(read(path).platforms[0].consoleCert).toBe('PEM')
  })

  // Docker and NAS setups often symlink config.json to a mounted volume. The
  // rename must replace the file the link points at, never the link itself.
  it('updates the target of a symlinked config.json and keeps the link', () => {
    const root = mkdtempSync(join(tmpdir(), 'protect-config-link-'))
    mkdirSync(join(root, 'volume'))
    const target = join(root, 'volume', 'config.json')
    writeFileSync(target, JSON.stringify({
      platforms: [minimal],
    }))
    const link = join(root, 'config.json')
    symlinkSync(target, link)

    storeConsoleCert(link, '10.0.0.1', 'PEM')

    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(read(target).platforms[0].consoleCert).toBe('PEM')
    expect(readdirSync(join(root, 'volume'))).toEqual(['config.json'])
  })

  // A 0640 config.json with a private group must not become readable by the
  // process's own group: the replacement takes the original owner and group
  // before it gets the original mode or any data.
  it('gives the replacement the original owner and group', () => {
    const path = write({
      platforms: [minimal],
    })
    const { uid, gid } = statSync(path)
    fsFaults.chowns.length = 0

    storeConsoleCert(path, '10.0.0.1', 'PEM')

    expect(fsFaults.chowns).toEqual([
      [uid, gid],
    ])
    expect(statSync(path).uid).toBe(uid)
    expect(statSync(path).gid).toBe(gid)
  })

  it('leaves the original untouched when its owner and group cannot be kept', () => {
    const path = write({
      platforms: [minimal],
    })
    const original = readFileSync(path, 'utf8')

    fsFaults.failChown = true
    try {
      expect(() => storeConsoleCert(path, '10.0.0.1', 'PEM')).toThrow(/EPERM/)
    }
    finally {
      fsFaults.failChown = false
    }

    expect(readFileSync(path, 'utf8')).toBe(original)
    expect(readdirSync(dirname(path))).toEqual(['config.json'])
  })

  it('leaves the original untouched and cleans up when the replace fails', () => {
    const path = write({
      platforms: [minimal],
    })
    const original = readFileSync(path, 'utf8')

    fsFaults.failRename = true
    try {
      expect(() => storeConsoleCert(path, '10.0.0.1', 'PEM')).toThrow(/rename failed/)
    }
    finally {
      fsFaults.failRename = false
    }

    expect(readFileSync(path, 'utf8')).toBe(original)
    expect(readdirSync(dirname(path))).toEqual(['config.json'])
  })

  it('throws when platforms is missing and falls back to a sole UniFiProtect block when host differs', () => {
    const missingPlatforms = write({
      bridge: { name: 'Homebridge' },
    })
    expect(() => storeConsoleCert(missingPlatforms, '10.0.0.1', 'PEM')).toThrow(/no UniFiProtect platform block/)

    const soleBlock = write({
      platforms: [
        { ...minimal, host: '10.0.0.2' },
      ],
    })
    storeConsoleCert(soleBlock, '10.0.0.1', 'PEM-SOLE')
    expect(read(soleBlock).platforms[0].consoleCert).toBe('PEM-SOLE')
  })
})

describe('config.schema.json and custom UI contract', () => {
  it('declares accurate Homebridge custom UI metadata and password-masked apiKey', () => {
    const schema = JSON.parse(
      readFileSync(new URL('../config.schema.json', import.meta.url), 'utf8'),
    ) as {
      pluginAlias: string
      pluginType: string
      singular: boolean
      customUi: boolean
      customUiPath: string
      schema: {
        properties: {
          apiKey: { type: string, format?: string, required?: boolean }
          maxStreams: { minimum?: number, maximum?: number }
        }
      }
    }

    expect(schema.pluginAlias).toBe(PLATFORM_NAME)
    expect(schema.pluginType).toBe('platform')
    expect(schema.singular).toBe(true)
    expect(schema.customUi).toBe(true)
    expect(schema.customUiPath).toBe('./homebridge-ui')
    expect(schema.schema.properties.apiKey.format).toBe('password')
    expect(schema.schema.properties.maxStreams.minimum).toBe(MAX_STREAMS_RANGE.min)
    expect(schema.schema.properties.maxStreams.maximum).toBe(MAX_STREAMS_RANGE.max)
  })

  it('keeps homebridge-ui/public/index.html free of document wrapper tags', () => {
    const html = readFileSync(new URL('../homebridge-ui/public/index.html', import.meta.url), 'utf8')
    expect(html).not.toMatch(/<(?:html|head|body)\b/i)
  })
})
