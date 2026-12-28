/**
 * A bounded wait for app code this package calls on every request (permission providers,
 * policies): a hung check must refuse, not hold the request open.
 *
 * @module
 */

/** How long a permission or policy check may take before it counts as refused. */
export const CHECK_TIMEOUT_MS = 2_000

/** What {@link withTimeout} resolves to when the time runs out. */
export const TIMED_OUT: unique symbol = Symbol('timed out')

/**
 * `work()`, or {@link TIMED_OUT} after `ms`. A synchronous throw becomes a rejection; the timer
 * never keeps the process alive and is always cleared.
 *
 * @example
 * const decision = await withTimeout(() => provider.can(actor, 'x.y'), CHECK_TIMEOUT_MS)
 * if (decision === TIMED_OUT) return false
 */
export async function withTimeout<T>(
  work: () => T | Promise<T>,
  ms: number,
): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      Promise.resolve().then(work),
      new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMED_OUT), ms)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
