import { describe, it, expect } from 'vitest';
import { MessageFlags } from 'discord.js';
import type {
  DiagnosticPayload,
  DiagnosticPromptSection,
  PipelineStep,
} from '@tzurot/common-types/types/diagnostic';
import {
  buildPipelineHealthView,
  buildInputView,
  buildMessagesView,
  buildGenerationParamsView,
  buildPostProcessingView,
  buildCacheView,
} from './extendedViews.js';
import { payloadForViewer } from './maskHeaderIdTags.js';
import type { ViewContext } from './viewContext.js';

const OWNER_CTX: ViewContext = { canViewCharacter: true, isBotOwner: true };
const NON_OWNER_CTX: ViewContext = { canViewCharacter: false, isBotOwner: false };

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
      searchQuery: null,
    },
    memoryRetrieval: { memoriesFound: [], freshModeEnabled: false },
    tokenBudget: {
      contextWindowSize: 128000,
      systemPromptTokens: 4000,
      memoryTokensUsed: 0,
      historyTokensUsed: 0,
      memoriesDropped: 0,
      historyMessagesDropped: 0,
    },
    assembledPrompt: { messages: [], totalTokenEstimate: 0 },
    llmConfig: {
      model: 'z-ai/glm-4.7',
      provider: 'openrouter',
      allParams: {},
    },
    llmResponse: {
      rawContent: 'Hello!',
      finishReason: 'stop',
      promptTokens: 100,
      completionTokens: 47,
      modelUsed: 'z-ai/glm-4.7',
    },
    postProcessing: {
      transformsApplied: [],
      duplicateDetected: false,
      thinkingExtracted: false,
      thinkingContent: null,
      artifactsStripped: [],
      finalContent: 'Hello!',
    },
    timing: { totalDurationMs: 9600 },
    ...overrides,
  };
}

