/**
 * Conformance fixtures for internal timed privacy-mode ended routes.
 * Split from `internal.ts` to keep that file under the 400-line `max-lines` cap.
 */

import type { ConformanceEntry } from './types.js';

export const internalModeEndedFixtures: Record<string, ConformanceEntry> = {
  // A marker with no matching key still reaches the success path (deleted: 0),
  // so no seed is needed.
  ackModeEndedNotices: {
    body: {
      discordId: '90000000000000000001',
      markers: [
        {
          target: '14b00000-0000-4000-8000-000000000012',
          switchName: 'fresh',
          endsAt: '2026-12-27T15:00:00.000Z',
        },
      ],
    },
  },
};
