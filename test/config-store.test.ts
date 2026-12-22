import type { PluginConfig } from '@homebridge/plugin-ui-utils/ui.interface'
import { MockHomebridgePluginUi } from '@homebridge/plugin-ui-utils/ui.mock'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setDeviceSetting, setGlobalSetting } from '../homebridge-ui/public/config-ops.js'
import { createConfigStore, SAVE_DEBOUNCE_MS } from '../homebridge-ui/public/config-store.js'

class RecordingHomebridgeUi extends MockHomebridgePluginUi {
  updates: PluginConfig[] = []
  saves = 0
  rejectUpdate: () => string | undefined = () => undefined
  rejectSave: () => string | undefined = () => undefined
  holdUpdate: () => Promise<void> | undefined = () => undefined

  override async updatePluginConfig(pluginConfig: PluginConfig[]): Promise<PluginConfig[]> {
    await this.holdUpdate()
    const failure = this.rejectUpdate()
    if (failure)
      throw new Error(failure)
    this.updates.push(structuredClone(pluginConfig[0] ?? {}))
    return super.updatePluginConfig(pluginConfig)
  }

  override async savePluginConfig(): Promise<void> {
    const failure = this.rejectSave()
    if (failure)
      throw new Error(failure)
    this.saves++
    return super.savePluginConfig()
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('configStore', () => {
  it('uses a one-second save delay for disk writes', () => {
    expect(SAVE_DEBOUNCE_MS).toBe(1000)
  })

  it('normalizes the initial config while preserving unknown fields such as _bridge and consoleCert', () => {
    const ui = new RecordingHomebridgeUi()
    const bridge = { username: '0E:11:22:33:44:55', port: 51234, pin: '031-45-154' }
    const store = createConfigStore(ui, {
      platform: 'UniFiProtect',
      host: '10.0.0.1',
      apiKey: 'k',
      consoleCert: 'PEM',
      _bridge: bridge,
    })

    expect(store.get()).toMatchObject({
      platform: 'UniFiProtect',
      name: 'UniFi Protect',
      host: '10.0.0.1',
      apiKey: 'k',
      consoleCert: 'PEM',
      _bridge: bridge,
      devices: {},
      discoveredDevices: [],
    })
    expect(store.saved()).toEqual(store.get())
  })

  it('persists mutations immediately to updatePluginConfig and notifies subscribers', async () => {
    const ui = new RecordingHomebridgeUi()
    const store = createConfigStore(ui, { platform: 'UniFiProtect', host: '10.0.0.1', apiKey: 'k' })
    const notifications: { maxStreams: unknown, rolledBack: boolean }[] = []
    store.subscribe((config, meta) => {
      notifications.push({ maxStreams: config.maxStreams, rolledBack: meta.rolledBack })
    })

    const ok = await store.update(c => setGlobalSetting(c, 'maxStreams', 4))

    expect(ok).toBe(true)
    expect(store.get().maxStreams).toBe(4)
    expect(store.saved().maxStreams).toBe(4)
    expect(ui.updates).toHaveLength(1)
    expect(ui.updates[0]?.maxStreams).toBe(4)
    expect(notifications).toEqual([
      { maxStreams: 4, rolledBack: false },
    ])
  })

  it('collapses a burst of updates into one delayed savePluginConfig and resets the save delay on each write', async () => {
    vi.useFakeTimers()
    const ui = new RecordingHomebridgeUi()
    const store = createConfigStore(ui, { platform: 'UniFiProtect', host: '10.0.0.1', apiKey: 'k' })

    await store.update(c => setGlobalSetting(c, 'maxStreams', 2))
    vi.advanceTimersByTime(500)
    await store.update(c => setGlobalSetting(c, 'maxStreams', 4))
    vi.advanceTimersByTime(500)
    // Still short of 1000 ms since the second write.
    expect(ui.saves).toBe(0)

    vi.advanceTimersByTime(500)
    expect(ui.saves).toBe(1)

    // Subsequent edits restart the save delay normally.
    await store.update(c => setGlobalSetting(c, 'maxStreams', 6))
    vi.advanceTimersByTime(1000)
    expect(ui.saves).toBe(2)
  })

  it('flushes a pending disk write immediately without firing twice and is a no-op when clean', async () => {
    vi.useFakeTimers()
    const ui = new RecordingHomebridgeUi()
    const store = createConfigStore(ui, { platform: 'UniFiProtect', host: '10.0.0.1', apiKey: 'k' })

    // No-op before any write.
    store.flush()
    expect(ui.saves).toBe(0)

    await store.update(c => setGlobalSetting(c, 'ffmpegPath', '/usr/bin/ffmpeg'))
    expect(ui.saves).toBe(0)

    store.flush()
    expect(ui.saves).toBe(1)

    // Timer must be cancelled so advancing time does not double-save.
    vi.advanceTimersByTime(5000)
    expect(ui.saves).toBe(1)

    // No-op after flush.
    store.flush()
    expect(ui.saves).toBe(1)
  })

  it('rolls back state, notifies subscribers with rolledBack=true, skips disk save, and reports update errors', async () => {
    vi.useFakeTimers()
    const ui = new RecordingHomebridgeUi()
    ui.rejectUpdate = () => 'disk full'
    const errors: { message: string, phase: string }[] = []
    const store = createConfigStore(ui, { platform: 'UniFiProtect', host: '10.0.0.1', apiKey: 'k' }, {
      onError: (message, phase) => errors.push({ message, phase }),
    })
    const seen: { maxStreams: unknown, rolledBack: boolean }[] = []
    store.subscribe((config, meta) => {
      seen.push({ maxStreams: config.maxStreams, rolledBack: meta.rolledBack })
    })

    const ok = await store.update(c => setGlobalSetting(c, 'maxStreams', 4))

    expect(ok).toBe(false)
    expect(store.get().maxStreams).toBeUndefined()
    expect(store.saved().maxStreams).toBeUndefined()
    expect(seen).toEqual([
      { maxStreams: undefined, rolledBack: true },
    ])
    expect(errors).toEqual([
      { message: 'Could not save config.json: disk full', phase: 'update' },
    ])

    // Rejected update must NOT schedule savePluginConfig.
    vi.advanceTimersByTime(5000)
    store.flush()
    expect(ui.saves).toBe(0)
  })

  it('serializes concurrent mutations so a rejected second write never corrupts saved state', async () => {
    const ui = new RecordingHomebridgeUi()
    const gates: (() => void)[] = []
    let attempt = 0
    ui.holdUpdate = () => new Promise<void>(resolve => gates.push(resolve))
    ui.rejectUpdate = () => (++attempt === 2
      ? 'disk full'
      : undefined)

    const store = createConfigStore(ui, { platform: 'UniFiProtect', host: '10.0.0.1', apiKey: 'k' })

    const first = store.update(c => setGlobalSetting(c, 'maxStreams', 4))
    const second = store.update(c => setGlobalSetting(c, 'ffmpegPath', '/usr/bin/ffmpeg'))

    // Serialized: only the first mutation is in flight until it settles.
    await Promise.resolve()
    expect(gates).toHaveLength(1)

    gates[0]?.()
    expect(await first).toBe(true)

    // Now the second mutation enters updatePluginConfig.
    await Promise.resolve()
    expect(gates).toHaveLength(2)

    gates[1]?.()
    expect(await second).toBe(false)

    expect(store.get()).toMatchObject({ maxStreams: 4 })
    expect(store.get()).not.toHaveProperty('ffmpegPath')
    expect(store.saved()).toMatchObject({ maxStreams: 4 })
    expect(store.saved()).not.toHaveProperty('ffmpegPath')
  })

  it('serializes concurrent mutations so a succeeding second write never smuggles a rejected first write', async () => {
    const ui = new RecordingHomebridgeUi()
    const gates: (() => void)[] = []
    let attempt = 0
    ui.holdUpdate = () => new Promise<void>(resolve => gates.push(resolve))
    ui.rejectUpdate = () => (++attempt === 1
      ? 'temporary error'
      : undefined)

    const store = createConfigStore(ui, { platform: 'UniFiProtect', host: '10.0.0.1', apiKey: 'k' })

    const first = store.update(c => setDeviceSetting(c, 'cam1', 'hksv', true))
    const second = store.update(c => setDeviceSetting(c, 'cam1', 'expose', false))

    await Promise.resolve()
    expect(gates).toHaveLength(1)
    gates[0]?.()
    expect(await first).toBe(false)

    await Promise.resolve()
    expect(gates).toHaveLength(2)
    gates[1]?.()
    expect(await second).toBe(true)

    expect(store.saved().devices).toEqual({
      cam1: { expose: false },
    })
    expect(ui.updates.at(-1)?.devices).toEqual({
      cam1: { expose: false },
    })
  })

  it('reports a plain disk-mismatch error when delayed savePluginConfig rejects', async () => {
    const ui = new RecordingHomebridgeUi()
    ui.rejectSave = () => 'read-only file system'
    const errors: { message: string, phase: string }[] = []
    const store = createConfigStore(ui, { platform: 'UniFiProtect', host: '10.0.0.1', apiKey: 'k' }, {
      onError: (message, phase) => errors.push({ message, phase }),
    })

    expect(await store.update(c => setGlobalSetting(c, 'ffmpegPath', '/usr/bin/ffmpeg'))).toBe(true)
    expect(errors).toEqual([])

    store.flush()
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(errors).toHaveLength(1)
    expect(errors[0]?.phase).toBe('save')
    expect(errors[0]?.message).toContain('read-only file system')
    expect(errors[0]?.message).toContain('not saved')
  })

  it('unsubscribes listeners cleanly', async () => {
    const ui = new RecordingHomebridgeUi()
    const store = createConfigStore(ui, { platform: 'UniFiProtect', host: '10.0.0.1', apiKey: 'k' })
    let calls = 0
    const unsubscribe = store.subscribe(() => {
      calls++
    })

    await store.update(c => setGlobalSetting(c, 'maxStreams', 2))
    expect(calls).toBe(1)

    unsubscribe()
    await store.update(c => setGlobalSetting(c, 'maxStreams', 4))
    expect(calls).toBe(1)
  })
})