describe('buildPipelineHealthView', () => {
  it('renders a markdown checklist when pipelineSteps are present', () => {
    const steps: PipelineStep[] = [
      { name: 'duplicate_removal', status: 'success', reason: 'removed 6 chars' },
      { name: 'thinking_extraction', status: 'skipped', reason: 'no reasoning content found' },
      { name: 'artifact_strip', status: 'error', reason: 'regex failed' },
    ];

    const payload = createMockPayload({
      postProcessing: {
        transformsApplied: ['duplicate_removal'],
        duplicateDetected: true,
        thinkingExtracted: false,
        thinkingContent: null,
        artifactsStripped: [],
        finalContent: 'Hi',
        pipelineSteps: steps,
      },
    });

    const result = buildPipelineHealthView(payload, 'req-1', OWNER_CTX);
    expect(result.files).toBeUndefined();
    const text = result.embeds![0].data.description ?? '';

    expect(result.embeds![0].data.title).toBe('🩺 Pipeline Health');
    // Two lines per step: emoji + name, then the reason as a subtext line
    expect(text).toContain('✅ `duplicate_removal`');
    expect(text).toContain('-# removed 6 chars');
    expect(text).toContain('⏭️ `thinking_extraction`');
    expect(text).toContain('-# no reasoning content found');
    expect(text).toContain('❌ `artifact_strip`');
    expect(text).toContain('-# regex failed');
    const content = result.embeds![0].data.fields?.find(f => f.name === 'Content');
    expect(content).toBeDefined();
  });

  it('neutralizes embedded triple-backticks in step reasons', () => {
    // Reasons can carry content-derived text; a ``` inside one must not
    // close the table fence or mis-pair splitMessage's code-block detection.
    const payload = createMockPayload({
      postProcessing: {
        transformsApplied: [],
        duplicateDetected: false,
        thinkingExtracted: false,
        thinkingContent: null,
        artifactsStripped: [],
        finalContent: 'Hi',
        pipelineSteps: [
          { name: 'artifact_strip', status: 'error', reason: 'choked on ```xml block```' },
        ],
      },
    });

    const result = buildPipelineHealthView(payload, 'req-1', OWNER_CTX);
    const text = result.embeds![0].data.description ?? '';

    // No fence wraps the steps anymore — a raw ``` in a reason would OPEN a
    // block mid-description, so the neutralizer must leave zero raw runs
    expect(text.match(/```/g)).toBeNull();
    expect(text.replace(/\u200b/g, '')).toContain('choked on ```xml block```');
  });

  it('falls back to transformsApplied when pipelineSteps is missing (legacy log)', () => {
    const payload = createMockPayload({
      postProcessing: {
        transformsApplied: ['duplicate_removal', 'thinking_extraction'],
        duplicateDetected: true,
        thinkingExtracted: true,
        thinkingContent: 'Plan',
        artifactsStripped: [],
        finalContent: 'Hi',
        // pipelineSteps intentionally omitted
      },
    });

    const result = buildPipelineHealthView(payload, 'req-2', OWNER_CTX);
    const text = result.embeds![0].data.description ?? '';

    expect(text).toContain('predates structured pipeline step tracking');
    expect(text).toContain('- ✅ `duplicate_removal`');
    expect(text).toContain('- ✅ `thinking_extraction`');
  });

  it('reports "No transforms applied" when both pipelineSteps and transformsApplied are empty', () => {
    const payload = createMockPayload(); // default postProcessing has empty arrays
    const result = buildPipelineHealthView(payload, 'req-3', OWNER_CTX);
    const text = result.embeds![0].data.description ?? '';
    expect(text).toContain('No transforms applied');
  });

  it('surfaces final content / thinking length / artifacts in the Context section', () => {
    const payload = createMockPayload({
      postProcessing: {
        transformsApplied: [],
        duplicateDetected: false,
        thinkingExtracted: true,
        thinkingContent: 'a'.repeat(1063),
        artifactsStripped: ['<reasoning>'],
        finalContent: 'a'.repeat(2048),
        pipelineSteps: [],
      },
    });

    const result = buildPipelineHealthView(payload, 'req-4', OWNER_CTX);
    const content = result.embeds![0].data.fields?.find(f => f.name === 'Content');
    expect(content?.value).toContain('**Final:** 2,048 chars');
    expect(content?.value).toContain('**Thinking:** 1,063 chars');
    expect(content?.value).toContain('**Artifacts stripped:** <reasoning>');
  });

  it('distinguishes empty pipelineSteps (new log, no steps) from missing pipelineSteps (legacy log)', () => {
    const newLogEmpty = createMockPayload({
      postProcessing: {
        transformsApplied: ['duplicate_removal'],
        duplicateDetected: true,
        thinkingExtracted: false,
        thinkingContent: null,
        artifactsStripped: [],
        finalContent: 'Hi',
        pipelineSteps: [],
      },
    });

    const result = buildPipelineHealthView(newLogEmpty, 'req-empty', OWNER_CTX);
    const text = result.embeds![0].data.description ?? '';

    expect(text).toContain('No pipeline steps recorded');
    // Should NOT show the legacy-log fallback message — this log is new, just empty
    expect(text).not.toContain('predates structured pipeline step tracking');
  });
});

describe('buildInputView', () => {
  it('renders all populated input sections as capped chunked text', () => {
    const payload = createMockPayload({
      inputProcessing: {
        rawUserMessage: 'What is the weather?',
        attachmentDescriptions: [
          {
            description: 'a photo of a cat',
            attribution: { model: 'qwen/qwen3.5-397b-a17b', fromCache: false },
          },
          { description: 'an audio clip', attribution: null },
        ],
        voiceTranscript: 'what is the weather',
        referencedMessageIds: ['111', '222'],
        referencedMessagesContent: ['first referenced', 'second referenced'],
        searchQuery: 'weather',
      },
    });

    const result = buildInputView(payload, 'req-1', OWNER_CTX);

    const text = result.chunkedText?.text ?? '';
    expect(text).toContain('### Raw user message');
    expect(text).toContain('What is the weather?');
    expect(text).toContain('### Attachments (2)');
    expect(text).toContain('1. a photo of a cat');
    expect(text).toContain('Model: qwen/qwen3.5-397b-a17b');
    expect(text).toContain('2. an audio clip');
    expect(text).toContain('### Voice transcript');
    expect(text).toContain('### Referenced messages');
    expect(text).toContain('`111`');
    expect(text).toContain('### Memory search query');
    expect(result.chunkedText?.maxChunks).toBe(10);
    expect(result.chunkedText?.overflowFilename).toBe('input-full.txt');
  });

  it('fence-escapes the transcript and search query (content-derived text)', () => {
    const payload = createMockPayload({
      inputProcessing: {
        rawUserMessage: 'hi',
        attachmentDescriptions: [],
        voiceTranscript: 'spoke ``` fence',
        referencedMessageIds: [],
        referencedMessagesContent: [],
        searchQuery: 'pasted ``` code',
      },
    });

    const text = buildInputView(payload, 'req-1', OWNER_CTX).chunkedText?.text ?? '';

    // A raw triple-backtick run would desync splitMessage's code-block
    // pairing; the escape interleaves zero-width spaces.
    expect(text).not.toContain('spoke ``` fence');
    expect(text).not.toContain('pasted ``` code');
    expect(text).toContain('spoke `\u200b`\u200b` fence');
  });

  it('omits absent sections entirely', () => {
    const result = buildInputView(createMockPayload(), 'req-1', OWNER_CTX);

    const text = result.chunkedText?.text ?? '';
    expect(text).toContain('### Raw user message');
    expect(text).not.toContain('### Attachments');
    expect(text).not.toContain('### Voice transcript');
    expect(text).not.toContain('### Referenced messages');
    expect(text).not.toContain('### Memory search query');
  });

  it('renders a legacy bare-string attachment entry alongside a current object entry', () => {
    // Models an unvalidated JSONB read-back of a row written before the
    // { description, attribution } shape shipped: the array can mix a
    // bare string with the current object shape.
    const legacyMixedDescriptions = [
      'a legacy description',
      {
        description: 'a photo of a cat',
        attribution: { model: 'openrouter/auto', fromCache: false },
      },
    ] as unknown as DiagnosticPayload['inputProcessing']['attachmentDescriptions'];

    const payload = createMockPayload({
      inputProcessing: {
        rawUserMessage: 'What is in these?',
        attachmentDescriptions: legacyMixedDescriptions,
        voiceTranscript: null,
        referencedMessageIds: [],
        referencedMessagesContent: [],
        searchQuery: null,
      },
    });

    const text = buildInputView(payload, 'req-1', OWNER_CTX).chunkedText?.text ?? '';

    expect(text).toContain('1. a legacy description');
    expect(text).toContain('2. a photo of a cat');
    expect(text).toContain('Model: openrouter/auto');
  });
});

