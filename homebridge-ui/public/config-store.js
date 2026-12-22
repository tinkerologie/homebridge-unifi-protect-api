// Deep configuration state store for the Homebridge settings UI.
//
// Owns the current and last-accepted config snapshots, serializes concurrent
// mutations, applies immediate `updatePluginConfig` writes with rollback on
// rejection, debounces `savePluginConfig` disk writes with explicit `flush()`,
// and notifies subscribers on every commit or rollback.

import { ensureConfig } from './config-ops.js'

export const SAVE_DEBOUNCE_MS = 1000

/**
 * Collapses a burst of calls into one delayed call, with an explicit `flush()`
 * that runs a pending call immediately and cancels the timer (no-op when
 * nothing is pending).
 */
function debounce(fn, ms) {
  let timer
  let pending
  const debounced = (...args) => {
    clearTimeout(timer)
    pending = args
    timer = setTimeout(() => {
      pending = undefined
      fn(...args)
    }, ms)
  }
  debounced.flush = () => {
    if (!pending)
      return
    clearTimeout(timer)
    const args = pending
    pending = undefined
    fn(...args)
  }
  return debounced
}

/**
 * Creates a serialized two-phase configuration store backed by the Homebridge
 * Plugin UI runtime.
 *
 * @param homebridge Injected Homebridge Plugin UI runtime (`updatePluginConfig`, `savePluginConfig`).
 * @param initialConfig Raw initial config block from `homebridge.getPluginConfig()[0]`.
 * @param options Optional store configuration.
 * @param options.debounceMs Debounce delay before calling `savePluginConfig()`.
 * @param options.onError Callback invoked when `updatePluginConfig` or `savePluginConfig` rejects.
 */
export function createConfigStore(homebridge, initialConfig, {
  debounceMs = SAVE_DEBOUNCE_MS,
  onError = () => {},
} = {}) {
  let savedConfig = ensureConfig(initialConfig)
  let config = savedConfig
  const subscribers = new Set()
  let queue = Promise.resolve()

  const notify = (meta) => {
    for (const listener of [...subscribers])
      listener(config, meta)
  }

  // `savePluginConfig()` writes config.json and triggers Homebridge's restart
  // prompt, so bursts of edits collapse into one disk write. Rejections are
  // reported plainly rather than rolled back, because `updatePluginConfig`
  // already accepted the in-memory change earlier.
  const debouncedSave = debounce(() => {
    homebridge.savePluginConfig().catch((error) => {
      onError(
        `Could not write config.json: ${error?.message ?? error}. The settings on screen are not saved - reopen this page to see what is on disk.`,
        'save',
        error,
      )
    })
  }, debounceMs)

  /**
   * Queues a configuration mutation. Concurrent calls are serialized so each
   * updater runs against the last accepted snapshot — a rejected update rolls
   * back cleanly and can never be smuggled into a later write.
   *
   * @param updater Pure transform `(currentConfig) => nextConfig`.
   * @returns Resolves to `true` if `updatePluginConfig` accepted the change,
   * or `false` if it rejected and rolled back.
   */
  const update = (updater) => {
    const run = queue.then(async () => {
      const attempted = ensureConfig(updater(savedConfig))
      config = attempted
      try {
        await homebridge.updatePluginConfig([attempted])
        savedConfig = attempted
        config = attempted
        debouncedSave()
        notify({ rolledBack: false })
        return true
      }
      catch (error) {
        config = savedConfig
        notify({ rolledBack: true })
        onError(`Could not save config.json: ${error?.message ?? error}`, 'update', error)
        return false
      }
    })
    queue = run.catch(() => {})
    return run
  }

  const flush = () => {
    debouncedSave.flush()
  }

  const subscribe = (listener) => {
    subscribers.add(listener)
    return () => {
      subscribers.delete(listener)
    }
  }

  return {
    get: () => config,
    saved: () => savedConfig,
    update,
    flush,
    subscribe,
  }
}
