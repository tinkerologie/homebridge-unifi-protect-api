/**
 * Ten-second Write Grace window after a successful HomeKit write during which
 * stale Console snapshots or real-time `deviceUpdate` frames do not overwrite
 * the optimistic characteristic state.
 *
 * Uses a monotonic clock (`performance.now()` by default, never `Date.now()`)
 * so NTP wall-clock steps on devices without an RTC cannot expire or stretch
 * the window.
 */
export const WRITE_GRACE_MS = 10_000

export interface WriteGraceOptions {
  /** Override the default 10-second Write Grace duration. */
  durationMs?: number
  /** Injectable monotonic clock for deterministic unit testing. */
  now?: () => number
}

/**
 * Per-accessory stale-echo protection. Holds the most recent HomeKit write
 * intent for `durationMs` and self-clears once the window expires.
 */
export class WriteGrace<T> {
  private readonly durationMs: number
  private readonly now: () => number
  private entry?: { value: T, at: number }

  constructor(options: WriteGraceOptions = {}) {
    this.durationMs = options.durationMs ?? WRITE_GRACE_MS
    this.now = options.now ?? (() => performance.now())
  }

  /** Records a successful write, replacing any prior value and resetting the window. */
  record(value: T): void {
    this.entry = {
      value,
      at: this.now(),
    }
  }

  /**
   * Merges a partial write into the still-fresh grace value (or `undefined`
   * when empty or expired) and resets the window.
   */
  update(merge: (current: T | undefined) => T): void {
    const current = this.current()
    this.entry = {
      value: merge(current),
      at: this.now(),
    }
  }

  /** Returns the active grace value, clearing and returning `undefined` once expired. */
  current(): T | undefined {
    if (!this.entry)
      return undefined
    if (this.now() - this.entry.at >= this.durationMs) {
      this.entry = undefined
      return undefined
    }
    return this.entry.value
  }

  /**
   * Returns `overlay(device, value)` while a write is within its grace window,
   * or `device` untouched when no write is active.
   */
  apply<D>(device: D, overlay: (device: D, value: T) => D): D {
    const value = this.current()
    return value === undefined
      ? device
      : overlay(device, value)
  }

  /** Clears any active Write Grace state. */
  clear(): void {
    this.entry = undefined
  }
}
