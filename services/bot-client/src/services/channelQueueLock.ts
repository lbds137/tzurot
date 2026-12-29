/**
 * Keyed Serial Queue
 *
 * Serializes async passes per string key so concurrent arrivals for the same
 * channel drain one at a time while independent keys run concurrently.
 */

export class KeyedSerialQueue {
  private readonly locks = new Map<string, Promise<void>>();

  /**
   * Run `fn` after any in-flight pass for `key` settles.
   *
   * Contract:
   * - `fn` must settle; a hanging callback stalls every subsequent pass on `key`
   *   (including timeout escapes that serialize through this queue).
   * - `fn` must not re-enter `run()` with the same `key` (would deadlock waiting
   *   on its own in-flight lock).
   */
  run(key: string, fn: () => Promise<void>): Promise<void> {
    const previous = this.locks.get(key);
    const execution =
      previous !== undefined
        ? previous
            .catch(() => {
              // Prior pass errors surface to that caller; keep subsequent passes unblocked
            })
            .then(fn)
        : fn();

    const settled = execution.finally(() => {
      if (this.locks.get(key) === settled) {
        this.locks.delete(key);
      }
    });
    this.locks.set(key, settled);
    return settled;
  }

  /** Wait for every currently in-flight pass across all keys to settle. */
  async drainAll(): Promise<void> {
    const inFlight = [...this.locks.values()];
    if (inFlight.length > 0) {
      await Promise.allSettled(inFlight);
    }
  }
}
