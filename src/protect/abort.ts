/**
 * Normalizes an `AbortSignal`'s reason into an `Error` instance.
 */
export function abortError(signal: AbortSignal, fallbackMessage: string): Error {
  if (signal.reason instanceof Error)
    return signal.reason
  return new Error(fallbackMessage)
}

/**
 * Races `promise` against an optional `AbortSignal`, removing the abort
 * listener as soon as `promise` settles so shared in-flight promises never
 * leak listeners.
 */
export function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  fallbackMessage: string,
): Promise<T> {
  if (!signal)
    return promise
  if (signal.aborted)
    return Promise.reject(abortError(signal, fallbackMessage))

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(abortError(signal, fallbackMessage))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}
