/**
 * In-process claim tracker for one-time preset-change notices.
 *
 * When several replies for one user are generated before the first reply is
 * sent and acknowledged (multiple characters tagged in one message, or
 * back-to-back messages), every generation reads the same pending notice rows.
 * `DiscordResponseSender` claims those row ids synchronously before sending so
 * only one reply renders and acknowledges them.
 *
 * Tradeoffs:
 * - State lives in memory, so a bot restart between two such replies can still
 *   repeat a notice.
 * - A reply that loses the claim shows none of its notices and acknowledges
 *   nothing; any notice row that only the losing reply carried stays pending
 *   for a later reply.
 * - A failed post-send acknowledgement keeps the notice hidden only until the
 *   claim TTL expires.
 */

import { TTLCache } from '@tzurot/common-types/utils/TTLCache';

/** Bounds for {@link PresetNoticeClaims}. */
export const PRESET_NOTICE_CLAIM_LIMITS = {
  /** How long a claimed notice row id stays suppressed in memory (1 hour). */
  TTL_MS: 60 * 60 * 1000,
  /** Maximum number of claimed notice row ids held in the LRU cache. */
  MAX_SIZE: 10_000,
} as const;

export interface PresetNoticeClaimsOptions {
  /** Custom clock for tests (`lru-cache` ignores fake timers). */
  now?: () => number;
}

/** Tracks in-flight and recently shown preset-change notice row ids. */
export class PresetNoticeClaims {
  private readonly claimed: TTLCache<true>;

  constructor(options: PresetNoticeClaimsOptions = {}) {
    this.claimed = new TTLCache<true>({
      ttl: PRESET_NOTICE_CLAIM_LIMITS.TTL_MS,
      maxSize: PRESET_NOTICE_CLAIM_LIMITS.MAX_SIZE,
      now: options.now,
    });
  }

  /**
   * Atomically (within one synchronous turn) claim all `ids`.
   * If any id is already claimed, claims nothing and returns `false`.
   */
  claim(ids: readonly string[]): boolean {
    for (const id of ids) {
      if (this.claimed.has(id)) {
        return false;
      }
    }
    for (const id of ids) {
      this.claimed.set(id, true);
    }
    return true;
  }

  /** Release previously claimed ids after a failed delivery so another reply can show them. */
  release(ids: readonly string[]): void {
    for (const id of ids) {
      this.claimed.delete(id);
    }
  }
}
