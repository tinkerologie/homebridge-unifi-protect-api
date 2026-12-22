// The settings page's behaviour. Nothing here reaches for a global: `doc`,
// `homebridge` and `win` all arrive as arguments, so tests drive the whole
// page with fakes. Configuration persistence, serialization, debouncing, and
// rollback are owned by `createConfigStore` in `./config-store.js`.
//
// index.html keeps the markup plus a two-line bootstrap that calls `startUi`
// with the real globals.

import { awayViewWarning, cameraToggles, clearDeviceSetting, defaultFor, effectiveRecordingMode, HKSV_LABEL, isOverridden, NEEDS_RESTART, parseIcloudTier, parseMaxStreams, parseRecordingMode, setDeviceSetting, setDiscoveredDevices, setGlobalSetting, tierWarning } from './config-ops.js'
import { createConfigStore } from './config-store.js'
import { renderBadge, renderDetail, renderDeviceList, renderQualitySelect, renderRecordingSelect, renderTabs, renderToggle } from './ui-render.js'

/**
 * Adds `id` to a control's accessible DESCRIPTION, once. Everything the page
 * appends beside a control rather than inside its `<label>` - the restart
 * marker, the default/overridden badge - stays out of the accessible NAME by
 * design, and is linked through `aria-describedby` so screen readers announce
 * it. Idempotent, because badges rebuild in place with the same id.
 */
function describe(control, id) {
  const ids = (control.getAttribute('aria-describedby') ?? '').split(' ').filter(Boolean)
  if (!ids.includes(id))
    ids.push(id)
  control.setAttribute('aria-describedby', ids.join(' '))
}

/**
 * Wires the whole settings page.
 *
 * @param doc The document holding index.html's markup.
 * @param homebridge The plugin-ui-utils runtime the parent frame injects.
 * @param win Where `pagehide` is heard - the real window by default.
 */
