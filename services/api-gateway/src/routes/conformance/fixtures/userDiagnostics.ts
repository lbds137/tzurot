/**
 * Conformance fixtures: user-audience diagnostic GETs.
 *
 * Diagnostic logs have no create API (the ai-worker flight recorder writes
 * them), so rows are inserted directly.
 */

import type { ConformanceEntry, SeedContext } from './types.js';

/** Insert a diagnostic flight-recorder row keyed for one lookup shape. */
async function seedDiagnosticLog(
  ctx: SeedContext,
  options: { requestId: string; triggerMessageId?: string; responseMessageIds?: string[] }
): Promise<void> {
  await ctx.prisma.llmDiagnosticLog.create({
    data: {
      requestId: options.requestId,
      triggerMessageId: options.triggerMessageId,
      responseMessageIds: options.responseMessageIds ?? [],
      userId: ctx.actorDiscordId,
      model: 'anthropic/claude-sonnet-4',
      provider: 'openrouter',
      durationMs: 1234,
      data: { meta: { source: 'conformance-harness' } },
    },
  });
}

export const userDiagnosticFixtures: Record<string, ConformanceEntry> = {
  getRecentDiagnostics: {
    seed: async ctx => {
      await seedDiagnosticLog(ctx, { requestId: 'conf-diag-recent' });
    },
  },

  getDiagnosticByMessage: {
    seed: async ctx => {
      await seedDiagnosticLog(ctx, {
        requestId: 'conf-diag-by-message',
        triggerMessageId: '810000000000000001',
      });
    },
    params: { messageId: '810000000000000001' },
  },

  getDiagnosticByResponse: {
    seed: async ctx => {
      await seedDiagnosticLog(ctx, {
        requestId: 'conf-diag-by-response',
        responseMessageIds: ['810000000000000002'],
      });
    },
    params: { messageId: '810000000000000002' },
  },

  getDiagnosticByRequestId: {
    seed: async ctx => {
      await seedDiagnosticLog(ctx, { requestId: 'conf-diag-by-request' });
    },
    params: { requestId: 'conf-diag-by-request' },
  },
};
