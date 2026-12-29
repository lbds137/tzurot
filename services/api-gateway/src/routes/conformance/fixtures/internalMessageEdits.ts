/**
 * Conformance fixture for the live Discord message-edit route.
 * Split from `internal.ts` to keep that file under the 400-line `max-lines` cap.
 */

import { currentDefaultPersonaId } from './internal.js';
import { createPersonality } from './seedHelpers.js';
import type { ConformanceEntry } from './types.js';

export const internalMessageEditsFixtures: Record<string, ConformanceEntry> = {
  reportEditedMessages: {
    seed: async ctx => {
      // Persist a user message via the real API, then report a live edit so
      // the real edit path (updated: 1) runs.
      const personality = await createPersonality(ctx, 'conf-report-edited-messages');
      const personaId = await currentDefaultPersonaId(ctx);
      await ctx.call('post', '/api/internal/conversation/user-message', {
        channelId: '830000000000000025',
        guildId: '830000000000000026',
        personalityId: personality.id,
        personaId,
        content: 'Conformance user message before edit.',
        discordMessageId: '830000000000000027',
        messageTime: new Date().toISOString(),
      });
      return {
        body: {
          channelId: '830000000000000025',
          edits: [
            {
              discordMessageId: '830000000000000027',
              content: 'Conformance user message after live edit.',
            },
          ],
        },
      };
    },
  },
};
