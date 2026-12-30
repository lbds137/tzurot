/**
 * Conformance fixtures for internal owner-channel feedback message routes.
 * Split from `internal.ts` to keep that file under the 400-line `max-lines` cap.
 */

import type { ConformanceEntry } from './types.js';

export const internalFeedbackFixtures: Record<string, ConformanceEntry> = {
  recordFeedbackOwnerMessage: {
    seed: async ctx => {
      const feedbackId = '14b00000-0000-4000-8000-000000000012';
      await ctx.prisma.userFeedback.create({
        data: {
          id: feedbackId,
          userId: ctx.actorUserId,
          content: 'conformance feedback',
          contentHash: 'e'.repeat(64),
          ownerChannelMessageId: null,
        },
      });
      return {
        params: { feedbackId },
        body: { messageId: '830000000000000099' },
      };
    },
  },

  deleteFeedbackOwnerMessages: {
    body: { messageIds: ['830000000000000099'] },
  },
};
