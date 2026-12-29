/**
 * In-process claim tracker for timed privacy-mode ended notices.
 *
 * When several replies for one user are generated before the first reply is
 * sent and acknowledged (multiple characters tagged in one message, or
 * back-to-back messages), every generation reads the same expired marker(s).
 * `DiscordResponseSender` claims those marker versions synchronously before
 * sending so only one reply renders and acknowledges them.
 *
 * Tradeoffs mirror `PresetNoticeClaims`:
 * - State lives in memory, so a restart between two such replies can repeat
 *   the notice once.
 * - Distinct marker versions (different target/switch/endsAt) are independent,
 *   so two separate character modes ending can each show their own notice.
 * - A failed post-send acknowledgement keeps the notice hidden only until the
 *   claim TTL expires.
 * - If a user re-enables the same timed mode between the arrival read and
 *   reply delivery, the rendered notice text is stale for later turns (CAS ack
 *   still safely leaves the new marker alone).
 */

import type { ModeEndedMarkerRef } from '@tzurot/common-types/types/memory-modes';
import { TTLCache } from '@tzurot/common-types/utils/TTLCache';

/** Bounds for {@link ModeEndedClaims}. */
export const MODE_ENDED_CLAIM_LIMITS = {
  /** How long a claimed marker version stays suppressed in memory (1 hour). */
  TTL_MS: 60 * 60 * 1000,
  /** Maximum number of claimed marker versions held in the LRU cache. */
  MAX_SIZE: 10_000,
} as const;

export interface ModeEndedClaimsOptions {
  /** Custom clock for tests (`lru-cache` ignores fake timers). */
  now?: () => number;
}

function markerClaimKey(discordId: string, marker: ModeEndedMarkerRef): string {
  return `${discordId}:${marker.target}:${marker.switchName}:${marker.endsAt}`;
}

/** Tracks in-flight and recently shown mode-ended marker versions. */
export class ModeEndedClaims {
  private readonly claimed: TTLCache<true>;

  constructor(options: ModeEndedClaimsOptions = {}) {
    this.claimed = new TTLCache<true>({
      ttl: MODE_ENDED_CLAIM_LIMITS.TTL_MS,
      maxSize: MODE_ENDED_CLAIM_LIMITS.MAX_SIZE,
      now: options.now,
    });
  }

  /**
   * Atomically (within one synchronous turn) claim all `markers` for
   * `discordId`. If any marker version is already claimed, claims nothing and
   * returns `false`.
   */
  claim(discordId: string, markers: readonly ModeEndedMarkerRef[]): boolean {
    const keys = markers.map(marker => markerClaimKey(discordId, marker));
    for (const key of keys) {
      if (this.claimed.has(key)) {
        return false;
      }
    }
    for (const key of keys) {
      this.claimed.set(key, true);
    }
    return true;
  }

  /** Release previously claimed markers after a failed delivery so another reply can show them. */
  release(discordId: string, markers: readonly ModeEndedMarkerRef[]): void {
    for (const marker of markers) {
      this.claimed.delete(markerClaimKey(discordId, marker));
    }
  }
}