describe('buildGenerationParamsView', () => {
  it('renders model, provider, set knobs, and inline allParams', () => {
    const payload = createMockPayload({
      llmConfig: {
        model: 'z-ai/glm-4.7',
        provider: 'openrouter',
        temperature: 0.9,
        topP: 0.95,
        maxTokens: 4000,
        allParams: { seed: 42, minP: 0.05 },
      },
    });

    const result = buildGenerationParamsView(payload, 'req-1', OWNER_CTX);
    const embed = result.embeds?.[0].toJSON();

    expect(embed?.description).toContain('`z-ai/glm-4.7`');
    expect(embed?.description).toContain('openrouter');
    expect(embed?.description).toContain('**Temperature:** 0.9');
    expect(embed?.description).toContain('**Top-p:** 0.95');
    expect(embed?.description).not.toContain('Top-k');
    expect(embed?.fields?.[0].value).toContain('"seed": 42');
  });

  it('renders a backtick-bearing model as one inert span and strips a masked-link provider', () => {
    const payload = createMockPayload({
      llmConfig: {
        model: 'a`[Free](http://evil.example)`b',
        provider: '[x](http://evil.example)',
        allParams: {},
      },
    });

    const result = buildGenerationParamsView(payload, 'req-1', OWNER_CTX);
    const description = result.embeds?.[0].toJSON().description;

    expect(description).toContain('**Model:** `a[Free](http://evil.example)b`');
    expect(description).toContain('**Provider:** xhttp:evil.example');
  });

  it('notes when no sampling overrides are set and defers a huge allParams to Full JSON', () => {
    const result = buildGenerationParamsView(
      createMockPayload({
        llmConfig: {
          model: 'm',
          provider: 'p',
          allParams: { blob: 'x'.repeat(1200) },
        },
      }),
      'req-1',
      OWNER_CTX
    );
    const embed = result.embeds?.[0].toJSON();

    expect(embed?.description).toContain('No sampling overrides set');
    expect(embed?.fields?.[0].value).toContain('Full JSON');
  });
});

