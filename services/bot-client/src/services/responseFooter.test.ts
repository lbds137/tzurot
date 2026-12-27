import { describe, it, expect, vi } from 'vitest';

const mockIsBotOwner = vi.fn();
vi.mock('@tzurot/common-types/utils/ownerMiddleware', () => ({
  isBotOwner: (id: string) => mockIsBotOwner(id),
}));

import { buildResponseFooter } from './responseFooter.js';
import {
  buildErrorResultMetadataPassthrough,
  buildResultMetadataPassthrough,
} from '../utils/resultMetadataPassthrough.js';
import { footerIsIncognito } from '../utils/messageCharacterLookup.js';
import { type LLMGenerationResult } from '@tzurot/common-types/types/schemas/generation';
import { stripBotFooters } from '@tzurot/common-types/utils/discord';

describe('buildResponseFooter', () => {
  it('is empty when nothing asks for a footer', () => {
    expect(buildResponseFooter({})).toBe('');
  });

  it('renders the model line from modelUsed', () => {
    expect(buildResponseFooter({ modelUsed: 'vendor/model-b' })).toBe(
      '\n-# [vendor/model-b](<https://openrouter.ai/vendor/model-b>)'
    );
  });

  it("omits the model line when footerStyle is 'off' and nothing else applies", () => {
    expect(buildResponseFooter({ modelUsed: 'model-b', footerStyle: 'off' })).toBe('');
  });

  it("keeps a Mode line and a Fallback line when footerStyle is 'off'", () => {
    expect(
      buildResponseFooter({
        modelUsed: 'model-b',
        footerStyle: 'off',
        incognitoModeActive: true,
        isLateReply: true,
        quotaFallback: { fromModel: 'vendor/model-a', category: 'credit_exhaustion' },
      })
    ).toBe('\n-# Mode: 👻 ⏰\n-# Fallback: out of credit');
  });

  it('adds the incognito tag on a Mode line when no model is known', () => {
    expect(buildResponseFooter({ incognitoModeActive: true })).toBe('\n-# Mode: 👻');
  });

  it('renders a failure as a Failed line with its reference id', () => {
    expect(
      buildResponseFooter({
        modelUsed: 'vendor/model-b',
        failure: { category: 'credit_exhaustion', referenceId: 'abc123' },
      })
    ).toBe(
      '\n-# [vendor/model-b](<https://openrouter.ai/vendor/model-b>)' +
        '\n-# Failed: out of credit · ref abc123'
    );
  });

  it('forwards fallbackFailureCategory to render per-route failure reasons', () => {
    expect(
      buildResponseFooter({
        modelUsed: 'glm-5.2',
        providerUsed: 'zai-coding',
        fallbackProviderAttempted: 'openrouter',
        fallbackFailureCategory: 'credit_exhaustion',
        failure: { category: 'rate_limit', referenceId: 'abc123' },
      })
    ).toBe(
      '\n-# [glm-5.2](<https://docs.z.ai/guides/llm/glm-5.2>) · via z.ai' +
        '\n-# Failed: z.ai rate limited, OpenRouter out of credit · ref abc123'
    );
  });

  it('forwards fallbackFailureCategory from buildErrorResultMetadataPassthrough through buildResponseFooter', () => {
    const result = {
      requestId: 'r-fail',
      success: false,
      errorInfo: {
        type: 'transient',
        category: 'rate_limit',
        userMessage: 'Rate limited.',
        referenceId: 'abc123',
        shouldRetry: true,
      },
      metadata: {
        modelUsed: 'glm-5.2',
        providerUsed: 'zai-coding',
        fallbackProviderAttempted: 'openrouter',
        fallbackFailureCategory: 'credit_exhaustion',
      },
    } as unknown as LLMGenerationResult;

    const footer = buildResponseFooter(buildErrorResultMetadataPassthrough(result));
    expect(footer).toContain(
      '\n-# Failed: z.ai rate limited, OpenRouter out of credit · ref abc123'
    );
  });

  it('shows a single owner-only TTS notice to the bot owner only', () => {
    mockIsBotOwner.mockReturnValue(true);
    expect(buildResponseFooter({ ttsNotices: ['skipped'], recipientUserId: 'owner' })).toBe(
      '\n-# Voice: skipped'
    );
    mockIsBotOwner.mockReturnValue(false);
    expect(buildResponseFooter({ ttsNotices: ['skipped'], recipientUserId: 'other' })).toBe('');
  });

  it('collapses several TTS notices to a count pointing at /inspect for the bot owner', () => {
    mockIsBotOwner.mockReturnValue(true);
    expect(buildResponseFooter({ ttsNotices: ['first', 'second'], recipientUserId: 'owner' })).toBe(
      '\n-# Voice: 2 notices · /inspect'
    );
  });

  it('never shows a Voice line to a non-owner, even beside other footer lines', () => {
    mockIsBotOwner.mockReturnValue(false);
    const footer = buildResponseFooter({
      modelUsed: 'vendor/model-b',
      ttsNotices: ['first', 'second'],
      recipientUserId: 'other',
    });
    expect(footer).toBe('\n-# [vendor/model-b](<https://openrouter.ai/vendor/model-b>)');
    expect(mockIsBotOwner).toHaveBeenCalledWith('other');
  });

  it('drops TTS notices when there is no recipient (fail closed)', () => {
    mockIsBotOwner.mockReturnValue(true);
    expect(buildResponseFooter({ ttsNotices: ['skipped'] })).toBe('');
  });

  it('threads presetNotices through in every footer style including off', () => {
    expect(
      buildResponseFooter({
        modelUsed: 'vendor/model-b',
        footerStyle: 'off',
        presetNotices: [
          { presetName: 'Fast', changeKind: 'updated' },
          { presetName: 'Legacy', changeKind: 'unshared' },
        ],
      })
    ).toBe(
      '\n-# Preset Fast was updated — your replies now use the new settings.' +
        "\n-# Preset Legacy is no longer shared; you'll keep using it."
    );
  });

  it.each(['compact', 'words', 'off'] as const)(
    'threads modeEnded through in footerStyle %s',
    footerStyle => {
      const endedAt = '2026-12-27T12:00:00.000Z';
      const unix = Math.floor(Date.parse(endedAt) / 1000);
      const footer = buildResponseFooter({
        modelUsed: 'vendor/model-b',
        footerStyle,
        modeEnded: {
          endedMode: 'incognito',
          remainingMode: 'normal',
          scope: 'character',
          characterName: 'Nyx',
          endedAt,
        },
      });
      expect(footer).toContain(
        `\n-# 👻 Incognito for Nyx ended <t:${unix}:R>. From this reply on, chats are remembered again.`
      );
      if (footerStyle === 'off') {
        expect(footer).not.toContain('vendor/model-b');
      }
    }
  );
});

describe('incognitoKind through the real passthrough and footer', () => {
  it('a summoned incognito reply shows the stranger tag, strips, and reads as incognito', () => {
    const result = {
      requestId: 'r1',
      success: true,
      content: 'Hi',
      metadata: {
        modelUsed: 'test-model',
        incognitoModeActive: true,
        incognitoKind: 'summon',
      },
    } as unknown as LLMGenerationResult;

    const footer = buildResponseFooter(buildResultMetadataPassthrough(result));

    expect(footer).toContain('🫥');
    expect(stripBotFooters('Hi' + footer)).toBe('Hi');
    expect(footerIsIncognito('Hi' + footer)).toBe(true);
  });
});
