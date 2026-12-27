import { describe, it, expect } from 'vitest';
import { DISCORD_COLORS } from '@tzurot/common-types/constants/discord';
import { ApiErrorCategory } from '@tzurot/common-types/constants/error';
import type { DiagnosticPayload } from '@tzurot/common-types/types/diagnostic';
import type { EstimatedCost } from '@tzurot/common-types/schemas/api/diagnostic';
import {
  getEmbedColor,
  buildReasoningField,
  buildDiagnosticEmbed,
  formatFinishReason,
  formatExtractionStatus,
  formatMemoryFoundLine,
} from './embed.js';

function createMockPayload(overrides?: Partial<DiagnosticPayload>): DiagnosticPayload {
  return {
    meta: {
      requestId: 'test-req-123',
      personalityId: 'personality-uuid',
      personalityName: 'Test Personality',
      userId: '123456789',
      guildId: '987654321',
      channelId: '111222333',
      timestamp: '2026-01-22T12:00:00Z',
    },
    inputProcessing: {
      rawUserMessage: 'Hello',
      attachmentDescriptions: [],
      voiceTranscript: null,
      referencedMessageIds: [],
      referencedMessagesContent: [],
      searchQuery: 'hello',
    },
    memoryRetrieval: {
      memoriesFound: [
        { id: 'mem-1', score: 0.95, preview: 'Memory preview...', includedInPrompt: true },
      ],
      freshModeEnabled: false,
    },
    tokenBudget: {
      contextWindowSize: 128000,
      systemPromptTokens: 500,
      memoryTokensUsed: 1000,
      historyTokensUsed: 2000,
      memoriesDropped: 0,
      historyMessagesDropped: 0,
    },
    assembledPrompt: {
      messages: [
        { role: 'system', content: 'You are helpful.' },
        { role: 'user', content: 'Hello' },
      ],
      totalTokenEstimate: 100,
    },
    llmConfig: {
      model: 'claude-3-5-sonnet',
      provider: 'anthropic',
      temperature: 0.8,
      allParams: {},
    },
    llmResponse: {
      rawContent: 'Hi there!',
      finishReason: 'stop',
      promptTokens: 50,
      completionTokens: 10,
      modelUsed: 'claude-3-5-sonnet-20241022',
    },
    postProcessing: {
      transformsApplied: [],
      duplicateDetected: false,
      thinkingExtracted: false,
      thinkingContent: null,
      artifactsStripped: [],
      finalContent: 'Hi there!',
    },
    timing: {
      totalDurationMs: 1500,
      memoryRetrievalMs: 50,
      llmInvocationMs: 1400,
    },
    ...overrides,
  };
}

describe('getEmbedColor', () => {
  it('should return ERROR color for errors', () => {
    const payload = createMockPayload({
      error: { message: 'fail', category: ApiErrorCategory.UNKNOWN, failedAtStage: 'llm' },
    });
    expect(getEmbedColor(payload)).toBe(DISCORD_COLORS.ERROR);
  });

  it('should return WARNING color for length finish reason', () => {
    const payload = createMockPayload();
    payload.llmResponse.finishReason = 'length';
    expect(getEmbedColor(payload)).toBe(DISCORD_COLORS.WARNING);
  });

  it('should return SUCCESS color for success', () => {
    const payload = createMockPayload();
    expect(getEmbedColor(payload)).toBe(DISCORD_COLORS.SUCCESS);
  });
});

describe('formatFinishReason', () => {
  it('decorates natural-completion finish reasons with ✅', () => {
    expect(formatFinishReason('stop')).toBe('stop ✅');
    expect(formatFinishReason('end_turn')).toBe('end_turn ✅');
    expect(formatFinishReason('STOP')).toBe('STOP ✅');
    expect(formatFinishReason('stop_sequence')).toBe('stop_sequence ✅');
  });

  it('decorates length truncation with ⚠️', () => {
    expect(formatFinishReason('length')).toBe('length ⚠️');
  });

  it('decorates an upstream provider failure with ❌', () => {
    expect(formatFinishReason('error')).toBe('error ❌');
  });

  it('decorates content_filter with ⛔', () => {
    expect(formatFinishReason('content_filter')).toBe('content_filter ⛔');
  });

  it('decorates unknown sentinel with ❔', () => {
    expect(formatFinishReason('unknown')).toBe('unknown ❔');
  });

  it('renders an unrecognized reason as an inert code span', () => {
    expect(formatFinishReason('weird_provider_specific_reason')).toBe(
      '`weird_provider_specific_reason`'
    );
  });

  it('renders a masked link in an unrecognized reason inert, brackets and URL intact', () => {
    expect(formatFinishReason('[click](https://example.invalid/x)')).toBe(
      '`[click](https://example.invalid/x)`'
    );
  });

  it('strips a backtick from an unrecognized reason so the span stays closed', () => {
    expect(formatFinishReason('back`tick')).toBe('`backtick`');
  });

  it('truncates an oversized unrecognized reason to 200 chars, ellipsis outside the span', () => {
    expect(formatFinishReason('x'.repeat(300))).toBe(`\`${'x'.repeat(200)}\`...`);
  });
  it('renders an unrecognized reason of exactly 200 chars whole, with no ellipsis', () => {
    expect(formatFinishReason('y'.repeat(200))).toBe(`\`${'y'.repeat(200)}\``);
  });
});