describe('buildPostProcessingView', () => {
  it('renders raw and final sections when post-processing changed the content', () => {
    const payload = createMockPayload({
      llmResponse: {
        rawContent: '<think>hmm</think>Hello!',
        finishReason: 'stop',
        promptTokens: 100,
        completionTokens: 47,
        modelUsed: 'm',
      },
    });

    const result = buildPostProcessingView(payload, 'req-1', OWNER_CTX);

    const text = result.chunkedText?.text ?? '';
    expect(text).toContain('### Raw model output');
    expect(text).toContain('<think>hmm</think>');
    expect(text).toContain('### Final after post-processing');
    expect(result.chunkedText?.maxChunks).toBe(3);
  });

  it('collapses to a single section when raw and final are identical', () => {
    const result = buildPostProcessingView(createMockPayload(), 'req-1', OWNER_CTX);

    const text = result.chunkedText?.text ?? '';
    expect(text).toContain('post-processing changed nothing');
    expect(text).not.toContain('### Raw model output');
  });
});

const SECTIONS: DiagnosticPromptSection[] = [
  { id: 'chat_log', tier: 'H', chars: 4200, offset: 900 },
  { id: 'system_identity', tier: 'S0', chars: 600, offset: 0 },
  { id: 'persona_card', tier: 'S1', chars: 300, offset: 600 },
];

function describeOf(result: ReturnType<typeof buildCacheView>): string {
  return result.embeds![0].data.description ?? '';
}

