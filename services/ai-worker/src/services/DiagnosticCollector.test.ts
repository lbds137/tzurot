/**
 * Tests for DiagnosticCollector
 *
 * Tests the flight recorder that accumulates diagnostic data through the LLM pipeline:
 * - Meta information recording
 * - Input processing stage
 * - Memory retrieval stage
 * - Token budget allocation
 * - Prompt assembly
 * - LLM configuration
 * - LLM response recording
 * - Post-processing transforms
 * - Timing calculations
 * - Default values for missing stages
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { HumanMessage, AIMessage, SystemMessage } from '@langchain/core/messages';
import { DiagnosticCollector, type DiagnosticCollectorOptions } from './DiagnosticCollector.js';
import { ApiErrorCategory } from '@tzurot/common-types/constants/error';
import { AttachmentType } from '@tzurot/common-types/constants/media';

// Mock logger
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    }),
  };
});

describe('DiagnosticCollector', () => {
  const defaultOptions: DiagnosticCollectorOptions = {
    requestId: 'test-request-123',
    personalityId: 'personality-uuid-456',
    personalityName: 'Test Personality',
    personalityOwnerDiscordId: '777777777777777777',
    userId: '123456789',
    guildId: '987654321',
    channelId: '111222333',
  };

  let collector: DiagnosticCollector;

  beforeEach(() => {
    collector = new DiagnosticCollector(defaultOptions);
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('constructor', () => {
    it('should initialize with correct meta information', () => {
      const payload = collector.finalize();

      expect(payload.meta).toEqual({
        requestId: 'test-request-123',
        personalityId: 'personality-uuid-456',
        personalityName: 'Test Personality',
        personalityOwnerDiscordId: '777777777777777777',
        userId: '123456789',
        guildId: '987654321',
        channelId: '111222333',
        timestamp: expect.any(String),
      });
    });

    it('should handle null guildId for DMs', () => {
      const dmCollector = new DiagnosticCollector({
        ...defaultOptions,
        guildId: null,
      });

      const payload = dmCollector.finalize();
      expect(payload.meta.guildId).toBeNull();
    });

    it('should record null personalityOwnerDiscordId explicitly in meta when owner lookup is unavailable', () => {
      const orphanedCollector = new DiagnosticCollector({
        ...defaultOptions,
        personalityOwnerDiscordId: null,
      });

      const payload = orphanedCollector.finalize();
      expect(payload.meta.personalityOwnerDiscordId).toBeNull();
    });
  });

  describe('recordInputProcessing', () => {
    it('should record basic user message', () => {
      collector.recordInputProcessing({
        rawUserMessage: 'Hello, AI!',
        processedAttachments: [],
        searchQuery: 'hello ai',
      });

      const payload = collector.finalize();

      expect(payload.inputProcessing.rawUserMessage).toBe('Hello, AI!');
      expect(payload.inputProcessing.searchQuery).toBe('hello ai');
      expect(payload.inputProcessing.attachmentDescriptions).toEqual([]);
    });

    it('should record attachments with descriptions', () => {
      collector.recordInputProcessing({
        rawUserMessage: 'Check this image',
        processedAttachments: [
          {
            type: AttachmentType.Image,
            description: 'A photo of a sunset',
            originalUrl: 'https://example.com/image.jpg',
            metadata: { contentType: 'image/jpeg', url: 'https://example.com/image.jpg' },
          },
        ],
        searchQuery: 'image sunset',
      });

      const payload = collector.finalize();
      expect(payload.inputProcessing.attachmentDescriptions).toEqual([
        { description: 'A photo of a sunset', attribution: null },
      ]);
    });

    it('should fallback to type for attachments with null/undefined description', () => {
      collector.recordInputProcessing({
        rawUserMessage: 'Check this',
        processedAttachments: [
          {
            type: AttachmentType.Image,
            description: null as unknown as string, // Null description
            originalUrl: 'https://example.com/image.jpg',
            metadata: { contentType: 'image/jpeg', url: 'https://example.com/image.jpg' },
          },
        ],
        searchQuery: 'check',
      });

      const payload = collector.finalize();
      expect(payload.inputProcessing.attachmentDescriptions).toEqual([
        { description: '[image]', attribution: null },
      ]);
    });

    it('should keep empty string description as-is', () => {
      collector.recordInputProcessing({
        rawUserMessage: 'Check this',
        processedAttachments: [
          {
            type: AttachmentType.Image,
            description: '', // Empty description
            originalUrl: 'https://example.com/image.jpg',
            metadata: { contentType: 'image/jpeg', url: 'https://example.com/image.jpg' },
          },
        ],
        searchQuery: 'check',
      });

      const payload = collector.finalize();
      // Empty string is kept as-is since ?? only handles null/undefined
      expect(payload.inputProcessing.attachmentDescriptions).toEqual([
        { description: '', attribution: null },
      ]);
    });

    it('forwards a ProcessedAttachment.attribution unchanged, and defaults an absent one to null', () => {
      collector.recordInputProcessing({
        rawUserMessage: 'Check these images',
        processedAttachments: [
          {
            type: AttachmentType.Image,
            description: 'a routed photo',
            originalUrl: 'https://example.com/a.jpg',
            metadata: { contentType: 'image/jpeg', url: 'https://example.com/a.jpg' },
            attribution: {
              model: 'openrouter/auto',
              routedModel: 'google/gemini-2.5-flash',
              fromCache: false,
            },
          },
          {
            type: AttachmentType.Image,
            description: 'an unrouted photo',
            originalUrl: 'https://example.com/b.jpg',
            metadata: { contentType: 'image/jpeg', url: 'https://example.com/b.jpg' },
            // No `attribution` field at all — mirrors a caller that never set it.
          },
        ],
        searchQuery: 'photos',
      });

      const payload = collector.finalize();
      expect(payload.inputProcessing.attachmentDescriptions).toEqual([
        {
          description: 'a routed photo',
          attribution: {
            model: 'openrouter/auto',
            routedModel: 'google/gemini-2.5-flash',
            fromCache: false,
          },
        },
        { description: 'an unrouted photo', attribution: null },
      ]);
    });

    it('should extract voice transcript from audio attachment', () => {
      collector.recordInputProcessing({
        rawUserMessage: '',
        processedAttachments: [
          {
            type: AttachmentType.Audio,
            description: 'This is my voice message transcription',
            originalUrl: 'https://example.com/audio.ogg',
            metadata: { contentType: 'audio/ogg', url: 'https://example.com/audio.ogg' },
          },
        ],
        searchQuery: 'voice message',
      });

      const payload = collector.finalize();
      expect(payload.inputProcessing.voiceTranscript).toBe(
        'This is my voice message transcription'
      );
    });

    it('should record referenced messages', () => {
      collector.recordInputProcessing({
        rawUserMessage: 'What about that?',
        processedAttachments: [],
        referencedMessages: [
          { discordMessageId: 'msg-111', content: 'Original message content' },
          { discordMessageId: 'msg-222', content: 'Another referenced message' },
        ],
        searchQuery: 'about that',
      });

      const payload = collector.finalize();
      expect(payload.inputProcessing.referencedMessageIds).toEqual(['msg-111', 'msg-222']);
      expect(payload.inputProcessing.referencedMessagesContent).toEqual([
        'Original message content',
        'Another referenced message',
      ]);
    });
  });

  describe('recordMemoryRetrieval', () => {
    it('should record retrieved memories with scores', () => {
      collector.markMemoryRetrievalStart();

      collector.recordMemoryRetrieval({
        retrievedMemories: [
          {
            pageContent: 'Memory about cats',
            metadata: { id: 'mem-1', score: 0.95 },
          },
          {
            pageContent: 'Memory about dogs',
            metadata: { id: 'mem-2', score: 0.8 },
          },
        ],
        selectedMemories: [{ pageContent: 'Memory about cats', metadata: { id: 'mem-1' } }],
        freshModeEnabled: false,
      });

      const payload = collector.finalize();

      expect(payload.memoryRetrieval.memoriesFound).toHaveLength(2);
      expect(payload.memoryRetrieval.memoriesFound[0]).toEqual({
        id: 'mem-1',
        score: 0.95,
        preview: 'Memory about cats',
        includedInPrompt: true,
      });
      expect(payload.memoryRetrieval.memoriesFound[1].includedInPrompt).toBe(false);
    });

    it('carries originalScore and the superseded marker on demoted episodes, and neither KEY on clean ones', () => {
      collector.recordMemoryRetrieval({
        retrievedMemories: [
          {
            pageContent: 'Stale episode about Monster energy drinks',
            metadata: {
              id: 'mem-sup',
              score: 0.62, // post-penalty (0.82 - 0.20)
              supersession: {
                superseded: true,
                originalScore: 0.82,
                replacements: [],
              },
            },
          },
          {
            pageContent: 'Clean episode',
            metadata: { id: 'mem-clean', score: 0.75 },
          },
        ],
        selectedMemories: [],
        freshModeEnabled: false,
      });

      const entries = collector.finalize().memoryRetrieval.memoriesFound;

      // The demoted entry shows BOTH scores so calibration reads stay separable —
      // the stamp's pair (`superseded: true` + numeric `originalScore`) travels
      // together, since the writer emits both and recalibration reads both.
      expect(entries[0]).toMatchObject({
        id: 'mem-sup',
        score: 0.62,
        originalScore: 0.82,
        superseded: true,
      });
      // The clean entry carries NEITHER marker — key ABSENCE (not merely an
      // undefined value) is what says "raw score".
      expect(entries[1]).toMatchObject({ id: 'mem-clean', score: 0.75 });
      expect('originalScore' in entries[1]).toBe(false);
      expect('superseded' in entries[1]).toBe(false);
    });

    it('should track fresh mode status', () => {
      collector.recordMemoryRetrieval({
        retrievedMemories: [],
        selectedMemories: [],
        freshModeEnabled: true,
      });

      const payload = collector.finalize();
      expect(payload.memoryRetrieval.freshModeEnabled).toBe(true);
    });

    it('should create preview for long content', () => {
      const longContent = 'A'.repeat(300); // Longer than 200 chars

      collector.recordMemoryRetrieval({
        retrievedMemories: [{ pageContent: longContent, metadata: { id: 'mem-1', score: 0.9 } }],
        selectedMemories: [],
        freshModeEnabled: false,
      });

      const payload = collector.finalize();
      const preview = payload.memoryRetrieval.memoriesFound[0].preview;

      // Should be first 100 + " ... " + last 100
      expect(preview).toMatch(/^A{100} \.\.\. A{100}$/);
      expect(preview.length).toBe(205); // 100 + 5 + 100
    });
  });

  describe('recordTokenBudget', () => {
    it('should record token allocation', () => {
      collector.recordTokenBudget({
        contextWindowSize: 128000,
        systemPromptTokens: 500,
        memoryTokensUsed: 1500,
        historyTokensUsed: 3000,
        memoriesDropped: 2,
        historyMessagesDropped: 5,
      });

      const payload = collector.finalize();

      expect(payload.tokenBudget).toEqual({
        contextWindowSize: 128000,
        systemPromptTokens: 500,
        memoryTokensUsed: 1500,
        historyTokensUsed: 3000,
        memoriesDropped: 2,
        historyMessagesDropped: 5,
      });
    });
  });

  describe('recordTtsDispatch', () => {
    // Pin the invariant that TTS attribution lives on the tokenBudget payload
    // (same view in the /inspect UI) and that recordTtsDispatch is order-
    // sensitive — it must run AFTER recordTokenBudget or it no-ops.
    const baseBudget = {
      contextWindowSize: 128000,
      systemPromptTokens: 500,
      memoryTokensUsed: 0,
      historyTokensUsed: 1000,
      memoriesDropped: 0,
      historyMessagesDropped: 0,
    };

    it('appends ttsProviderUsed + ttsUsedFallback when called after recordTokenBudget', () => {
      collector.recordTokenBudget(baseBudget);
      collector.recordTtsDispatch({ providerUsed: 'mistral', usedFallback: false });

      const payload = collector.finalize();

      expect(payload.tokenBudget).toMatchObject({
        ttsProviderUsed: 'mistral',
        ttsUsedFallback: false,
      });
    });

    it('captures usedFallback=true when the dispatcher fell through to a backup', () => {
      // Regression contract for the silent-fallback misattribution class —
      // user configures Mistral, Mistral fails, dispatcher selects
      // self-hosted, attribution must reflect the actual producer.
      collector.recordTokenBudget(baseBudget);
      collector.recordTtsDispatch({ providerUsed: 'self-hosted', usedFallback: true });

      const payload = collector.finalize();

      expect(payload.tokenBudget?.ttsProviderUsed).toBe('self-hosted');
      expect(payload.tokenBudget?.ttsUsedFallback).toBe(true);
    });

    it('no-ops when called before recordTokenBudget (defensive guard)', () => {
      // Defensive: order is enforced by the pipeline (TTSStep runs after
      // recordTokenBudget). This test pins the safe-fail behavior if a
      // future refactor inverts the order — silent no-op rather than crash,
      // and no TTS fields leak onto the default token-budget payload.
      collector.recordTtsDispatch({ providerUsed: 'mistral', usedFallback: false });

      const payload = collector.finalize();

      // finalize() falls back to a default tokenBudget when none was recorded;
      // the key invariant is that recordTtsDispatch did NOT mutate that
      // default to add TTS fields (which would be misleading attribution).
      expect(payload.tokenBudget?.ttsProviderUsed).toBeUndefined();
      expect(payload.tokenBudget?.ttsUsedFallback).toBeUndefined();
    });
  });

  describe('recordAssembledPrompt', () => {
    it('should convert LangChain messages to diagnostic format', () => {
      const messages = [
        new SystemMessage('You are a helpful assistant.'),
        new HumanMessage('Hello!'),
        new AIMessage('Hi there! How can I help?'),
        new HumanMessage('What is 2+2?'),
      ];

      collector.recordAssembledPrompt(messages, 100);

      const payload = collector.finalize();

      expect(payload.assembledPrompt.messages).toEqual([
        { role: 'system', content: 'You are a helpful assistant.' },
        { role: 'user', content: 'Hello!' },
        { role: 'assistant', content: 'Hi there! How can I help?' },
        { role: 'user', content: 'What is 2+2?' },
      ]);
      expect(payload.assembledPrompt.totalTokenEstimate).toBe(100);
    });

    it('should handle array content in messages', () => {
      const message = new HumanMessage({
        content: [
          { type: 'text' as const, text: 'First part' },
          { type: 'text' as const, text: 'Second part' },
        ],
      });

      collector.recordAssembledPrompt([message], 50);

      const payload = collector.finalize();
      expect(payload.assembledPrompt.messages[0].content).toBe('First partSecond part');
    });

    it('should carry system-prompt section descriptions into the finalized payload', () => {
      // The prefix-diff tool reads these off the stored payload — a dropped
      // forward here silently removes its annotation source.
      const sections = [
        { id: 'system_identity', tier: 'S1' as const, chars: 120, offset: 0 },
        { id: 'chat_log', tier: 'H' as const, chars: 4000, offset: 122 },
      ];

      collector.recordAssembledPrompt([new SystemMessage('sys')], 100, sections);

      const payload = collector.finalize();
      expect(payload.assembledPrompt.systemPromptSections).toEqual(sections);
    });

    it('should omit systemPromptSections when none are provided', () => {
      collector.recordAssembledPrompt([new SystemMessage('sys')], 100);

      const payload = collector.finalize();
      expect(payload.assembledPrompt.systemPromptSections).toBeUndefined();
    });
  });

  describe('recordLlmConfig', () => {
    it('should record full LLM configuration', () => {
      collector.recordLlmConfig({
        model: 'claude-3-5-sonnet-20241022',
        provider: 'anthropic',
        temperature: 0.8,
        topP: 0.9,
        topK: 50,
        maxTokens: 4096,
        frequencyPenalty: 0.0,
        presencePenalty: 0.1,
        repetitionPenalty: 1.0,
      });

      const payload = collector.finalize();

      expect(payload.llmConfig.model).toBe('claude-3-5-sonnet-20241022');
      expect(payload.llmConfig.provider).toBe('anthropic');
      expect(payload.llmConfig.temperature).toBe(0.8);
    });

    it('should handle optional parameters', () => {
      collector.recordLlmConfig({
        model: 'gpt-4',
        provider: 'openai',
      });

      const payload = collector.finalize();

      expect(payload.llmConfig.model).toBe('gpt-4');
      expect(payload.llmConfig.temperature).toBeUndefined();
      expect(payload.llmConfig.topP).toBeUndefined();
    });

    it('should record advanced sampling parameters', () => {
      collector.recordLlmConfig({
        model: 'deepseek/deepseek-r1',
        provider: 'deepseek',
        minP: 0.1,
        topA: 0.5,
        seed: 42,
      });

      const payload = collector.finalize();

      expect(payload.llmConfig.allParams.minP).toBe(0.1);
      expect(payload.llmConfig.allParams.topA).toBe(0.5);
      expect(payload.llmConfig.allParams.seed).toBe(42);
    });

    it('should record the thinking level for reasoning models', () => {
      collector.recordLlmConfig({
        model: 'deepseek/deepseek-r1',
        provider: 'deepseek',
        thinking: 'high',
      });

      const payload = collector.finalize();

      expect(payload.llmConfig.allParams.thinking).toBe('high');
    });

    it('should record OpenRouter-specific parameters', () => {
      collector.recordLlmConfig({
        model: 'openai/gpt-4o',
        provider: 'openai',
        transforms: ['middle-out'],
        route: 'fallback',
        verbosity: 'high',
      });

      const payload = collector.finalize();

      expect(payload.llmConfig.allParams.transforms).toEqual(['middle-out']);
      expect(payload.llmConfig.allParams.route).toBe('fallback');
      expect(payload.llmConfig.allParams.verbosity).toBe('high');
    });

    it('should record output control parameters', () => {
      collector.recordLlmConfig({
        model: 'openai/gpt-4o',
        provider: 'openai',
        logitBias: { '123': -100 },
        responseFormat: { type: 'json_object' },
      });

      const payload = collector.finalize();

      expect(payload.llmConfig.allParams.logitBias).toEqual({ '123': -100 });
      expect(payload.llmConfig.allParams.responseFormat).toEqual({ type: 'json_object' });
    });
  });

  describe('recordLlmResponse', () => {
    it('should record raw LLM response', () => {
      collector.markLlmInvocationStart();

      collector.recordLlmResponse({
        rawContent: 'The answer is 4.',
        finishReason: 'stop',
        promptTokens: 50,
        completionTokens: 10,
        modelUsed: 'claude-3-5-sonnet-20241022',
      });

      const payload = collector.finalize();

      expect(payload.llmResponse).toEqual({
        rawContent: 'The answer is 4.',
        finishReason: 'stop',
        promptTokens: 50,
        completionTokens: 10,
        modelUsed: 'claude-3-5-sonnet-20241022',
      });
    });

    it('should carry cache telemetry through to the finalized payload', () => {
      // The collector copies llmResponse field-by-field — a hand-maintained
      // list, which is exactly where a new field silently drops. Sentinels pin
      // the copy-through end to end (recordLlmResponse → finalize).
      collector.recordLlmResponse({
        rawContent: 'cached response',
        finishReason: 'stop',
        promptTokens: 6426,
        completionTokens: 1,
        cachedPromptTokens: 6272,
        cachedWriteTokens: 154,
        cacheDiscount: -0.0123,
        modelUsed: 'glm-4.7',
        routedModel: 'z-ai/glm-4.7',
      });

      const payload = collector.finalize();

      expect(payload.llmResponse.cachedPromptTokens).toBe(6272);
      // The write-side mirror must survive the same field-by-field copy.
      expect(payload.llmResponse.cachedWriteTokens).toBe(154);
      expect(payload.llmResponse.cacheDiscount).toBe(-0.0123);
      expect(payload.llmResponse.routedModel).toBe('z-ai/glm-4.7');
    });

    it('should carry the routed model through the partial (failure-path) record too', () => {
      // recordPartialLlmResponse keeps its OWN copy of the hand-maintained list,
      // so the success-path assertion above cannot speak for it — and the failure
      // path is where an empty-response diagnosis actually needs the field.
      collector.recordPartialLlmResponse({
        finishReason: 'error',
        cachedWriteTokens: 88,
        modelUsed: 'openrouter/auto',
        routedModel: 'qwen/qwen-2.5-vl-72b-instruct',
      });

      const payload = collector.finalize();

      expect(payload.llmResponse.cachedWriteTokens).toBe(88);
      expect(payload.llmResponse.modelUsed).toBe('openrouter/auto');
      expect(payload.llmResponse.routedModel).toBe('qwen/qwen-2.5-vl-72b-instruct');
    });

    it('should record reasoning debug info when provided', () => {
      collector.recordLlmResponse({
        rawContent: 'Response with reasoning',
        finishReason: 'stop',
        promptTokens: 200,
        completionTokens: 50,
        modelUsed: 'deepseek/deepseek-r1',
        reasoningDebug: {
          additionalKwargsKeys: ['reasoning', 'usage'],
          hasReasoningInKwargs: true,
          reasoningKwargsLength: 1500,
          responseMetadataKeys: ['finish_reason', 'model'],
          hasReasoningDetails: false,
          hasReasoningTagsInContent: true,
          rawContentPreview: '<reasoning>Let me think...</reasoning>Response with reasoning',
        },
      });

      const payload = collector.finalize();

      expect(payload.llmResponse.reasoningDebug).toEqual({
        additionalKwargsKeys: ['reasoning', 'usage'],
        hasReasoningInKwargs: true,
        reasoningKwargsLength: 1500,
        responseMetadataKeys: ['finish_reason', 'model'],
        hasReasoningDetails: false,
        hasReasoningTagsInContent: true,
        rawContentPreview: '<reasoning>Let me think...</reasoning>Response with reasoning',
      });
    });

    it('should omit reasoning debug when not provided', () => {
      collector.recordLlmResponse({
        rawContent: 'Simple response',
        finishReason: 'stop',
        promptTokens: 50,
        completionTokens: 10,
        modelUsed: 'gpt-4o',
      });

      const payload = collector.finalize();

      expect(payload.llmResponse.reasoningDebug).toBeUndefined();
    });
  });

  describe('recordPostProcessing', () => {
    it('should detect duplicate removal', () => {
      collector.recordPostProcessing({
        rawContent: 'Hello Hello',
        deduplicatedContent: 'Hello',
        thinkingContent: null,
        strippedContent: 'Hello',
        finalContent: 'Hello',
      });

      const payload = collector.finalize();

      expect(payload.postProcessing.transformsApplied).toContain('duplicate_removal');
      expect(payload.postProcessing.duplicateDetected).toBe(true);
    });

    it('should detect thinking extraction', () => {
      collector.recordPostProcessing({
        rawContent: '<thinking>Analyzing...</thinking>Response here',
        deduplicatedContent: '<thinking>Analyzing...</thinking>Response here',
        thinkingContent: 'Analyzing...',
        strippedContent: 'Response here',
        finalContent: 'Response here',
      });

      const payload = collector.finalize();

      expect(payload.postProcessing.transformsApplied).toContain('thinking_extraction');
      expect(payload.postProcessing.thinkingExtracted).toBe(true);
      expect(payload.postProcessing.thinkingContent).toBe('Analyzing...');
    });

    it('should detect artifact stripping', () => {
      collector.recordPostProcessing({
        rawContent: 'Content with artifact',
        deduplicatedContent: 'Content with artifact',
        thinkingContent: null,
        strippedContent: 'Content', // Artifact removed
        finalContent: 'Content',
      });

      const payload = collector.finalize();

      expect(payload.postProcessing.transformsApplied).toContain('artifact_strip');
    });

    it('should detect placeholder replacement', () => {
      collector.recordPostProcessing({
        rawContent: 'Hello {{USER}}',
        deduplicatedContent: 'Hello {{USER}}',
        thinkingContent: null,
        strippedContent: 'Hello {{USER}}',
        finalContent: 'Hello Lila',
      });

      const payload = collector.finalize();

      expect(payload.postProcessing.transformsApplied).toContain('placeholder_replacement');
    });

    it('should handle no transforms applied', () => {
      collector.recordPostProcessing({
        rawContent: 'Simple response',
        deduplicatedContent: 'Simple response',
        thinkingContent: null,
        strippedContent: 'Simple response',
        finalContent: 'Simple response',
      });

      const payload = collector.finalize();

      expect(payload.postProcessing.transformsApplied).toHaveLength(0);
    });

    describe('pipelineSteps', () => {
      it('should mark all four steps as skipped when nothing changes', () => {
        collector.recordPostProcessing({
          rawContent: 'Simple response',
          deduplicatedContent: 'Simple response',
          thinkingContent: null,
          strippedContent: 'Simple response',
          finalContent: 'Simple response',
        });

        const steps = collector.finalize().postProcessing.pipelineSteps;
        expect(steps).toBeDefined();
        expect(steps).toHaveLength(4);
        expect(steps?.map(s => s.name)).toEqual([
          'duplicate_removal',
          'thinking_extraction',
          'artifact_strip',
          'placeholder_replacement',
        ]);
        expect(steps?.every(s => s.status === 'skipped')).toBe(true);
      });

      it('should mark duplicate_removal success when raw differs from dedup', () => {
        collector.recordPostProcessing({
          rawContent: 'Hello Hello',
          deduplicatedContent: 'Hello',
          thinkingContent: null,
          strippedContent: 'Hello',
          finalContent: 'Hello',
        });

        const steps = collector.finalize().postProcessing.pipelineSteps;
        const dup = steps?.find(s => s.name === 'duplicate_removal');
        expect(dup?.status).toBe('success');
        expect(dup?.reason).toMatch(/6 chars/);
      });

      it('should mark thinking_extraction success when thinkingContent present', () => {
        collector.recordPostProcessing({
          rawContent: '<thinking>Plan</thinking>Reply',
          deduplicatedContent: '<thinking>Plan</thinking>Reply',
          thinkingContent: 'Plan',
          strippedContent: 'Reply',
          finalContent: 'Reply',
        });

        const steps = collector.finalize().postProcessing.pipelineSteps;
        const think = steps?.find(s => s.name === 'thinking_extraction');
        expect(think?.status).toBe('success');
        expect(think?.reason).toMatch(/4 chars/);
      });

      it('should mark artifact_strip success when dedup differs from stripped', () => {
        collector.recordPostProcessing({
          rawContent: 'Content with artifact',
          deduplicatedContent: 'Content with artifact',
          thinkingContent: null,
          strippedContent: 'Content',
          finalContent: 'Content',
        });

        const steps = collector.finalize().postProcessing.pipelineSteps;
        const strip = steps?.find(s => s.name === 'artifact_strip');
        expect(strip?.status).toBe('success');
        expect(strip?.reason).toMatch(/14 chars/);
      });

      it('should mark placeholder_replacement success when stripped differs from final', () => {
        collector.recordPostProcessing({
          rawContent: 'Hello {{USER}}',
          deduplicatedContent: 'Hello {{USER}}',
          thinkingContent: null,
          strippedContent: 'Hello {{USER}}',
          finalContent: 'Hello Lila',
        });

        const steps = collector.finalize().postProcessing.pipelineSteps;
        const ph = steps?.find(s => s.name === 'placeholder_replacement');
        expect(ph?.status).toBe('success');
      });
    });
  });

  describe('timing', () => {
    it('should calculate total duration', () => {
      // Fake timers (from beforeEach) make the elapsed-time math deterministic: advancing
      // the clock by 15ms also advances Date.now(), so the measured duration is exactly 15.
      const startCollector = new DiagnosticCollector(defaultOptions);
      vi.advanceTimersByTime(15);
      const payload = startCollector.finalize();

      expect(payload.timing.totalDurationMs).toBe(15);
    });

    it('should calculate memory retrieval timing', () => {
      vi.useRealTimers();

      collector = new DiagnosticCollector(defaultOptions);
      collector.markMemoryRetrievalStart();

      // Simulate some time passing
      const sleepSync = (ms: number) => {
        const end = Date.now() + ms;
        while (Date.now() < end) {
          // busy wait
        }
      };
      sleepSync(5);

      collector.recordMemoryRetrieval({
        retrievedMemories: [],
        selectedMemories: [],
        freshModeEnabled: false,
      });

      const payload = collector.finalize();
      expect(payload.timing.memoryRetrievalMs).toBeGreaterThanOrEqual(5);
    });

    it('should calculate LLM invocation timing', () => {
      vi.useRealTimers();

      collector = new DiagnosticCollector(defaultOptions);
      collector.markLlmInvocationStart();

      const sleepSync = (ms: number) => {
        const end = Date.now() + ms;
        while (Date.now() < end) {
          // busy wait
        }
      };
      sleepSync(5);

      collector.recordLlmResponse({
        rawContent: 'Response',
        finishReason: 'stop',
        promptTokens: 10,
        completionTokens: 5,
        modelUsed: 'test-model',
      });

      const payload = collector.finalize();
      expect(payload.timing.llmInvocationMs).toBeGreaterThanOrEqual(5);
    });
  });

  describe('default values', () => {
    it('should return defaults for missing input processing', () => {
      const payload = collector.finalize();

      expect(payload.inputProcessing).toEqual({
        rawUserMessage: '[not recorded]',
        attachmentDescriptions: [],
        voiceTranscript: null,
        referencedMessageIds: [],
        referencedMessagesContent: [],
        searchQuery: null,
      });
    });

    it('should return defaults for missing memory retrieval', () => {
      const payload = collector.finalize();

      expect(payload.memoryRetrieval).toEqual({
        memoriesFound: [],
        freshModeEnabled: false,
      });
    });

    it('should return defaults for missing LLM config', () => {
      const payload = collector.finalize();

      expect(payload.llmConfig).toEqual({
        model: '[not recorded]',
        provider: '[not recorded]',
        allParams: {},
      });
    });

    it('should return defaults for missing LLM response', () => {
      const payload = collector.finalize();

      expect(payload.llmResponse).toEqual({
        rawContent: '[not recorded]',
        finishReason: 'unknown',
        promptTokens: 0,
        completionTokens: 0,
        modelUsed: '[not recorded]',
      });
    });

    it('should return defaults for missing post processing', () => {
      const payload = collector.finalize();

      expect(payload.postProcessing).toEqual({
        transformsApplied: [],
        duplicateDetected: false,
        thinkingExtracted: false,
        thinkingContent: null,
        artifactsStripped: [],
        finalContent: '[not recorded]',
      });
    });
  });

  describe('recordError', () => {
    it('should record error data in the finalized payload', () => {
      collector.recordError({
        message: 'API rate limit exceeded',
        category: ApiErrorCategory.RATE_LIMIT,
        referenceId: 'ref-abc123',
        rawError: { status: 429, provider: 'openrouter' },
        failedAtStage: 'GenerationStep',
      });

      const payload = collector.finalize();

      expect(payload.error).toBeDefined();
      expect(payload.error).toEqual({
        message: 'API rate limit exceeded',
        category: ApiErrorCategory.RATE_LIMIT,
        referenceId: 'ref-abc123',
        rawError: { status: 429, provider: 'openrouter' },
        failedAtStage: 'GenerationStep',
      });
    });

    it('should include error alongside partial diagnostic data', () => {
      // Record some stages before error
      collector.recordInputProcessing({
        rawUserMessage: 'Hello!',
        processedAttachments: [],
        searchQuery: 'hello',
      });

      collector.recordLlmConfig({
        model: 'claude-3-5-sonnet',
        provider: 'anthropic',
      });

      // Then error occurs
      collector.recordError({
        message: 'Provider returned error',
        category: ApiErrorCategory.SERVER_ERROR,
        failedAtStage: 'GenerationStep',
      });

      const payload = collector.finalize();

      // Should have partial data from before error
      expect(payload.inputProcessing.rawUserMessage).toBe('Hello!');
      expect(payload.llmConfig.model).toBe('claude-3-5-sonnet');

      // Should also have error
      expect(payload.error).toBeDefined();
      expect(payload.error?.category).toBe(ApiErrorCategory.SERVER_ERROR);

      // Should have defaults for stages that never ran
      expect(payload.llmResponse.rawContent).toBe('[not recorded]');
    });

    it('should not include error field when no error recorded', () => {
      collector.recordInputProcessing({
        rawUserMessage: 'Hello!',
        processedAttachments: [],
        searchQuery: 'hello',
      });

      const payload = collector.finalize();

      expect(payload.error).toBeUndefined();
    });

    it('should handle error without optional fields', () => {
      collector.recordError({
        message: 'Unknown error',
        category: ApiErrorCategory.UNKNOWN,
        failedAtStage: 'GenerationStep',
      });

      const payload = collector.finalize();

      expect(payload.error).toEqual({
        message: 'Unknown error',
        category: ApiErrorCategory.UNKNOWN,
        referenceId: undefined,
        rawError: undefined,
        failedAtStage: 'GenerationStep',
      });
    });

    it('should truncate large rawError objects', () => {
      // Create a large error object (>50KB)
      const largeData = 'x'.repeat(60000);
      const largeError = { data: largeData };

      collector.recordError({
        message: 'Large error',
        category: ApiErrorCategory.SERVER_ERROR,
        referenceId: 'ref-large',
        rawError: largeError,
        failedAtStage: 'GenerationStep',
      });

      const payload = collector.finalize();

      expect(payload.error).toBeDefined();
      expect(payload.error?.rawError).toMatchObject({
        _truncated: true,
        _originalSize: expect.any(Number),
        preview: expect.any(String),
      });
      // Preview should be truncated to ~50KB
      expect((payload.error?.rawError as { preview: string }).preview.length).toBeLessThanOrEqual(
        50000
      );
    });

    it('should not truncate small rawError objects', () => {
      const smallError = { code: 'ERR_TIMEOUT', details: 'Connection timed out' };

      collector.recordError({
        message: 'Small error',
        category: ApiErrorCategory.NETWORK,
        rawError: smallError,
        failedAtStage: 'GenerationStep',
      });

      const payload = collector.finalize();

      expect(payload.error?.rawError).toEqual(smallError);
      expect(payload.error?.rawError).not.toHaveProperty('_truncated');
    });

    it('should sanitize secrets from message and rawError before truncation', () => {
      const openRouterKey = `sk-or-${'a'.repeat(24)}`;
      const bearerToken = 'super-secret-bearer-token-987654321';

      collector.recordError({
        message: `Provider failed with ${openRouterKey} and Bearer ${bearerToken}`,
        category: ApiErrorCategory.SERVER_ERROR,
        rawError: {
          nested: {
            detail: `Authorization: Bearer ${bearerToken}`,
            upstream: `key=${openRouterKey}`,
          },
        },
        failedAtStage: 'GenerationStep',
      });

      const payload = collector.finalize();
      expect(payload.error?.message).not.toContain(openRouterKey);
      expect(payload.error?.message).not.toContain(bearerToken);
      expect(payload.error?.message).toContain('[REDACTED]');
      const serialized = JSON.stringify(payload.error?.rawError);
      expect(serialized).not.toContain(openRouterKey);
      expect(serialized).not.toContain(bearerToken);
      expect(serialized).toContain('[REDACTED]');
    });

    it('should sanitize secrets inside truncated rawError previews', () => {
      const openRouterKey = `sk-or-${'b'.repeat(24)}`;

      collector.recordError({
        message: 'Large error with secret',
        category: ApiErrorCategory.SERVER_ERROR,
        rawError: {
          header: `upstream key ${openRouterKey}`,
          data: 'x'.repeat(60000),
        },
        failedAtStage: 'GenerationStep',
      });

      const payload = collector.finalize();
      expect(payload.error?.rawError).toMatchObject({ _truncated: true });
      const preview = (payload.error?.rawError as { preview: string }).preview;
      expect(preview).not.toContain(openRouterKey);
      expect(preview).toContain('sk-or-[REDACTED]');
    });
  });

  describe('recordPartialLlmResponse', () => {
    it('should set llmResponse with defaults for missing fields', () => {
      collector.recordPartialLlmResponse({
        rawContent: '[error — see error data]',
        modelUsed: 'z-ai/glm-5',
      });

      const payload = collector.finalize();
      expect(payload.llmResponse).toEqual({
        rawContent: '[error — see error data]',
        finishReason: 'unknown',
        promptTokens: 0,
        completionTokens: 0,
        modelUsed: 'z-ai/glm-5',
        reasoningDebug: undefined,
      });
    });

    it('should not overwrite existing llmResponse from successful recording', () => {
      // Simulate a successful response being recorded first
      collector.recordLlmResponse({
        rawContent: 'Hello! I am the response.',
        finishReason: 'stop',
        promptTokens: 100,
        completionTokens: 50,
        modelUsed: 'openai/gpt-4o',
      });

      // Then a partial response tries to overwrite (shouldn't happen)
      collector.recordPartialLlmResponse({
        rawContent: '[error — see error data]',
        modelUsed: 'openai/gpt-4o',
      });

      const payload = collector.finalize();
      // Original successful response should be preserved
      expect(payload.llmResponse.rawContent).toBe('Hello! I am the response.');
      expect(payload.llmResponse.finishReason).toBe('stop');
      expect(payload.llmResponse.promptTokens).toBe(100);
    });

    it('should use default rawContent when not provided', () => {
      collector.recordPartialLlmResponse({
        modelUsed: 'z-ai/glm-5',
      });

      const payload = collector.finalize();
      expect(payload.llmResponse.rawContent).toBe('[empty — LLM returned no content]');
    });

    it('should set llmInvocationEndMs for timing calculation', () => {
      collector.markLlmInvocationStart();

      // Small delay so timing is measurable
      collector.recordPartialLlmResponse({
        modelUsed: 'z-ai/glm-5',
      });

      const payload = collector.finalize();
      expect(payload.timing.llmInvocationMs).toBeDefined();
      expect(payload.timing.llmInvocationMs).toBeGreaterThanOrEqual(0);
    });
  });

  describe('resetLlmTimingForRetry', () => {
    it('should prevent negative timing when called between retry attempts', () => {
      const base = 1_000_000;
      vi.setSystemTime(base);
      collector = new DiagnosticCollector(defaultOptions);

      // Simulate attempt 1: start → response recorded (sets both start and end)
      vi.setSystemTime(base + 10);
      collector.markLlmInvocationStart();
      vi.setSystemTime(base + 50);
      collector.recordLlmResponse({
        rawContent: 'First attempt response',
        finishReason: 'stop',
        promptTokens: 10,
        completionTokens: 5,
        modelUsed: 'test-model',
      });

      // Simulate attempt 2: reset timing, then mark new start
      // Without reset, the old endMs would persist and could be before the new startMs
      collector.resetLlmTimingForRetry();
      vi.setSystemTime(base + 100);
      collector.markLlmInvocationStart();

      // Simulate LLM failure on attempt 2 (no recordLlmResponse called)
      // finalize() should NOT have negative timing
      const payload = collector.finalize();

      // With reset, llmInvocationMs should be undefined (no end was recorded)
      // because resetLlmTimingForRetry cleared the stale end from attempt 1
      expect(payload.timing.llmInvocationMs).toBeUndefined();
    });

    it('should allow clean timing after reset when new response is recorded', () => {
      const base = 1_000_000;
      vi.setSystemTime(base);
      collector = new DiagnosticCollector(defaultOptions);

      // Attempt 1
      vi.setSystemTime(base + 10);
      collector.markLlmInvocationStart();
      vi.setSystemTime(base + 50);
      collector.recordLlmResponse({
        rawContent: 'First',
        finishReason: 'stop',
        promptTokens: 10,
        completionTokens: 5,
        modelUsed: 'test-model',
      });

      // Attempt 2 with reset
      collector.resetLlmTimingForRetry();
      vi.setSystemTime(base + 100);
      collector.markLlmInvocationStart();
      vi.setSystemTime(base + 115);
      collector.recordLlmResponse({
        rawContent: 'Second',
        finishReason: 'stop',
        promptTokens: 20,
        completionTokens: 10,
        modelUsed: 'test-model',
      });

      const payload = collector.finalize();
      // Timing should reflect only attempt 2's duration (115 - 100 = 15ms)
      expect(payload.timing.llmInvocationMs).toBe(15);
    });
  });

  describe('edge cases', () => {
    it('should handle memories without metadata id', () => {
      collector.recordMemoryRetrieval({
        retrievedMemories: [{ pageContent: 'Memory content', metadata: {} }],
        selectedMemories: [],
        freshModeEnabled: false,
      });

      const payload = collector.finalize();
      expect(payload.memoryRetrieval.memoriesFound[0].id).toBe('unknown');
    });

    it('should handle memories without score', () => {
      collector.recordMemoryRetrieval({
        retrievedMemories: [{ pageContent: 'Memory content', metadata: { id: 'test' } }],
        selectedMemories: [],
        freshModeEnabled: false,
      });

      const payload = collector.finalize();
      expect(payload.memoryRetrieval.memoriesFound[0].score).toBe(0);
    });

    it('should handle empty thinking content string', () => {
      collector.recordPostProcessing({
        rawContent: 'Response',
        deduplicatedContent: 'Response',
        thinkingContent: '', // Empty string, not null
        strippedContent: 'Response',
        finalContent: 'Response',
      });

      const payload = collector.finalize();
      expect(payload.postProcessing.transformsApplied).not.toContain('thinking_extraction');
    });
  });
});