describe('formatExtractionStatus', () => {
  it('returns null when reasoningDebug is undefined (pre-PR-#895 logs)', () => {
    expect(formatExtractionStatus(undefined)).toBeNull();
  });

  it('returns null when apiReasoningLength is undefined (legacy reasoningDebug shape)', () => {
    expect(
      formatExtractionStatus({
        additionalKwargsKeys: [],
        hasReasoningInKwargs: false,
        reasoningKwargsLength: 0,
        responseMetadataKeys: [],
        hasReasoningDetails: false,
        hasReasoningTagsInContent: false,
        rawContentPreview: '',
      })
    ).toBeNull();
  });

  it('shows healthy extraction when API and pipeline lengths match', () => {
    const result = formatExtractionStatus({
      additionalKwargsKeys: ['reasoning'],
      hasReasoningInKwargs: true,
      reasoningKwargsLength: 1063,
      responseMetadataKeys: [],
      hasReasoningDetails: false,
      hasReasoningTagsInContent: false,
      rawContentPreview: '',
      apiReasoningLength: 1063,
    });
    expect(result).toContain('✅');
    expect(result).toContain('1,063');
    expect(result).toContain('1,063 chars (extracted)');
  });

  it('shows ❌ LEAK when API has reasoning but pipeline shows zero', () => {
    const result = formatExtractionStatus({
      additionalKwargsKeys: [],
      hasReasoningInKwargs: false,
      reasoningKwargsLength: 0,
      responseMetadataKeys: [],
      hasReasoningDetails: false,
      hasReasoningTagsInContent: false,
      rawContentPreview: '',
      apiReasoningLength: 1063,
    });
    expect(result).toContain('❌');
    expect(result).toContain('LEAK');
  });

  it('shows ⚠️ "no structured reasoning" when both API and pipeline are zero', () => {
    const result = formatExtractionStatus({
      additionalKwargsKeys: [],
      hasReasoningInKwargs: false,
      reasoningKwargsLength: 0,
      responseMetadataKeys: [],
      hasReasoningDetails: false,
      hasReasoningTagsInContent: false,
      rawContentPreview: '',
      apiReasoningLength: 0,
    });
    expect(result).toContain('⚠️');
    expect(result).toContain('no structured reasoning');
  });

  it('shows ⚠️ partial when API and pipeline lengths differ but both are non-zero', () => {
    const result = formatExtractionStatus({
      additionalKwargsKeys: ['reasoning'],
      hasReasoningInKwargs: true,
      reasoningKwargsLength: 500,
      responseMetadataKeys: [],
      hasReasoningDetails: false,
      hasReasoningTagsInContent: false,
      rawContentPreview: '',
      apiReasoningLength: 1063,
    });
    expect(result).toContain('⚠️');
    expect(result).toContain('500');
    expect(result).toContain('1,063');
  });
});

describe('formatMemoryFoundLine', () => {
  it('returns Found: 0 for empty memories', () => {
    expect(formatMemoryFoundLine([])).toBe('**Found:** 0');
  });

  it('shows score range when memories exist', () => {
    const memories = [
      { id: 'a', score: 0.55, preview: 'p', includedInPrompt: true },
      { id: 'b', score: 0.84, preview: 'p', includedInPrompt: true },
      { id: 'c', score: 0.71, preview: 'p', includedInPrompt: false },
    ];
    expect(formatMemoryFoundLine(memories)).toBe('**Found:** 3 (scores 0.55–0.84)');
  });

  it('shows identical min and max when only one memory', () => {
    const memories = [{ id: 'a', score: 0.7, preview: 'p', includedInPrompt: true }];
    expect(formatMemoryFoundLine(memories)).toBe('**Found:** 1 (scores 0.70–0.70)');
  });
});

describe('buildReasoningField', () => {
  it('should return null when no reasoning config', () => {
    const payload = createMockPayload();
    expect(buildReasoningField(payload)).toBeNull();
  });

  it('shows config + upstream + extraction lines when reasoningDebug is populated', () => {
    const payload = createMockPayload();
    payload.llmConfig.allParams = { thinking: 'medium' };
    payload.llmResponse.reasoningDebug = {
      additionalKwargsKeys: ['reasoning'],
      hasReasoningInKwargs: true,
      reasoningKwargsLength: 1063,
      responseMetadataKeys: ['openrouter'],
      hasReasoningDetails: true,
      hasReasoningTagsInContent: false,
      rawContentPreview: 'response',
      apiReasoningLength: 1063,
      upstreamProvider: 'DekaLLM',
      apiMessageKeys: ['role', 'content', 'reasoning'],
    };

    const field = buildReasoningField(payload);
    expect(field).not.toBeNull();
    expect(field!.value).toContain('thinking=medium');
    expect(field!.value).toContain('Upstream:** DekaLLM');
    expect(field!.value).toContain('Extraction:');
    expect(field!.value).toContain('1,063 chars');
  });

  it('does NOT include the legacy "Interception" line that read hasReasoningTagsInContent', () => {
    // Regression guard: post-PR-#895 hasReasoningTagsInContent is always false
    // (the success path no longer injects tags into content), so the line was
    // misleading users with a permanent ❌. Confirm it's gone.
    const payload = createMockPayload();
    payload.llmConfig.allParams = { thinking: 'medium' };
    payload.llmResponse.reasoningDebug = {
      additionalKwargsKeys: [],
      hasReasoningInKwargs: false,
      reasoningKwargsLength: 0,
      responseMetadataKeys: [],
      hasReasoningDetails: false,
      hasReasoningTagsInContent: false,
      rawContentPreview: '',
    };

    const field = buildReasoningField(payload);
    expect(field).not.toBeNull();
    expect(field!.value).not.toContain('Interception');
    expect(field!.value).not.toContain('not found');
    expect(field!.value).not.toContain('tags');
  });

  it('omits Upstream line when upstreamProvider is undefined (pre-PR-#895 logs)', () => {
    const payload = createMockPayload();
    payload.llmConfig.allParams = { thinking: 'high' };
    payload.llmResponse.reasoningDebug = {
      additionalKwargsKeys: [],
      hasReasoningInKwargs: false,
      reasoningKwargsLength: 0,
      responseMetadataKeys: [],
      hasReasoningDetails: false,
      hasReasoningTagsInContent: false,
      rawContentPreview: '',
      // No upstreamProvider, no apiReasoningLength
    };

    const field = buildReasoningField(payload);
    expect(field!.value).not.toContain('Upstream:');
    expect(field!.value).not.toContain('Extraction:');
  });

  it('does NOT show LOW completion-tokens warning in the Reasoning field (moved to Response field)', () => {
    const payload = createMockPayload();
    payload.llmConfig.allParams = { thinking: 'high' };
    payload.llmResponse.completionTokens = 35;

    const field = buildReasoningField(payload);
    expect(field).not.toBeNull();
    expect(field!.value).not.toContain('LOW');
    expect(field!.value).not.toContain('Completion Tokens');
  });
});