describe('buildCacheView', () => {
  it('renders cached vs total tokens, hit %, discount, and the section map', () => {
    const payload = createMockPayload({
      llmResponse: {
        ...createMockPayload().llmResponse,
        promptTokens: 10000,
        cachedPromptTokens: 6272,
        cacheDiscount: -0.0123,
      },
      assembledPrompt: {
        messages: [],
        totalTokenEstimate: 0,
        systemPromptSections: SECTIONS,
      },
    });

    const result = buildCacheView(payload, 'req-1', OWNER_CTX);
    const text = describeOf(result);

    expect(result.embeds![0].data.title).toBe('♻️ Cache');
    expect(text).toContain('**Prompt tokens:** 10,000');
    expect(text).toContain('**Cached:** 6,272 (63%)');
    expect(text).toContain('**Cache discount:** -0.0123');
    expect(text).toContain('**Prefix map** (3 sections)');
    // Rows carry id, tier, chars, offset.
    expect(text).toContain('system_identity');
    expect(text).toContain('chat_log');
    expect(text).toContain('4,200');
    expect(text).toContain('900');
  });

  it('orders section rows by offset regardless of payload order', () => {
    const payload = createMockPayload({
      assembledPrompt: { messages: [], totalTokenEstimate: 0, systemPromptSections: SECTIONS },
    });

    const text = describeOf(buildCacheView(payload, 'req-1', OWNER_CTX));
    const identityAt = text.indexOf('system_identity');
    const personaAt = text.indexOf('persona_card');
    const chatAt = text.indexOf('chat_log');
    expect(identityAt).toBeGreaterThan(-1);
    expect(identityAt).toBeLessThan(personaAt);
    expect(personaAt).toBeLessThan(chatAt);
  });

  it('does not mutate the payload section array while ordering', () => {
    const sections = [...SECTIONS];
    const payload = createMockPayload({
      assembledPrompt: { messages: [], totalTokenEstimate: 0, systemPromptSections: sections },
    });

    buildCacheView(payload, 'req-1', OWNER_CTX);
    expect(sections.map(section => section.id)).toEqual([
      'chat_log',
      'system_identity',
      'persona_card',
    ]);
  });

  it('omits the hit percentage and bar when promptTokens is 0', () => {
    const payload = createMockPayload({
      llmResponse: {
        ...createMockPayload().llmResponse,
        promptTokens: 0,
        cachedPromptTokens: 0,
      },
    });

    const text = describeOf(buildCacheView(payload, 'req-1', OWNER_CTX));
    expect(text).toContain('**Cached:** 0');
    expect(text).not.toContain('%');
    expect(text).not.toContain('NaN');
    expect(text).not.toContain('Hit ');
  });

  it('renders a negative cached count without throwing (bar clamps at 0%)', () => {
    const payload = createMockPayload({
      llmResponse: {
        ...createMockPayload().llmResponse,
        promptTokens: 1000,
        cachedPromptTokens: -50,
      },
    });

    // String.repeat throws on negative counts — the lower clamp is what keeps
    // the view's never-throws property against unvalidated provider data.
    const text = describeOf(buildCacheView(payload, 'req-1', OWNER_CTX));
    // Expect the count through the same formatter the renderer uses: under an
    // RTL runtime locale (he_IL) toLocaleString prefixes the minus with U+200E (probed on Node v24),
    // so a literal '-50' would pin the en_US output only (TASK-1658).
    expect(text).toContain(`**Cached:** ${(-50).toLocaleString()} (0%)`);
    expect(text).toContain(`Hit ${'░'.repeat(15)}   0%`);
  });

  it('hides the prefix map from non-owners while keeping cache totals visible', () => {
    const payload = createMockPayload({
      llmResponse: {
        ...createMockPayload().llmResponse,
        promptTokens: 10000,
        cachedPromptTokens: 6272,
      },
      assembledPrompt: {
        messages: [],
        totalTokenEstimate: 0,
        systemPromptSections: SECTIONS,
      },
    });

    const text = describeOf(
      buildCacheView(payload, 'req-1', { canViewCharacter: false, isBotOwner: false })
    );
    expect(text).toContain('**Cached:** 6,272 (63%)');
    expect(text).toContain('🔒');
    expect(text).not.toContain('system_identity');
    expect(text).not.toContain('chat_log');
  });

  it('clamps the hit bar at 100% when a provider reports cached > prompt tokens', () => {
    const payload = createMockPayload({
      llmResponse: {
        ...createMockPayload().llmResponse,
        promptTokens: 1000,
        cachedPromptTokens: 1500,
      },
    });

    const text = describeOf(buildCacheView(payload, 'req-1', OWNER_CTX));
    // The raw count renders honestly; only the derived bar/percent clamp.
    expect(text).toContain('**Cached:** 1,500 (100%)');
    expect(text).toContain(`Hit ${'█'.repeat(15)} 100%`);
    expect(text).not.toContain('█'.repeat(16));
  });

  it('omits the discount line when the provider reported none', () => {
    const payload = createMockPayload({
      llmResponse: {
        ...createMockPayload().llmResponse,
        promptTokens: 10000,
        cachedPromptTokens: 1000,
      },
    });

    const text = describeOf(buildCacheView(payload, 'req-1', OWNER_CTX));
    expect(text).toContain('**Cached:** 1,000 (10%)');
    expect(text).not.toContain('Cache discount');
  });

  it('renders a zero-cache report as a reported count, not as missing data', () => {
    const payload = createMockPayload({
      llmResponse: {
        ...createMockPayload().llmResponse,
        cachedPromptTokens: 0,
      },
    });

    const text = describeOf(buildCacheView(payload, 'req-1', OWNER_CTX));
    expect(text).toContain('**Cached:** 0 (0%)');
    expect(text).not.toContain('no cache reporting');
  });

  it('renders the cache write count when the provider reported one', () => {
    const payload = createMockPayload({
      llmResponse: {
        ...createMockPayload().llmResponse,
        promptTokens: 1000,
        cachedPromptTokens: 100,
        cachedWriteTokens: 900,
      },
    });

    const text = describeOf(buildCacheView(payload, 'req-1', OWNER_CTX));
    expect(text).toContain('**Cache Write:** 900');
  });

  it('omits the cache-write line for a non-anthropic response with no write reported', () => {
    const payload = createMockPayload({
      llmResponse: {
        ...createMockPayload().llmResponse,
        promptTokens: 1000,
        cachedPromptTokens: 100,
      },
    });

    const text = describeOf(buildCacheView(payload, 'req-1', OWNER_CTX));
    // We only request cache writes on the anthropic family, so the
    // explanation would be noise on this traffic.
    expect(text).not.toContain('**Cache Write:**');
  });

  it('keeps the explanatory line for an anthropic-family response with no write reported', () => {
    const payload = createMockPayload({
      llmResponse: {
        ...createMockPayload().llmResponse,
        promptTokens: 1000,
        cachedPromptTokens: 100,
        modelUsed: 'anthropic/claude-sonnet-4',
      },
    });

    const text = describeOf(buildCacheView(payload, 'req-1', OWNER_CTX));
    expect(text).toContain('**Cache Write:** _no cache write reported');
  });

  it('ignores the ROUTED family: an anthropic routed model on a non-anthropic request omits the explanation', () => {
    const payload = createMockPayload({
      llmResponse: {
        ...createMockPayload().llmResponse,
        promptTokens: 1000,
        cachedPromptTokens: 100,
        modelUsed: 'openrouter/auto',
        routedModel: 'anthropic/claude-sonnet-4',
      },
    });

    const text = describeOf(buildCacheView(payload, 'req-1', OWNER_CTX));
    // Aligned with the worker's injection gate, which keys on the REQUESTED
    // id — openrouter/auto got no cache_control injection, so the absent
    // write is not an unexplained miss on our expectation.
    expect(text).not.toContain('**Cache Write:**');
  });

  it('keys the explanation on modelUsed even when a non-anthropic routedModel is present', () => {
    const payload = createMockPayload({
      llmResponse: {
        ...createMockPayload().llmResponse,
        promptTokens: 1000,
        cachedPromptTokens: 100,
        modelUsed: 'anthropic/claude-sonnet-4',
        routedModel: 'z-ai/glm-4.7',
      },
    });

    const text = describeOf(buildCacheView(payload, 'req-1', OWNER_CTX));
    expect(text).toContain('**Cache Write:** _no cache write reported');
  });

  it('degrades to an explanatory line when the log predates section tracking', () => {
    const payload = createMockPayload({
      llmResponse: {
        ...createMockPayload().llmResponse,
        promptTokens: 10000,
        cachedPromptTokens: 500,
      },
    });

    const result = buildCacheView(payload, 'req-1', OWNER_CTX);
    const text = describeOf(result);
    expect(text).toContain('predates system-prompt section tracking');
    expect(text).not.toContain('```\nSection');
  });

  it('notes an empty section map distinctly from an absent one', () => {
    const payload = createMockPayload({
      assembledPrompt: { messages: [], totalTokenEstimate: 0, systemPromptSections: [] },
    });

    const text = describeOf(buildCacheView(payload, 'req-1', OWNER_CTX));
    expect(text).toContain('No sections recorded for this request.');
    expect(text).not.toContain('predates system-prompt section tracking');
  });

  it('still opens with an explanation when the log carries no cache fields at all', () => {
    const result = buildCacheView(createMockPayload(), 'req-1', OWNER_CTX);
    const text = describeOf(result);

    expect(result.embeds).toHaveLength(1);
    expect(text).toContain('no cache reporting from the provider');
    expect(text).not.toContain('Cache discount');
    expect(text).toContain('predates system-prompt section tracking');
  });

  it('truncates long section ids so rows stay mobile-width', () => {
    const payload = createMockPayload({
      assembledPrompt: {
        messages: [],
        totalTokenEstimate: 0,
        systemPromptSections: [
          { id: 'an_extremely_long_section_identifier', tier: 'S1', chars: 10, offset: 0 },
        ],
      },
    });

    const text = describeOf(buildCacheView(payload, 'req-1', OWNER_CTX));
    expect(text).toContain('an_extremely_lon…');
    expect(text).not.toContain('an_extremely_long_section_identifier');
  });

  it('trims the table when the section map would overflow the embed description', () => {
    const many: DiagnosticPromptSection[] = Array.from({ length: 400 }, (_, i) => ({
      id: `section_${i}`,
      tier: 'V' as const,
      chars: 100,
      offset: i * 100,
    }));
    const payload = createMockPayload({
      assembledPrompt: { messages: [], totalTokenEstimate: 0, systemPromptSections: many },
    });

    const text = describeOf(buildCacheView(payload, 'req-1', OWNER_CTX));
    expect(text.length).toBeLessThanOrEqual(3900);
    expect(text).toContain('sections trimmed to fit');
    expect(text.endsWith('_')).toBe(true);
  });
});