export async function startUi(doc, homebridge, win = globalThis) {
  // Called as a method on `homebridge` (never detached) so the runtime keeps
  // its `this` binding.
  const onLayoutChange = () => homebridge.fixScrollHeight?.()

  // Build the tab shell, then move each pane's static markup into the empty
  // pane element renderTabs created for it.
  const { tablist, panes } = renderTabs(doc, [
    'Connection',
    'Defaults',
    'Devices',
    'Help',
  ], { onLayoutChange })
  const [connectionPane, defaultsPane, devicesPane, helpPane] = panes
  const tabRoot = doc.getElementById('tab-root')
  tabRoot.before(tablist, ...panes)
  tabRoot.remove()
  connectionPane.append(doc.getElementById('connection-pane'))
  defaultsPane.append(doc.getElementById('defaults-pane'))
  devicesPane.append(doc.getElementById('devices-pane'))
  helpPane.append(doc.getElementById('help-pane'))

  const statusEl = doc.getElementById('status')
  const trustEl = doc.getElementById('trust')
  const deviceListEl = doc.getElementById('device-list')
  const deviceFilterEl = doc.getElementById('device-filter')
  const deviceDetailEl = doc.getElementById('device-detail')
  const hostEl = doc.getElementById('host')
  const keyEl = doc.getElementById('apiKey')

  /**
   * Transient outcomes go to Homebridge's own toast AND stay in the `aria-live`
   * status line so screen-reader users can revisit them. `toast` methods are
   * always called as methods on `homebridge.toast` to preserve `this`.
   */
  const report = (text, ok) => {
    statusEl.textContent = text
    if (ok)
      homebridge.toast.success(text)
    else
      homebridge.toast.error(text)
  }

  const store = createConfigStore(homebridge, (await homebridge.getPluginConfig())[0], {
    onError: message => report(message, false),
  })

  // Flush any pending debounced disk write before the modal or page unloads.
  doc.addEventListener('visibilitychange', () => {
    if (doc.visibilityState === 'hidden')
      store.flush()
  })
  win.addEventListener('pagehide', () => store.flush())

  /** What the trust panel says while the pinned certificate is the current one. */
  const PINNED_NOTICE = 'This console\'s certificate is trusted and pinned. Press Test Connection to verify it still matches.'

  /**
   * Every line here is built with DOM APIs and lands as `textContent`.
   * Fingerprints and hostnames come from whatever answered on the network -
   * treat them as attacker-controlled and NEVER interpolate them into markup.
   */
  function renderTrust(lines, { warn = false, retrust = null } = {}) {
    trustEl.replaceChildren()
    if (lines.length === 0)
      return
    const card = doc.createElement('div')
    card.className = warn ? 'card card-body mb-2 border-danger' : 'card card-body mb-2 text-body-secondary small'
    for (const line of lines) {
      const p = doc.createElement('div')
      if (line.fingerprint)
        p.className = 'font-monospace small text-break'
      p.textContent = line.text
      card.append(p)
    }
    if (retrust) {
      const button = doc.createElement('button')
      button.className = 'btn btn-danger'
      button.type = 'button'
      button.textContent = 'Trust this certificate'
      button.addEventListener('click', async () => {
        if (await store.update(current => ({ ...current, consoleCert: retrust }))) {
          renderTrust([
            { text: 'The new certificate is now trusted. Restart Homebridge, then press Test Connection.' },
          ])
        }
      })
      card.append(button)
    }
    trustEl.append(card)
  }

  // Puts the whole Connection tab back on what `config` holds.
  const syncConnection = (config) => {
    hostEl.value = config.host
    keyEl.value = config.apiKey
    renderTrust(config.consoleCert
      ? [
          { text: PINNED_NOTICE },
        ]
      : [])
  }
  syncConnection(store.get())

  // All discovered devices, kept around so the tier warning counts recording
  // accessories host-wide.
  let allDevices = []
  let unsubscribeDetail = () => {}

  const settingOf = (config, id, key, fallback) => config.devices[id]?.[key] ?? fallback

  // Host-wide settings.
  const maxStreamsEl = doc.getElementById('maxStreams')
  const ffmpegPathEl = doc.getElementById('ffmpegPath')
  const syncMaxStreams = (config) => {
    maxStreamsEl.value = config.maxStreams ?? ''
  }
  const syncFfmpegPath = (config) => {
    ffmpegPathEl.value = config.ffmpegPath ?? ''
  }
  syncMaxStreams(store.get())
  syncFfmpegPath(store.get())
  store.subscribe((config) => {
    syncMaxStreams(config)
    syncFfmpegPath(config)
  })

  maxStreamsEl.addEventListener('change', async () => {
    const value = parseMaxStreams(maxStreamsEl.value)
    await store.update(current => setGlobalSetting(current, 'maxStreams', value))
  })

  ffmpegPathEl.addEventListener('change', async () => {
    const value = ffmpegPathEl.value.trim()
    await store.update(current => setGlobalSetting(current, 'ffmpegPath', value))
  })

  // Global per-camera defaults.
  const setDefault = (key, value) => store.update(current => ({
    ...current,
    defaults: { ...current.defaults, [key]: value },
  }))

  const icloudTierEl = doc.getElementById('icloudTier')
  const syncIcloudTier = (config) => {
    icloudTierEl.value = parseIcloudTier(config.defaults.icloudTier)
  }
  syncIcloudTier(store.get())
  store.subscribe(syncIcloudTier)
  icloudTierEl.addEventListener('change', () => setDefault('icloudTier', parseIcloudTier(icloudTierEl.value)))

  const defaultsControlsEl = doc.getElementById('defaults-controls')

  const defaultToggle = (key, defaultsKey, label) => {
    const { wrap, input } = renderToggle(doc, `defaults-${defaultsKey}`, label, NEEDS_RESTART.has(key))
    const sync = (config) => {
      input.checked = Boolean(config.defaults[defaultsKey])
    }
    sync(store.get())
    store.subscribe(sync)
    input.addEventListener('change', () => setDefault(defaultsKey, input.checked))
    defaultsControlsEl.append(wrap)
  }

  defaultToggle('expose', 'exposeNewDevices', 'Expose new devices in HomeKit')

  {
    const { wrap, select } = renderRecordingSelect(doc, { id: 'defaults' }, defaultFor(store.get(), 'recording'), NEEDS_RESTART.has('recording'))
    const awayWarningEl = doc.createElement('div')
    awayWarningEl.className = 'alert alert-warning small mb-2'
    awayWarningEl.setAttribute('role', 'status')
    const sync = (config) => {
      const mode = defaultFor(config, 'recording')
      select.value = mode
      const message = awayViewWarning(mode)
      awayWarningEl.textContent = message ?? ''
      awayWarningEl.style.display = message ? '' : 'none'
    }
    sync(store.get())
    store.subscribe(sync)
    select.addEventListener('change', () => {
      const mode = parseRecordingMode(select.value)
      return store.update(current => ({
        ...current,
        defaults: {
          ...current.defaults,
          recording: mode,
          hksv: mode === 'prebuffer',
        },
      }))
    })
    defaultsControlsEl.append(wrap, awayWarningEl)
  }

  {
    const { wrap, select } = renderQualitySelect(doc, { id: 'defaults' }, store.get().defaults.quality)
    const sync = (config) => {
      select.value = config.defaults.quality
    }
    store.subscribe(sync)
    select.addEventListener('change', () => setDefault('quality', select.value))
    defaultsControlsEl.append(wrap)
  }

  /**
   * Renders one device's settings into the detail pane and subscribes its
   * controls, badges, and tier warning to `store` until another device replaces
   * the pane.
   */
  function showDetail(device) {
    unsubscribeDetail()
    const detailUnsubs = []
    unsubscribeDetail = () => {
      for (const unsub of detailUnsubs)
        unsub()
      detailUnsubs.length = 0
    }

    const { bodies, mount } = renderDetail(doc, device, { onLayoutChange })

    const attachBadge = (control, wrap, key, label) => {
      let current
      const refresh = (config) => {
        current?.badge.remove()
        current?.reset?.remove()
        current = renderBadge(doc, isOverridden(config, device.id, key), async () => {
          await store.update(c => clearDeviceSetting(c, device.id, key))
        }, label)
        current.badge.id = `${control.id}-state`
        wrap.append(current.badge)
        if (current.reset)
          wrap.append(current.reset)
        describe(control, current.badge.id)
      }
      refresh(store.get())
      detailUnsubs.push(store.subscribe(refresh))
    }

    const toggle = (body, key, label) => {
      const { wrap, input } = renderToggle(doc, `${device.id}-${key}`, label, NEEDS_RESTART.has(key))
      const sync = (config) => {
        input.checked = Boolean(settingOf(config, device.id, key, defaultFor(config, key)))
      }
      sync(store.get())
      detailUnsubs.push(store.subscribe(sync))
      attachBadge(input, wrap, key, label)
      input.addEventListener('change', async () => {
        const checked = input.checked
        await store.update(c => setDeviceSetting(c, device.id, key, checked))
      })
      body.append(wrap)
    }

    toggle(bodies.General, 'expose', 'Expose in HomeKit')

    if (device.type === 'camera') {
      const initialQuality = settingOf(store.get(), device.id, 'quality', defaultFor(store.get(), 'quality'))
      const { wrap, select } = renderQualitySelect(doc, device, initialQuality)
      const syncQuality = (config) => {
        select.value = settingOf(config, device.id, 'quality', defaultFor(config, 'quality'))
      }
      detailUnsubs.push(store.subscribe(syncQuality))
      attachBadge(select, wrap, 'quality', 'Live view quality')
      select.addEventListener('change', async () => {
        const value = select.value
        await store.update(c => setDeviceSetting(c, device.id, 'quality', value))
      })
      bodies['Live view'].append(wrap)

      const tierWarningEl = doc.createElement('div')
      tierWarningEl.className = 'alert alert-warning small mb-2'
      tierWarningEl.setAttribute('role', 'status')
      const syncTierWarning = (config) => {
        const message = tierWarning(config, allDevices)
        tierWarningEl.textContent = message ?? ''
        tierWarningEl.style.display = message ? '' : 'none'
      }
      syncTierWarning(store.get())
      detailUnsubs.push(store.subscribe(syncTierWarning))
      bodies.Recording.append(tierWarningEl)

      const awayWarningEl = doc.createElement('div')
      awayWarningEl.className = 'alert alert-warning small mb-2'
      awayWarningEl.setAttribute('role', 'status')
      const initialRecording = effectiveRecordingMode(store.get(), device.id)
      const { wrap: recordingWrap, select: recordingSelect } = renderRecordingSelect(
        doc,
        device,
        initialRecording,
        NEEDS_RESTART.has('recording'),
      )
      const syncRecording = (config) => {
        const mode = effectiveRecordingMode(config, device.id)
        recordingSelect.value = mode
        const message = awayViewWarning(mode)
        awayWarningEl.textContent = message ?? ''
        awayWarningEl.style.display = message ? '' : 'none'
      }
      syncRecording(store.get())
      detailUnsubs.push(store.subscribe(syncRecording))
      attachBadge(recordingSelect, recordingWrap, 'recording', HKSV_LABEL)
      recordingSelect.addEventListener('change', async () => {
        const mode = parseRecordingMode(recordingSelect.value)
        await store.update(c => setDeviceSetting(c, device.id, 'recording', mode))
      })
      bodies.Recording.append(awayWarningEl, recordingWrap)

      for (const { key, label, section } of cameraToggles(device))
        toggle(bodies[section ?? 'Live view'], key, label)
    }

    mount(deviceDetailEl)
  }

  function render(devices) {
    allDevices = devices
    unsubscribeDetail()
    unsubscribeDetail = () => {}
    deviceDetailEl.textContent = 'Select a device from the list.'
    const { list, filter } = renderDeviceList(doc, devices, (id) => {
      const device = devices.find(d => d.id === id)
      if (device)
        showDetail(device)
    })
    deviceListEl.replaceChildren(list)
    deviceFilterEl.value = ''
    deviceFilterEl.oninput = () => filter(deviceFilterEl.value)
  }

  const cachedDevices = store.get().discoveredDevices
  if (Array.isArray(cachedDevices) && cachedDevices.length > 0)
    render(cachedDevices)

  const testEl = doc.getElementById('test')

  const runConnectionTest = async () => {
    statusEl.textContent = 'Checking the console\'s certificate…'
    const host = hostEl.value.trim()
    const apiKey = keyEl.value.trim()
    let consoleCert = store.get().consoleCert

    // Certificate first, credential second: nothing below sends the API key
    // until the certificate on the wire is the one this install trusts.
    let cert
    try {
      cert = await homebridge.request('/console-cert', { host, consoleCert })
    }
    catch (error) {
      report(error.message, false)
      return
    }

    if (cert.matches === false) {
      report('Refused to connect - the console\'s certificate changed. The API key was not sent.', false)
      renderTrust([
        { text: `The certificate presented by ${host} does not match the one this plugin trusts, so the connection was refused before the API key was sent.` },
        { text: `Trusted: ${cert.trustedFingerprint}`, fingerprint: true },
        { text: `Presented: ${cert.fingerprint}`, fingerprint: true },
        { text: 'If you know why it changed - the console was reinstalled, reset, or its certificate regenerated - trust the new one below. If you do not, treat this as an interception attempt and do not trust it.' },
      ], { warn: true, retrust: cert.pem })
      return
    }

    if (cert.matches === null) {
      consoleCert = cert.pem
      renderTrust([
        { text: `Now trusting this console's certificate. Compare it with the fingerprint your console shows if you want to be certain - every later connection is pinned to it.` },
        { text: `SHA-256: ${cert.fingerprint}`, fingerprint: true },
      ])
    }

    statusEl.textContent = 'Connecting…'
    const credentials = { host, apiKey, consoleCert }
    try {
      const info = await homebridge.request('/test-connection', credentials)
      const persisted = await store.update(current => ({
        ...current,
        host,
        apiKey,
        ...(consoleCert
          ? { consoleCert }
          : {}),
      }))
      if (!persisted) {
        syncConnection(store.get())
        return
      }
      report(`Connected — ${info.consoleName}, Protect ${info.version}`, true)
      const { devices } = await homebridge.request('/discover', credentials)
      render(devices)
      await store.update(current => setDiscoveredDevices(current, devices))
    }
    catch (error) {
      report(error.message, false)
    }
  }

  testEl.addEventListener('click', async () => {
    if (testEl.disabled)
      return
    testEl.disabled = true
    try {
      await runConnectionTest()
    }
    finally {
      testEl.disabled = false
    }
  })
}