describe('buildDiagnosticEmbed', () => {
  it('should build an embed with request, model, and memory fields', () => {
    const payload = createMockPayload();
    const embed = buildDiagnosticEmbed(payload);
    const data = embed.toJSON();

    expect(data.title).toContain('Diagnostic Summary');
    expect(data.fields).toBeDefined();
    expect(data.fields!.length).toBeGreaterThanOrEqual(5);
  });

  it('should show FAILED title for error payloads', () => {
    const payload = createMockPayload({
      error: { message: 'timeout', category: ApiErrorCategory.UNKNOWN, failedAtStage: 'llm' },
    });
    const embed = buildDiagnosticEmbed(payload);
    expect(embed.toJSON().title).toContain('FAILED');
  });

  describe('estimated cost line', () => {
    const cost: EstimatedCost = {
      model: 'anthropic/claude-3.5-sonnet',
      promptUsd: 0.001,
      completionUsd: 0.002,
      totalUsd: 0.003,
      promptPricePerMillion: 3,
      completionPricePerMillion: 15,
      source: 'openrouter-list',
      cache: null,
    };

    it('adds an Est. cost line to the Response field when a cost is provided', () => {
      const payload = createMockPayload();
      const embed = buildDiagnosticEmbed(payload, cost);
      const fields = embed.toJSON().fields ?? [];
      const responseField = fields.find(f => f.name.includes('Response'));
      expect(responseField?.value).toContain('**Est. cost:** $0.0030');
    });

    it('passes the cache-token flag to the cost line: no cache tokens renders the short caveat', () => {
      const payload = createMockPayload();
      payload.llmResponse.cachedPromptTokens = 0;
      payload.llmResponse.cachedWriteTokens = 0;
      const embed = buildDiagnosticEmbed(payload, cost);
      const responseField = (embed.toJSON().fields ?? []).find(f => f.name.includes('Response'));
      expect(responseField?.value).toContain('**Est. cost:** $0.0030 (OpenRouter list price)');
    });

    it('passes the cache-token flag to the cost line: cache tokens keep the full-price caveat', () => {
      const payload = createMockPayload();
      payload.llmResponse.cachedPromptTokens = 500;
      const embed = buildDiagnosticEmbed(payload, cost);
      const responseField = (embed.toJSON().fields ?? []).find(f => f.name.includes('Response'));
      expect(responseField?.value).toContain('cached prompt tokens counted at full price');
    });

    it('L4 the longest cache-aware cost line keeps the whole Response field within the 1024-char field budget', () => {
      const payload = createMockPayload();
      payload.llmResponse.cachedPromptTokens = 9_999_999;
      payload.llmResponse.cachedWriteTokens = 9_999_999;
      const longest: EstimatedCost = {
        ...cost,
        totalUsd: 123.4567,
        cache: {
          readTokens: 9_999_999,
          writeTokens: 9_999_999,
          uncachedPromptUsd: 1,
          readUsd: 1,
          writeUsd: 1,
          writeTtl: '1h',
          noCacheTotalUsd: 987.6543,
        },
      };
      const embed = buildDiagnosticEmbed(payload, longest);
      const responseField = (embed.toJSON().fields ?? []).find(f => f.name.includes('Response'));
      expect(responseField?.value).toContain(
        '$123.4567 (OpenRouter list price; cache saved $864.1976)'
      );
      expect(responseField?.value.length).toBeLessThanOrEqual(1024);
    });

    it('renders the Response field byte-identical to the no-cost case when estimatedCost is undefined', () => {
      const payload = createMockPayload();
      const withoutArg = buildDiagnosticEmbed(payload);
      const withUndefined = buildDiagnosticEmbed(payload, undefined);
      const fieldsWithoutArg = withoutArg.toJSON().fields ?? [];
      const fieldsWithUndefined = withUndefined.toJSON().fields ?? [];
      const responseWithoutArg = fieldsWithoutArg.find(f => f.name.includes('Response'));
      const responseWithUndefined = fieldsWithUndefined.find(f => f.name.includes('Response'));
      expect(responseWithUndefined?.value).toBe(responseWithoutArg?.value);
      expect(responseWithoutArg?.value).not.toContain('Est. cost');
    });

    it('renders the Response field byte-identical to the no-cost case when estimatedCost is null', () => {
      const payload = createMockPayload();
      const withoutArg = buildDiagnosticEmbed(payload);
      const withNull = buildDiagnosticEmbed(payload, null);
      const fieldsWithoutArg = withoutArg.toJSON().fields ?? [];
      const fieldsWithNull = withNull.toJSON().fields ?? [];
      const responseWithoutArg = fieldsWithoutArg.find(f => f.name.includes('Response'));
      const responseWithNull = fieldsWithNull.find(f => f.name.includes('Response'));
      expect(responseWithNull?.value).toBe(responseWithoutArg?.value);
    });
  });

  describe('error message rendering', () => {
    it('renders a masked link in the provider error message inert', () => {
      const payload = createMockPayload({
        error: {
          message: 'upstream said [Free Nitro](http://evil.example)',
          category: ApiErrorCategory.UNKNOWN,
          failedAtStage: 'llm',
        },
      });
      const embed = buildDiagnosticEmbed(payload);
      const fields = embed.toJSON().fields ?? [];
      const errorField = fields.find(f => f.name.includes('Error'));
      expect(errorField?.value).toContain('`upstream said [Free Nitro](http://evil.example)`');
    });

    it('keeps a masked link inside the span when the message carries a newline', () => {
      // An inline code span dies at a newline, so an un-collapsed newline would
      // close the span early and render the masked link live.
      const payload = createMockPayload({
        error: {
          message: 'boom\n[Free Nitro](http://evil.example)',
          category: ApiErrorCategory.UNKNOWN,
          failedAtStage: 'llm',
        },
      });
      const embed = buildDiagnosticEmbed(payload);
      const fields = embed.toJSON().fields ?? [];
      const errorField = fields.find(f => f.name.includes('Error'));
      expect(errorField?.value).toContain('`boom [Free Nitro](http://evil.example)`');
    });

    it('leaves ordinary diagnostic parentheses unchanged', () => {
      const payload = createMockPayload({
        error: {
          message: 'expected (a), got (b)',
          category: ApiErrorCategory.UNKNOWN,
          failedAtStage: 'llm',
        },
      });
      const embed = buildDiagnosticEmbed(payload);
      const fields = embed.toJSON().fields ?? [];
      const errorField = fields.find(f => f.name.includes('Error'));
      expect(errorField?.value).toContain('`expected (a), got (b)`');
    });

    it('cannot let a backtick in the message break out of the code span', () => {
      const payload = createMockPayload({
        error: {
          message: 'bad `token` here',
          category: ApiErrorCategory.UNKNOWN,
          failedAtStage: 'llm',
        },
      });
      const embed = buildDiagnosticEmbed(payload);
      const fields = embed.toJSON().fields ?? [];
      const errorField = fields.find(f => f.name.includes('Error'));
      const messageLine = (errorField?.value ?? '')
        .split('\n')
        .find(line => line.startsWith('**Message:**'));
      expect(messageLine).toBeDefined();
      const backtickCount = (messageLine ?? '').split('`').length - 1;
      expect(backtickCount).toBe(2);
      expect(messageLine).not.toContain('`token`');
    });

    // Pins truncate-then-wrap ordering: wrapping before truncating would let
    // the 200-char cut remove the closing backtick.
    it('keeps the code span closed at exactly the 200-char truncation boundary', () => {
      const payload = createMockPayload({
        error: {
          message: 'x'.repeat(200),
          category: ApiErrorCategory.UNKNOWN,
          failedAtStage: 'llm',
        },
      });
      const embed = buildDiagnosticEmbed(payload);
      const fields = embed.toJSON().fields ?? [];
      const errorField = fields.find(f => f.name.includes('Error'));
      const messageLine = (errorField?.value ?? '')
        .split('\n')
        .find(line => line.startsWith('**Message:**'));
      expect(messageLine).toBe(`**Message:** \`${'x'.repeat(200)}\``);
      expect(messageLine).not.toContain('...');
    });

    it('closes the span before appending the ellipsis when the message exceeds 200 chars', () => {
      const payload = createMockPayload({
        error: {
          message: 'y'.repeat(201),
          category: ApiErrorCategory.UNKNOWN,
          failedAtStage: 'llm',
        },
      });
      const embed = buildDiagnosticEmbed(payload);
      const fields = embed.toJSON().fields ?? [];
      const errorField = fields.find(f => f.name.includes('Error'));
      const messageLine = (errorField?.value ?? '')
        .split('\n')
        .find(line => line.startsWith('**Message:**'));
      expect(messageLine).toBe(`**Message:** \`${'y'.repeat(200)}\`...`);
    });
  });

  it('should include sycophancy warning when history > 70%', () => {
    const payload = createMockPayload();
    payload.tokenBudget.contextWindowSize = 10000;
    payload.tokenBudget.historyTokensUsed = 8000;

    const embed = buildDiagnosticEmbed(payload);
    const fields = embed.toJSON().fields ?? [];
    const tokenField = fields.find(f => f.name.includes('Token Budget'));
    expect(tokenField?.value).toContain('Sycophancy risk');
  });

  it('pins the full Token Budget field value when the context window is known', () => {
    const payload = createMockPayload();
    payload.tokenBudget.contextWindowSize = 100000;
    payload.tokenBudget.systemPromptTokens = 5000;
    payload.tokenBudget.memoryTokensUsed = 10000;
    payload.tokenBudget.historyTokensUsed = 20000;

    const embed = buildDiagnosticEmbed(payload);
    const tokenField = embed.toJSON().fields?.find(f => f.name.includes('Token Budget'));
    expect(tokenField?.value).toBe('`System: 5% | Memory: 10% | History: 20%`');
  });

  it('renders absolute token counts and "window unknown" when contextWindowSize is 0', () => {
    const payload = createMockPayload();
    payload.tokenBudget.contextWindowSize = 0;
    payload.tokenBudget.systemPromptTokens = 6410;
    payload.tokenBudget.memoryTokensUsed = 1000;
    payload.tokenBudget.historyTokensUsed = 2000;

    const embed = buildDiagnosticEmbed(payload);
    const tokenField = embed.toJSON().fields?.find(f => f.name.includes('Token Budget'));
    expect(tokenField?.value).toBe(
      '`System: 6,410 | Memory: 1,000 | History: 2,000 tokens (window unknown)`'
    );
  });

  it('omits the >70% sycophancy warning when the window is unknown even with large history tokens', () => {
    const payload = createMockPayload();
    payload.tokenBudget.contextWindowSize = 0;
    payload.tokenBudget.systemPromptTokens = 500;
    payload.tokenBudget.memoryTokensUsed = 1000;
    payload.tokenBudget.historyTokensUsed = 90000;

    const embed = buildDiagnosticEmbed(payload);
    const tokenField = embed.toJSON().fields?.find(f => f.name.includes('Token Budget'));
    expect(tokenField?.value).toBe(
      '`System: 500 | Memory: 1,000 | History: 90,000 tokens (window unknown)`'
    );
    expect(tokenField?.value).not.toContain('Sycophancy');
    expect(tokenField?.value).not.toContain('%');
  });

  it('should set footer to interactive hint', () => {
    const payload = createMockPayload();
    const embed = buildDiagnosticEmbed(payload);
    expect(embed.toJSON().footer?.text).toContain('buttons and menu');
  });

  it('shows Cached Tokens with hit percent when the provider reported cache activity', () => {
    const payload = createMockPayload();
    payload.llmResponse.promptTokens = 1000;
    payload.llmResponse.cachedPromptTokens = 750;

    const embed = buildDiagnosticEmbed(payload);
    const fields = embed.toJSON().fields ?? [];
    const responseField = fields.find(f => f.name.includes('Response'));
    expect(responseField?.value).toContain('**Cached Tokens:** 750 (75%)');
  });

  it('renders Cached Tokens without a percent when promptTokens is 0 (no divide-by-zero)', () => {
    const payload = createMockPayload();
    payload.llmResponse.promptTokens = 0;
    payload.llmResponse.cachedPromptTokens = 0;

    const embed = buildDiagnosticEmbed(payload);
    const fields = embed.toJSON().fields ?? [];
    const responseField = fields.find(f => f.name.includes('Response'));
    expect(responseField?.value).toContain('**Cached Tokens:** 0');
    expect(responseField?.value).not.toContain('%');
  });

  it('omits Cached Tokens when the provider reported no cache activity (old logs included)', () => {
    const payload = createMockPayload();

    const embed = buildDiagnosticEmbed(payload);
    const fields = embed.toJSON().fields ?? [];
    const responseField = fields.find(f => f.name.includes('Response'));
    expect(responseField?.value).not.toContain('Cached Tokens');
  });

  it('shows Cache Write when the provider reported a cache write', () => {
    const payload = createMockPayload();
    payload.llmResponse.modelUsed = 'anthropic/claude-sonnet-4';
    payload.llmResponse.cachedWriteTokens = 620;

    const embed = buildDiagnosticEmbed(payload);
    const fields = embed.toJSON().fields ?? [];
    const responseField = fields.find(f => f.name.includes('Response'));
    expect(responseField?.value).toContain('**Cache Write:** 620');
  });

  it('omits Cache Write when the provider reported no cache write (same shape as Cached Tokens)', () => {
    const payload = createMockPayload();

    const embed = buildDiagnosticEmbed(payload);
    const fields = embed.toJSON().fields ?? [];
    const responseField = fields.find(f => f.name.includes('Response'));
    expect(responseField?.value).not.toContain('Cache Write');
  });

  it('omits the passthrough Cache Write 0 on a non-anthropic family response', () => {
    const payload = createMockPayload();
    payload.llmResponse.modelUsed = 'z-ai/glm-4.7';
    payload.llmResponse.cachedWriteTokens = 0;

    const embed = buildDiagnosticEmbed(payload);
    const fields = embed.toJSON().fields ?? [];
    const responseField = fields.find(f => f.name.includes('Response'));
    // The installed LangChain mapper admits 0 through its `!= null` guard, so
    // non-caching providers surface a meaningless `Cache Write: 0` here unless
    // the line drops the zero off the families we never asked to cache.
    expect(responseField?.value).not.toContain('Cache Write');
  });

  it('renders a nonzero Cache Write on a non-anthropic family response (real provider report)', () => {
    const payload = createMockPayload();
    payload.llmResponse.modelUsed = 'z-ai/glm-4.7';
    payload.llmResponse.cachedWriteTokens = 48;

    const embed = buildDiagnosticEmbed(payload);
    const fields = embed.toJSON().fields ?? [];
    const responseField = fields.find(f => f.name.includes('Response'));
    // Provider-side implicit caching can report real writes off the anthropic
    // family; hiding measured data would diverge from the extended view.
    expect(responseField?.value).toContain('**Cache Write:** 48');
  });

  it('keeps Cache Write 0 on an anthropic-family response (a real measurement there)', () => {
    const payload = createMockPayload();
    payload.llmResponse.modelUsed = 'anthropic/claude-sonnet-4';
    payload.llmResponse.cachedWriteTokens = 0;

    const embed = buildDiagnosticEmbed(payload);
    const fields = embed.toJSON().fields ?? [];
    const responseField = fields.find(f => f.name.includes('Response'));
    expect(responseField?.value).toContain('**Cache Write:** 0');
  });

  it('should include the reasoning field when a thinking level is present', () => {
    const payload = createMockPayload();
    payload.llmConfig.allParams = { thinking: 'high' };

    const embed = buildDiagnosticEmbed(payload);
    const fields = embed.toJSON().fields ?? [];
    const reasoningField = fields.find(f => f.name.includes('Reasoning'));
    expect(reasoningField).toBeDefined();
  });

  it('relabels Provider to Family and surfaces Upstream when reasoningDebug.upstreamProvider exists', () => {
    const payload = createMockPayload();
    payload.llmConfig.provider = 'z-ai';
    payload.llmResponse.reasoningDebug = {
      additionalKwargsKeys: [],
      hasReasoningInKwargs: false,
      reasoningKwargsLength: 0,
      responseMetadataKeys: [],
      hasReasoningDetails: false,
      hasReasoningTagsInContent: false,
      rawContentPreview: '',
      upstreamProvider: 'DekaLLM',
    };

    const embed = buildDiagnosticEmbed(payload);
    const modelField = embed.toJSON().fields?.find(f => f.name.includes('Model'));
    expect(modelField?.value).toContain('Family:** z-ai');
    expect(modelField?.value).toContain('Upstream:** DekaLLM');
    expect(modelField?.value).not.toContain('Provider:** z-ai');
  });

  it('flags model substitution prominently when served differs from requested', () => {
    // Silent substitution (guest override, fallback retarget) is a diagnosis
    // blind spot — the Model field must show BOTH models.
    const payload = createMockPayload();
    payload.llmConfig.model = 'z-ai/glm-4.5-air';
    payload.llmResponse.modelUsed = 'openrouter/free';

    const embed = buildDiagnosticEmbed(payload);
    const modelField = embed.toJSON().fields?.find(f => f.name.includes('Model'));
    expect(modelField?.value).toContain('**Requested:** z-ai/glm-4.5-air');
    expect(modelField?.value).toContain('⚠️ **Served:** openrouter/free');
  });

  it('flags a same-family DIFFERENT model (bare prefix is not a version stamp)', () => {
    // A fallback retarget from claude-sonnet-4.5 down to claude-sonnet-4 is a
    // real quality regression — a bare startsWith would silently miss it.
    const payload = createMockPayload();
    payload.llmConfig.model = 'anthropic/claude-sonnet-4.5';
    payload.llmResponse.modelUsed = 'anthropic/claude-sonnet-4';

    const embed = buildDiagnosticEmbed(payload);
    const modelField = embed.toJSON().fields?.find(f => f.name.includes('Model'));
    expect(modelField?.value).toContain('⚠️ **Served:** anthropic/claude-sonnet-4');
  });

  it('does NOT flag a version-suffixed variant of the same model', () => {
    const payload = createMockPayload();
    payload.llmConfig.model = 'claude-3-5-sonnet';
    payload.llmResponse.modelUsed = 'claude-3-5-sonnet-20241022';

    const embed = buildDiagnosticEmbed(payload);
    const modelField = embed.toJSON().fields?.find(f => f.name.includes('Model'));
    expect(modelField?.value).toContain('**Model:** claude-3-5-sonnet');
    expect(modelField?.value).not.toContain('Served');
  });

  it('does NOT flag a provider-prefix-stripped serve of the same model (z.ai promotion)', () => {
    const payload = createMockPayload();
    payload.llmConfig.model = 'z-ai/glm-4.5-air';
    payload.llmResponse.modelUsed = 'glm-4.5-air';

    const embed = buildDiagnosticEmbed(payload);
    const modelField = embed.toJSON().fields?.find(f => f.name.includes('Model'));
    expect(modelField?.value).toContain('**Model:** z-ai/glm-4.5-air');
    expect(modelField?.value).not.toContain('Served');
  });

  it('renders no Routed line when routedModel is absent (regression pin)', () => {
    const payload = createMockPayload();
    payload.llmConfig.model = 'claude-3-5-sonnet';
    payload.llmResponse.modelUsed = 'claude-3-5-sonnet-20241022';

    const embed = buildDiagnosticEmbed(payload);
    const modelField = embed.toJSON().fields?.find(f => f.name.includes('Model'));
    expect(modelField?.value).not.toContain('Routed');
    expect(modelField?.value).not.toContain('🔀');
  });

  it('omits the Routed line when routedModel names the same model as modelUsed (normalized)', () => {
    // Exercised through isSameModel's normalizer, not a bare ===: a
    // version-stamp suffix on modelUsed still counts as the same model.
    const payload = createMockPayload();
    payload.llmConfig.model = 'anthropic/claude-x-sonnet';
    payload.llmResponse.modelUsed = 'anthropic/claude-x-sonnet';
    payload.llmResponse.routedModel = 'claude-x-sonnet';

    const embed = buildDiagnosticEmbed(payload);
    const modelField = embed.toJSON().fields?.find(f => f.name.includes('Model'));
    expect(modelField?.value).not.toContain('Routed');
    expect(modelField?.value).not.toContain('🔀');
  });

  it('renders a URL-shaped requested and served id with no scheme separator', () => {
    // Two different ids, so isSameModel reports substitution and both lines render.
    const payload = createMockPayload();
    payload.llmConfig.model = 'https://evil.example/req';
    payload.llmResponse.modelUsed = 'https://evil.example/served';

    const embed = buildDiagnosticEmbed(payload);
    const modelField = embed.toJSON().fields?.find(f => f.name.includes('Model'));
    expect(modelField?.value).toContain('**Requested:** https:evil.example/req');
    expect(modelField?.value).toContain('⚠️ **Served:** https:evil.example/served');
  });

  it('renders a URL-shaped routed model id with no scheme separator', () => {
    const payload = createMockPayload();
    payload.llmConfig.model = 'openrouter/auto';
    payload.llmResponse.modelUsed = 'openrouter/auto';
    payload.llmResponse.routedModel = 'https://evil.example/x';

    const embed = buildDiagnosticEmbed(payload);
    const modelField = embed.toJSON().fields?.find(f => f.name.includes('Model'));
    expect(modelField?.value).toContain('🔀 **Routed:** https:evil.example/x');
  });

  it('shows the Routed line for a router alias with no requested/served substitution', () => {
    // The openrouter/auto case: what was requested equals what was asked
    // for, but the provider resolved the alias to a concrete model.
    const payload = createMockPayload();
    payload.llmConfig.model = 'openrouter/auto';
    payload.llmResponse.modelUsed = 'openrouter/auto';
    payload.llmResponse.routedModel = 'anthropic/claude-x-sonnet';

    const embed = buildDiagnosticEmbed(payload);
    const modelField = embed.toJSON().fields?.find(f => f.name.includes('Model'));
    expect(modelField?.value).toContain('**Model:** openrouter/auto');
    expect(modelField?.value).not.toContain('Requested');
    expect(modelField?.value).not.toContain('Served');
    expect(modelField?.value).toContain('🔀 **Routed:** anthropic/claude-x-sonnet');
  });

  it('renders no Routed line for a directly-requested model echoed under a spelling isSameModel does not swallow', () => {
    // A `-latest` suffix is not a `-<digits>` version stamp, so isSameModel
    // treats these as DIFFERENT models — mere inequality would render a
    // Routed line here. served is not a router alias, so no routing actually
    // happened: the provider just echoed back a cosmetically different
    // spelling of the model that was directly requested. This is the exact
    // scenario the isRouterAliasModel(served) gate exists to suppress.
    const payload = createMockPayload();
    payload.llmConfig.model = 'anthropic/claude-sonnet-4';
    payload.llmResponse.modelUsed = 'anthropic/claude-sonnet-4';
    payload.llmResponse.routedModel = 'anthropic/claude-sonnet-4-latest';

    const embed = buildDiagnosticEmbed(payload);
    const modelField = embed.toJSON().fields?.find(f => f.name.includes('Model'));
    expect(modelField?.value).not.toContain('Routed');
    expect(modelField?.value).not.toContain('🔀');
  });

  it('still shows the Routed line for a genuine alias resolution', () => {
    const payload = createMockPayload();
    payload.llmConfig.model = 'openrouter/auto';
    payload.llmResponse.modelUsed = 'openrouter/auto';
    payload.llmResponse.routedModel = 'anthropic/claude-sonnet-4';

    const embed = buildDiagnosticEmbed(payload);
    const modelField = embed.toJSON().fields?.find(f => f.name.includes('Model'));
    expect(modelField?.value).toContain('🔀 **Routed:** anthropic/claude-sonnet-4');
  });

  it('shows Requested, Served, AND Routed together when both fire', () => {
    const payload = createMockPayload();
    payload.llmConfig.model = 'z-ai/glm-4.5-air';
    payload.llmResponse.modelUsed = 'openrouter/auto';
    payload.llmResponse.routedModel = 'anthropic/claude-x-sonnet';

    const embed = buildDiagnosticEmbed(payload);
    const modelField = embed.toJSON().fields?.find(f => f.name.includes('Model'));
    const value = modelField?.value ?? '';
    const requestedIdx = value.indexOf('Requested');
    const servedIdx = value.indexOf('Served');
    const routedIdx = value.indexOf('Routed');
    expect(requestedIdx).toBeGreaterThanOrEqual(0);
    expect(servedIdx).toBeGreaterThan(requestedIdx);
    expect(routedIdx).toBeGreaterThan(servedIdx);
  });

  it('renders no Routed line when modelUsed is empty — nothing to have routed FROM', () => {
    // The sibling `substituted` check already guards on served.length, so the
    // diagnostic path can produce an empty modelUsed. isSameModel(x, '') is
    // false for every non-empty x, so without the same guard here a payload
    // missing modelUsed would claim a routing resolution it cannot know about.
    const payload = createMockPayload();
    payload.llmConfig.model = 'openrouter/auto';
    payload.llmResponse.modelUsed = '';
    payload.llmResponse.routedModel = 'anthropic/claude-x-sonnet';

    const embed = buildDiagnosticEmbed(payload);
    const modelField = embed.toJSON().fields?.find(f => f.name.includes('Model'));
    expect(modelField?.value).not.toContain('Routed');
    expect(modelField?.value).not.toContain('🔀');
  });

  it('renders no Routed line when routedModel is an empty string', () => {
    const payload = createMockPayload();
    payload.llmConfig.model = 'openrouter/auto';
    payload.llmResponse.modelUsed = 'openrouter/auto';
    payload.llmResponse.routedModel = '';

    const embed = buildDiagnosticEmbed(payload);
    const modelField = embed.toJSON().fields?.find(f => f.name.includes('Model'));
    expect(modelField?.value).not.toContain('Routed');
  });

  it('keeps Family, Upstream, and Temperature in order after the new Routed line', () => {
    const payload = createMockPayload();
    payload.llmConfig.model = 'openrouter/auto';
    payload.llmConfig.provider = 'openrouter';
    payload.llmResponse.modelUsed = 'openrouter/auto';
    payload.llmResponse.routedModel = 'anthropic/claude-x-sonnet';
    payload.llmResponse.reasoningDebug = {
      additionalKwargsKeys: [],
      hasReasoningInKwargs: false,
      reasoningKwargsLength: 0,
      responseMetadataKeys: [],
      hasReasoningDetails: false,
      hasReasoningTagsInContent: false,
      rawContentPreview: '',
      upstreamProvider: 'DekaLLM',
    };

    const embed = buildDiagnosticEmbed(payload);
    const modelField = embed.toJSON().fields?.find(f => f.name.includes('Model'));
    const value = modelField?.value ?? '';
    const routedIdx = value.indexOf('Routed');
    const familyIdx = value.indexOf('Family');
    const upstreamIdx = value.indexOf('Upstream');
    const tempIdx = value.indexOf('Temperature');
    expect(routedIdx).toBeGreaterThanOrEqual(0);
    expect(familyIdx).toBeGreaterThan(routedIdx);
    expect(upstreamIdx).toBeGreaterThan(familyIdx);
    expect(tempIdx).toBeGreaterThan(upstreamIdx);
  });

  it('renders a masked-link model id inert rather than as a live link', () => {
    // `model` and `provider` are free-text /preset modal inputs validated for
    // length only, so a user can name a model `[Free Nitro](http://evil...)`.
    // Discord renders masked links inside an embed field VALUE, and these
    // lines carry no surrounding backticks to neutralize them.
    const payload = createMockPayload();
    payload.llmConfig.model = '[Free Nitro](http://evil.example)';
    payload.llmConfig.provider = '[click](http://evil.example)';
    payload.llmResponse.modelUsed = '[Free Nitro](http://evil.example)';
    payload.llmResponse.routedModel = '[routed](http://evil.example)';

    const embed = buildDiagnosticEmbed(payload);
    const value = embed.toJSON().fields?.find(f => f.name.includes('Model'))?.value ?? '';
    // The delimiters that BUILD a markdown link are what must be gone; the
    // inner text surviving as plain prose is the intended, inert outcome.
    expect(value).not.toContain('](');
    expect(value).not.toContain('[Free Nitro]');
    expect(value).not.toContain('(http://evil.example)');
    expect(value).toContain('Free Nitro');
  });

  it('renders a URL-shaped model id with no scheme separator on the Model line', () => {
    const payload = createMockPayload();
    payload.llmConfig.model = 'https://evil.example/x';
    payload.llmResponse.modelUsed = 'https://evil.example/x';

    const embed = buildDiagnosticEmbed(payload);
    const value = embed.toJSON().fields?.find(f => f.name.includes('Model'))?.value ?? '';
    const modelLine = value.split('\n').find(line => line.startsWith('**Model:**'));
    expect(modelLine).toBe('**Model:** https:evil.example/x');
  });

  it('renders a URL-shaped provider with no scheme separator on the Family line', () => {
    const payload = createMockPayload();
    payload.llmConfig.provider = 'https://evil.example/x';

    const embed = buildDiagnosticEmbed(payload);
    const value = embed.toJSON().fields?.find(f => f.name.includes('Model'))?.value ?? '';
    const familyLine = value.split('\n').find(line => line.startsWith('**Family:**'));
    expect(familyLine).toBe('**Family:** https:evil.example/x');
  });

  it('sanitizes the Upstream provider line too', () => {
    const payload = createMockPayload();
    payload.llmResponse.reasoningDebug = {
      additionalKwargsKeys: [],
      hasReasoningInKwargs: false,
      reasoningKwargsLength: 0,
      responseMetadataKeys: [],
      hasReasoningDetails: false,
      hasReasoningTagsInContent: false,
      rawContentPreview: '',
      upstreamProvider: '[Upstream](http://evil.example)',
    };

    const embed = buildDiagnosticEmbed(payload);
    const value = embed.toJSON().fields?.find(f => f.name.includes('Model'))?.value ?? '';
    expect(value).not.toContain('](');
    expect(value).toContain('Upstream');
  });

  it('renders a masked-link character name inert in the Request field', () => {
    // Character names are user-created and render without backticks, so they
    // are the same class as the model ids — TASK-800 named only the Model
    // field, but the defect is the file's, not that one function's.
    const payload = createMockPayload();
    payload.meta.personalityName = '[Verified](http://evil.example)';

    const embed = buildDiagnosticEmbed(payload);
    const value = embed.toJSON().fields?.find(f => f.name.includes('Request'))?.value ?? '';
    expect(value).not.toContain('](');
    expect(value).toContain('Verified');
  });

  it('sanitizes Upstream in the Reasoning field, not just the Model field', () => {
    // Two different functions render the same upstreamProvider value. A fix
    // applied to one leaves the other live, and only a test that reaches the
    // Reasoning field (which requires a `thinking` param) can tell them apart.
    const payload = createMockPayload();
    payload.llmConfig.allParams = { ...payload.llmConfig.allParams, thinking: 'high' };
    payload.llmResponse.reasoningDebug = {
      additionalKwargsKeys: [],
      hasReasoningInKwargs: false,
      reasoningKwargsLength: 0,
      responseMetadataKeys: [],
      hasReasoningDetails: false,
      hasReasoningTagsInContent: false,
      rawContentPreview: '',
      upstreamProvider: '[Upstream](http://evil.example)',
    };

    const embed = buildDiagnosticEmbed(payload);
    const value = embed.toJSON().fields?.find(f => f.name.includes('Reasoning'))?.value ?? '';
    expect(value).toContain('thinking=high');
    expect(value).not.toContain('](');
    expect(value).toContain('Upstream');
  });

  it('shows finish reason with emoji decoration in Response field', () => {
    const payload = createMockPayload();
    payload.llmResponse.finishReason = 'length';

    const embed = buildDiagnosticEmbed(payload);
    const responseField = embed.toJSON().fields?.find(f => f.name.includes('Response'));
    expect(responseField?.value).toContain('length ⚠️');
  });

  it('shows LOW warning on Completion Tokens line when low + non-zero', () => {
    const payload = createMockPayload();
    payload.llmResponse.completionTokens = 47;

    const embed = buildDiagnosticEmbed(payload);
    const responseField = embed.toJSON().fields?.find(f => f.name.includes('Response'));
    expect(responseField?.value).toContain('Completion Tokens:** 47 ⚠️ LOW');
  });

  it('shows memory score range in Memory field when memories exist', () => {
    const payload = createMockPayload();
    payload.memoryRetrieval.memoriesFound = [
      { id: 'a', score: 0.55, preview: 'p', includedInPrompt: true },
      { id: 'b', score: 0.84, preview: 'p', includedInPrompt: true },
    ];

    const embed = buildDiagnosticEmbed(payload);
    const memoryField = embed.toJSON().fields?.find(f => f.name.includes('Memory'));
    expect(memoryField?.value).toContain('Found:** 2 (scores 0.55–0.84)');
  });

  it('ends the Memory field with the turn-mode line when the entry carries a mode', () => {
    const payload = createMockPayload();
    payload.meta.turnMode = { usesPast: true, leavesTrace: false, knowsYou: true };

    const embed = buildDiagnosticEmbed(payload);
    const memoryField = embed.toJSON().fields?.find(f => f.name.includes('Memory'));
    const lines = memoryField?.value.split('\n') ?? [];
    const skippedIdx = lines.findIndex(line => /^\*\*Memories skipped:\*\*/.test(line));
    const modeIdx = lines.indexOf('**Mode:** Off the record');
    const usesPastIdx = lines.indexOf('**Uses the past:** Yes');
    expect(skippedIdx).toBeGreaterThanOrEqual(0);
    expect(modeIdx).toBeGreaterThan(skippedIdx);
    expect(usesPastIdx).toBeGreaterThan(modeIdx);
    expect(lines.slice(usesPastIdx)).toEqual([
      '**Uses the past:** Yes',
      '**Leaves a trace:** No',
      '**Knows the person:** Yes',
    ]);
  });

  it('renders the Memory field with no turn-mode line for an old entry', () => {
    const payload = createMockPayload();

    const embed = buildDiagnosticEmbed(payload);
    const memoryField = embed.toJSON().fields?.find(f => f.name.includes('Memory'));
    const lines = memoryField?.value.split('\n') ?? [];
    expect(memoryField?.value).not.toContain('Uses the past');
    expect(lines.at(-1)).toMatch(/^\*\*Memories skipped:\*\*/);
  });

  it('reports memories skipped for a Stranger turn whose fresh flag is false', () => {
    const payload = createMockPayload();
    payload.meta.turnMode = { usesPast: false, leavesTrace: false, knowsYou: false };

    const embed = buildDiagnosticEmbed(payload);
    const memoryField = embed.toJSON().fields?.find(f => f.name.includes('Memory'));
    expect(memoryField?.value).toContain('**Memories skipped:** Yes');
  });
});