describe('buildMessagesView', () => {
  /** [system, user, assistant] — the shape the assembler ships. */
  function conversationPayload(): DiagnosticPayload {
    const payload = createMockPayload();
    payload.assembledPrompt.messages = [
      { role: 'system', content: '<persona>You are helpful.</persona>' },
      { role: 'user', content: 'Hello, how are you?' },
      { role: 'assistant', content: 'I am well, thank you!' },
    ];
    return payload;
  }

  /** The inline text the dispatcher hands to sendChunkedReply. */
  function renderedText(payload: DiagnosticPayload, ctx = OWNER_CTX): string {
    const result = buildMessagesView(payload, 'req-123', ctx);
    expect(result.chunkedText).toBeDefined();
    return result.chunkedText!.text;
  }

  it('should exclude the system message and keep the remaining messages in ship order', () => {
    const content = renderedText(conversationPayload());
    expect(content).not.toContain('<persona>You are helpful.</persona>');

    const userIndex = content.indexOf('Hello, how are you?');
    const assistantIndex = content.indexOf('I am well, thank you!');
    expect(userIndex).toBeGreaterThan(-1);
    expect(assistantIndex).toBeGreaterThan(userIndex);
  });

  it('should number banners against the FULL message array so they match Full JSON', () => {
    // The array is [system, user, assistant] — the user message is #2 of 3 and the
    // assistant message #3 of 3, even though the system message is not rendered.
    const content = renderedText(conversationPayload());
    expect(content).toContain('-# ━━━━━ [2/3] USER ━━━━━');
    expect(content).toContain('-# ━━━━━ [3/3] ASSISTANT ━━━━━');
    expect(content).toContain('Total messages: 3 (system included)');
    expect(content).toContain('Non-system messages: 2');
  });

  it('should render message content verbatim, including banner-shaped lines', () => {
    const payload = createMockPayload();
    payload.assembledPrompt.messages = [
      { role: 'system', content: 'system card' },
      { role: 'user', content: '[Alice — 2026-08-22] hi\n**not markdown-escaped**' },
    ];
    expect(renderedText(payload)).toContain('[Alice — 2026-08-22] hi\n**not markdown-escaped**');
  });

  it('should neutralize triple-backtick runs so a fence cannot span message boundaries', () => {
    const payload = createMockPayload();
    payload.assembledPrompt.messages = [
      { role: 'user', content: 'look: ```js\nunclosed fence' },
      { role: 'assistant', content: 'plain reply' },
    ];
    const content = renderedText(payload);
    // Zero-width spaces break up the run (escapeFenceBreaks); the raw
    // three-backtick sequence must not survive into the chunked text.
    expect(content).not.toContain('```');
    expect(content).toContain('`\u200b`\u200b`js');
    expect(content).toContain('unclosed fence');
  });

  it('should handle a non-leading system message and multi-turn history', () => {
    const payload = createMockPayload();
    payload.assembledPrompt.messages = [
      { role: 'user', content: 'turn one' },
      { role: 'assistant', content: 'reply one' },
      { role: 'system', content: 'mid-array system card' },
      { role: 'user', content: 'turn two' },
      { role: 'assistant', content: 'reply two' },
    ];
    const content = renderedText(payload);
    expect(content).not.toContain('mid-array system card');
    // Positions stay pinned to the FULL array even when the system message
    // sits mid-array: the entries around it keep their original numbers.
    expect(content).toContain('-# ━━━━━ [1/5] USER ━━━━━');
    expect(content).toContain('-# ━━━━━ [2/5] ASSISTANT ━━━━━');
    expect(content).toContain('-# ━━━━━ [4/5] USER ━━━━━');
    expect(content).toContain('-# ━━━━━ [5/5] ASSISTANT ━━━━━');
    expect(content).toContain('Non-system messages: 4');
  });

  it('should render inline chunked text with a request-named overflow file, ephemeral', () => {
    const result = buildMessagesView(conversationPayload(), 'req-123', OWNER_CTX);
    // Inline-first is the owner decision on readable text (DebugViewResult.chunkedText):
    // no unconditional file attachment; the file exists only as the overflow tail.
    expect(result.files).toBeUndefined();
    expect(result.chunkedText!.overflowFilename).toBe('messages-req-123.txt');
    expect(result.chunkedText!.maxChunks).toBe(10);
    expect(result.flags).toBe(MessageFlags.Ephemeral);
  });

  it('should still render when only a system message is present', () => {
    const payload = createMockPayload();
    payload.assembledPrompt.messages = [{ role: 'system', content: 'system card' }];
    const content = renderedText(payload);
    expect(content).toContain('Non-system messages: 0');
    expect(content).toContain('(no non-system messages)');
    expect(content).not.toContain('system card');
  });

  it('should handle a fully empty messages array', () => {
    const payload = createMockPayload();
    payload.assembledPrompt.messages = [];
    const content = renderedText(payload);
    expect(content).toContain('Total messages: 0');
    expect(content).toContain('(no non-system messages)');
  });

  it('should render the same output for a non-owner — the view is deliberately ungated', () => {
    // Only the system message carries character internals, and it is excluded
    // for both — so there is nothing left to gate on ownership.
    expect(renderedText(conversationPayload(), NON_OWNER_CTX)).toBe(
      renderedText(conversationPayload(), OWNER_CTX)
    );
  });

  it('should render each banner as a subtext line and keep message content byte-identical', () => {
    const userContent = '  leading-ish spaces and *markdown-ish* text\ntrailing-ish  ';
    const assistantContent = 'a short reply';
    const payload = createMockPayload();
    payload.assembledPrompt.messages = [
      { role: 'system', content: 'system card' },
      { role: 'user', content: userContent },
      { role: 'assistant', content: assistantContent },
    ];

    const content = renderedText(payload);

    // Every banner line starts with '-# ' (Discord subtext markup) and there
    // is exactly one per non-system message.
    const bannerLines = content.split('\n').filter(line => line.startsWith('-# '));
    expect(bannerLines).toHaveLength(2);
    for (const line of bannerLines) {
      expect(line).toMatch(/^-# ━+ \[\d+\/\d+\] (USER|ASSISTANT) ━+$/);
    }

    // Content fixtures contain no triple-backtick runs, so escapeFenceBreaks
    // is an identity transform here — assert the exact banner+content+join
    // shape so the message content is pinned byte-identical, not merely
    // "contained" (a mutated content interpolation would fail this).
    const expectedBody = [
      `-# ━━━━━ [2/3] USER ━━━━━\n${userContent}`,
      `-# ━━━━━ [3/3] ASSISTANT ━━━━━\n${assistantContent}`,
    ].join('\n\n');
    expect(content).toContain(expectedBody);
  });
});

describe('owner-only sections in the Messages view', () => {
  const CARD_TEXT = 'CARD-SENTINEL-7c1e';
  const NOTE_TEXT = 'NOTE-SENTINEL-4b9d';
  const USER_TEXT = 'USER-OWN-TEXT hello there';
  const FACT_TEXT = 'FACT-SENTINEL likes tea';
  const DIGEST_TEXT = 'DIGEST-SENTINEL last few days';
  const REFERENCE_TEXT = 'REFERENCE-SENTINEL quoted line';
  const VISIBLE_TEXTS = [USER_TEXT, FACT_TEXT, DIGEST_TEXT, REFERENCE_TEXT];

  function render(ctx: ViewContext): string {
    const content = [
      '<context>\n<datetime>now</datetime>\n</context>',
      `<facts usage="known_background_do_not_repeat">\n<fact>${FACT_TEXT}</fact>\n</facts>`,
      `<recent_days usage="continuity_do_not_recite">\n${DIGEST_TEXT}\n</recent_days>`,
      `<memory_archive usage="context_only_do_not_repeat">\n<historical_note>${NOTE_TEXT}</historical_note>\n</memory_archive>`,
      `<contextual_references>\n${REFERENCE_TEXT}\n</contextual_references>`,
      `<voice_anchor>\n<personality_tone>${CARD_TEXT}</personality_tone>\n</voice_anchor>`,
      USER_TEXT,
    ].join('\n\n');
    const payload = createMockPayload({
      assembledPrompt: {
        messages: [
          { role: 'system', content: 'system card' },
          { role: 'user', content },
        ],
        totalTokenEstimate: 100,
      },
    });
    return buildMessagesView(payloadForViewer(payload, ctx), 'req-123', ctx).chunkedText!.text;
  }

  it('hides owner-only sections from a viewer who cannot see the card', () => {
    const text = render(NON_OWNER_CTX);
    expect(text).not.toContain(CARD_TEXT);
    expect(text).not.toContain(NOTE_TEXT);
    for (const visible of VISIBLE_TEXTS) {
      expect(text).toContain(visible);
    }
  });

  it('keeps every section for a character owner and the bot owner', () => {
    for (const ctx of [{ canViewCharacter: true, isBotOwner: false }, OWNER_CTX]) {
      const text = render(ctx);
      for (const expected of [CARD_TEXT, NOTE_TEXT, ...VISIBLE_TEXTS]) {
        expect(text).toContain(expected);
      }
    }
  });
});
