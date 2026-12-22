// Ambient types for the plain-JS homebridge-ui/ files imported by tests.
// Uses `@homebridge/plugin-ui-utils/ui.interface` for the Homebridge UI runtime
// rather than maintaining a parallel hand-written runtime interface.
//
// Must remain a global script (no top-level import/export) so `declare module`
// blocks declare ambient modules rather than module augmentations.

interface UiElement {
  tagName: string
  id: string
  value: string
  type: string
  checked: boolean
  selected: boolean
  textContent: string
  className: string
  style: { display: string }
  attributes: Record<string, string>
  dataset: Record<string, string>
  tabIndex: number
  setAttribute: (name: string, value: string) => void
  getAttribute: (name: string) => string | null
  addEventListener: (type: 'click' | 'keydown' | 'change', handler: (event: { key?: string }) => void) => void
  focus: () => void
}

interface UiDocument {
  createElement: (tag: string) => UiElement
}

declare module '*/homebridge-ui/server.js' {
  export interface HttpDependencies {
    fetchImpl?: (url: string, init?: { headers?: Record<string, string>, consoleCert?: string, timeoutMs?: number }) => Promise<Response>
    readCert?: (host: string) => Promise<{ pem: string, fingerprint: string }>
    timeoutMs?: number
  }
  export interface ConsoleCredentials {
    host: string
    apiKey: string
    consoleCert: string
  }
  export interface ConsoleCertResult {
    pem: string
    fingerprint: string
    trustedFingerprint: string | null
    matches: boolean | null
  }
  export function consoleCertRequest(
    payload?: { host?: string, consoleCert?: string },
    deps?: HttpDependencies,
  ): Promise<ConsoleCertResult>
  export interface TestConnectionResult {
    version: string
    consoleName: string
  }
  export interface DiscoveredDevice {
    id: string
    name: string
    type: string
    hasSpeaker: boolean
    hasMic: boolean
    hasLedStatus: boolean
    hasPackageCamera: boolean
    smartDetectTypes: string[]
  }
  export function testConnectionRequest(
    payload?: Partial<ConsoleCredentials>,
    deps?: HttpDependencies,
  ): Promise<TestConnectionResult>
  export function discoverRequest(
    payload?: Partial<ConsoleCredentials>,
    deps?: HttpDependencies,
  ): Promise<{ devices: DiscoveredDevice[] }>
}

declare module '*/homebridge-ui/public/config-ops.js' {
  export type IcloudTier = '50gb' | '200gb' | '2tb'
  export type RecordingMode = 'on-demand' | 'prebuffer' | 'off'

  export interface Defaults {
    exposeNewDevices: boolean
    quality: string
    hksv: boolean
    recording: RecordingMode
    icloudTier: IcloudTier
  }

  export interface DeviceOverride {
    [key: string]: unknown
  }

  export interface ConfigShape {
    platform: string
    name: string
    host: string
    apiKey: string
    defaults: Defaults
    devices: Record<string, DeviceOverride>
    discoveredDevices: unknown[]
    [key: string]: unknown
  }

  export const DEFAULTS: Defaults
  export const RECORDING_OPTIONS: [RecordingMode, string][]
  export function parseRecordingMode(raw: unknown): RecordingMode
  export function effectiveRecordingMode(config: ConfigShape, deviceId: string): RecordingMode
  export function awayViewWarning(mode: RecordingMode): string | undefined
  export const RECORDING_LIMITS: Record<IcloudTier, number>
  export const TIER_LABELS: Record<IcloudTier, string>
  export function ensureConfig(raw?: Partial<ConfigShape> | null): ConfigShape
  export function parseIcloudTier(raw: unknown): IcloudTier
  export function setDeviceSetting(
    config: ConfigShape,
    deviceId: string,
    key: string,
    value: unknown,
  ): ConfigShape

  export const MAX_STREAMS_RANGE: { min: number, max: number }
  export function parseMaxStreams(raw: unknown): number | undefined
  export function setGlobalSetting(config: ConfigShape, key: string, value: unknown): ConfigShape

  export const AUDIO_LABEL: string
  export const TALKBACK_LABEL: string
  export const HKSV_LABEL: string
  export const QUALITY_OPTIONS: [string, string][]
  export const PACKAGE_LABEL: string
  export function shouldOfferPackageCamera(device: { type?: string, hasPackageCamera?: boolean }): boolean
  export const NEEDS_RESTART: ReadonlySet<string>

  export interface RecordingDevice {
    id: string
    type: string
    hasPackageCamera?: boolean
  }
  export function recordingCount(config: ConfigShape, devices: RecordingDevice[]): number
  export function tierWarning(config: ConfigShape, devices: RecordingDevice[]): string | undefined

  export function defaultFor(config: ConfigShape, key: string): unknown
  export function isOverridden(config: ConfigShape, deviceId: string, key: string): boolean
  export function clearDeviceSetting(config: ConfigShape, deviceId: string, key: string): ConfigShape
  export function setDiscoveredDevices(config: ConfigShape, devices: unknown[]): ConfigShape
  export function cameraToggles(
    device: { type?: string, hasMic?: boolean, hasSpeaker?: boolean, hasPackageCamera?: boolean },
  ): { key: string, label: string, section: 'Live view' | 'Recording' }[]
}

declare module '*/homebridge-ui/public/config-store.js' {
  export const SAVE_DEBOUNCE_MS: number

  export type ConfigStoreRuntime = Pick<
    import('@homebridge/plugin-ui-utils/ui.interface').IHomebridgePluginUi,
    'updatePluginConfig' | 'savePluginConfig'
  >

  export interface ConfigStoreOptions {
    debounceMs?: number
    onError?: (message: string, phase: 'update' | 'save', error: unknown) => void
  }

  export interface ConfigStoreNotificationMeta {
    rolledBack: boolean
  }

  export type ConfigShape = import('*/homebridge-ui/public/config-ops.js').ConfigShape

  export interface ConfigStore {
    get: () => ConfigShape
    saved: () => ConfigShape
    update: (updater: (current: ConfigShape) => ConfigShape) => Promise<boolean>
    flush: () => void
    subscribe: (listener: (config: ConfigShape, meta: ConfigStoreNotificationMeta) => void) => () => void
  }

  export function createConfigStore(
    homebridge: ConfigStoreRuntime,
    initialConfig?: Partial<ConfigShape> | null,
    options?: ConfigStoreOptions,
  ): ConfigStore
}

declare module '*/homebridge-ui/public/app.js' {
  export interface UiPageDocument extends UiDocument {
    getElementById: (id: string) => UiElement
    addEventListener: (type: string, handler: () => void) => void
    visibilityState: string
  }

  export function startUi(
    doc: UiPageDocument,
    homebridge: import('@homebridge/plugin-ui-utils/ui.interface').IHomebridgePluginUi,
    win?: { addEventListener: (type: string, handler: () => void) => void },
  ): Promise<void>
}

declare module '*/homebridge-ui/public/ui-render.js' {
  export type MinimalDomElement = UiElement
  export type MinimalDocument = UiDocument

  export function renderTabs(
    doc: MinimalDocument,
    labels: string[],
    options?: { onLayoutChange?: () => void },
  ): {
    tablist: MinimalDomElement
    panes: MinimalDomElement[]
    buttons: MinimalDomElement[]
    select: (index: number, options?: { focus?: boolean }) => void
  }

  export interface ListedDevice {
    id: string
    name: string
    type: string
  }
  export function renderDeviceList(
    doc: MinimalDocument,
    devices: ListedDevice[],
    onSelect: (id: string) => void,
  ): {
    list: MinimalDomElement
    filter: (term: string) => void
    rows: () => MinimalDomElement[]
  }

  export function renderDetail(
    doc: MinimalDocument,
    device: { name: string },
    options?: { onLayoutChange?: () => void },
  ): {
    pane: MinimalDomElement
    heading: MinimalDomElement
    bodies: Record<'General' | 'Live view' | 'Recording', MinimalDomElement>
    mount: (container: MinimalDomElement) => void
  }

  export function renderBadge(
    doc: MinimalDocument,
    overridden: boolean,
    onReset: () => void,
    label?: string,
  ): { badge: MinimalDomElement, reset: MinimalDomElement | undefined }

  export function renderQualitySelect(
    doc: MinimalDocument,
    device: { id?: string },
    value?: string,
  ): { wrap: MinimalDomElement, select: MinimalDomElement }

  export function renderRecordingSelect(
    doc: MinimalDocument,
    device: { id?: string },
    value?: string,
    needsRestart?: boolean,
  ): { wrap: MinimalDomElement, select: MinimalDomElement }

  export function renderToggle(
    doc: MinimalDocument,
    id: string,
    label: string,
    needsRestart?: boolean,
  ): { wrap: MinimalDomElement, input: MinimalDomElement, caption: MinimalDomElement }
}
