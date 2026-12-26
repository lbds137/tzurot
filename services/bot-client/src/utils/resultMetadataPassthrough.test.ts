import { describe, it, expect } from 'vitest';
import { type LLMGenerationResult } from '@tzurot/common-types/types/schemas/generation';
import {
  buildErrorResultMetadataPassthrough,
  buildResultMetadataPassthrough,
  omitPresetNotices,
} from './resultMetadataPassthrough.js';

describe('buildResultMetadataPassthrough', () => {
  it('forwards every delivery-relevant metadata field', () => {
    const result = {
      requestId: 'r1',
      success: true,
      content: 'hello',
      metadata: {
        modelUsed: 'free/model',
        routedModel: 'anthropic/claude-x',
        providerUsed: 'openrouter',
        fallbackProviderAttempted: 'zai-coding',
        fallbackFailureCategory: 'credit_exhaustion',
        fallbackFromProvider: 'zai-coding',
        fallthroughTriggered: true,
        quotaFallback: {
          fromModel: 'expensive/primary',
          toModel: 'free/model',
          category: 'credit_exhaustion',
          mode: 'reactive',
        },
        piggybackSkipped: true,
        piggybackModel: 'z-ai/glm-5.3-flash',
        isGuestMode: true,
        freshModeEnabled: false,
        incognitoModeActive: true,
        incognitoKind: 'summon',
        thinkingContent: 'thoughts',
        footerStyle: 'compact',
        ttsAudioKey: 'tts-audio:job-1',
        ttsAudioContentType: 'audio/wav',
        ttsNotices: ['notice'],
        presetNotices: [{ presetName: 'Shared', changeKind: 'updated' }],
        presetNoticeIds: ['11111111-1111-4111-8111-111111111111'],
      },
    } as unknown as LLMGenerationResult;

    const passthrough = buildResultMetadataPassthrough(result);

    expect(passthrough.modelUsed).toBe('free/model');
    expect(passthrough.routedModel).toBe('anthropic/claude-x');
    expect(passthrough.providerUsed).toBe('openrouter');
    expect(passthrough.fallbackProviderAttempted).toBe('zai-coding');
    expect(passthrough.fallbackFailureCategory).toBe('credit_exhaustion');
    expect(passthrough.fallbackFromProvider).toBe('zai-coding');
    expect(passthrough.fallthroughTriggered).toBe(true);
    expect(passthrough.quotaFallback?.fromModel).toBe('expensive/primary');
    expect(passthrough.quotaFallback?.category).toBe('credit_exhaustion');
    expect(passthrough.piggybackSkipped).toBe(true);
    expect(passthrough.piggybackModel).toBe('z-ai/glm-5.3-flash');
    expect(passthrough.incognitoKind).toBe('summon');
    expect(passthrough.ttsNotices).toEqual(['notice']);
    expect(passthrough.presetNotices).toEqual([{ presetName: 'Shared', changeKind: 'updated' }]);
    expect(passthrough.presetNoticeIds).toEqual(['11111111-1111-4111-8111-111111111111']);
    // thinkingContent is deliberately not delivery metadata — persistence
    // reads it from result.metadata directly, so the builder must not forward it.
    expect(passthrough).not.toHaveProperty('thinkingContent');
  });

  it('degrades to all-undefined when metadata is absent', () => {
    const result = {
      requestId: 'r1',
      success: true,
      content: 'hello',
    } as unknown as LLMGenerationResult;

    const passthrough = buildResultMetadataPassthrough(result);

    expect(passthrough.modelUsed).toBeUndefined();
    expect(passthrough.quotaFallback).toBeUndefined();
  });
});

describe('buildErrorResultMetadataPassthrough', () => {
  it('forwards the twelve error-delivery metadata fields and inherits the narrowing', () => {
    const result = {
      requestId: 'r1',
      success: false,
      content: null,
      metadata: {
        modelUsed: 'free/model',
        routedModel: 'anthropic/claude-x',
        providerUsed: 'openrouter',
        fallbackProviderAttempted: 'zai-coding',
        fallbackFailureCategory: 'credit_exhaustion',
        fallbackFromProvider: 'zai-coding',
        fallthroughTriggered: true,
        quotaFallback: {
          fromModel: 'expensive/primary',
          toModel: 'free/model',
          category: 'credit_exhaustion',
          mode: 'reactive',
        },
        piggybackSkipped: true,
        piggybackModel: 'z-ai/glm-5.3-flash',
        isGuestMode: true,
        freshModeEnabled: false,
        incognitoModeActive: false,
        thinkingContent: 'thoughts',
        footerStyle: 'compact',
        ttsAudioKey: 'tts-audio:job-1',
        ttsAudioContentType: 'audio/wav',
        ttsNotices: ['notice'],
        presetNotices: [{ presetName: 'Shared', changeKind: 'updated' }],
        presetNoticeIds: ['11111111-1111-4111-8111-111111111111'],
      },
    } as unknown as LLMGenerationResult;

    const passthrough = buildErrorResultMetadataPassthrough(result);

    expect(passthrough.modelUsed).toBe('free/model');
    expect(passthrough.providerUsed).toBe('openrouter');
    expect(passthrough.fallbackProviderAttempted).toBe('zai-coding');
    expect(passthrough.fallbackFailureCategory).toBe('credit_exhaustion');
    expect(passthrough.fallbackFromProvider).toBe('zai-coding');
    expect(passthrough.fallthroughTriggered).toBe(true);
    expect(passthrough.quotaFallback?.fromModel).toBe('expensive/primary');
    expect(passthrough.quotaFallback?.category).toBe('credit_exhaustion');
    expect(passthrough.piggybackSkipped).toBe(true);
    expect(passthrough.piggybackModel).toBe('z-ai/glm-5.3-flash');
    expect(passthrough.isGuestMode).toBe(true);
    expect(passthrough.freshModeEnabled).toBe(false);
    expect(passthrough.incognitoModeActive).toBe(false);
    expect(passthrough.footerStyle).toBe('compact');

    // Pinned narrowing: the error subset omits routedModel, the TTS fields,
    // and the preset-change notice fields (which stay pending on failure).
    expect(passthrough).not.toHaveProperty('routedModel');
    expect(passthrough).not.toHaveProperty('ttsAudioKey');
    expect(passthrough).not.toHaveProperty('ttsAudioContentType');
    expect(passthrough).not.toHaveProperty('ttsNotices');
    expect(passthrough).not.toHaveProperty('presetNotices');
    expect(passthrough).not.toHaveProperty('presetNoticeIds');
  });

  it('is the success passthrough minus exactly the six omitted keys', () => {
    const result = {
      requestId: 'r1',
      success: false,
      content: null,
      metadata: {
        modelUsed: 'free/model',
        routedModel: 'anthropic/claude-x',
        providerUsed: 'openrouter',
        fallbackProviderAttempted: 'zai-coding',
        fallbackFailureCategory: 'credit_exhaustion',
        fallbackFromProvider: 'zai-coding',
        fallthroughTriggered: true,
        quotaFallback: {
          fromModel: 'expensive/primary',
          toModel: 'free/model',
          category: 'credit_exhaustion',
          mode: 'reactive',
        },
        piggybackSkipped: true,
        piggybackModel: 'z-ai/glm-5.3-flash',
        isGuestMode: true,
        freshModeEnabled: false,
        incognitoModeActive: false,
        thinkingContent: 'thoughts',
        footerStyle: 'compact',
        ttsAudioKey: 'tts-audio:job-1',
        ttsAudioContentType: 'audio/wav',
        ttsNotices: ['notice'],
        presetNotices: [{ presetName: 'Shared', changeKind: 'updated' }],
        presetNoticeIds: ['11111111-1111-4111-8111-111111111111'],
      },
    } as unknown as LLMGenerationResult;

    // The error subset is DERIVED from the success builder by omission, so a
    // field the success builder forwards and the omission list does not name
    // reaches the error delivery paths without any edit here.
    const expected: Record<string, unknown> = { ...buildResultMetadataPassthrough(result) };
    delete expected.routedModel;
    delete expected.ttsAudioKey;
    delete expected.ttsAudioContentType;
    delete expected.ttsNotices;
    delete expected.presetNotices;
    delete expected.presetNoticeIds;

    expect(buildErrorResultMetadataPassthrough(result)).toEqual(expected);
  });
});

describe('buildErrorResultMetadataPassthrough — failure', () => {
  it('carries the error category and reference id for the footer Failed line', () => {
    const result = {
      requestId: 'r1',
      success: false,
      errorInfo: {
        type: 'permanent',
        category: 'credit_exhaustion',
        userMessage: 'x',
        technicalMessage: 'y',
        referenceId: 'a1b2c3',
        shouldRetry: false,
      },
      metadata: { modelUsed: 'free/model' },
    } as unknown as LLMGenerationResult;

    expect(buildErrorResultMetadataPassthrough(result).failure).toEqual({
      category: 'credit_exhaustion',
      referenceId: 'a1b2c3',
    });
  });

  it('sets no failure without errorInfo, and the success builder never sets one', () => {
    const result = { requestId: 'r1', success: false } as unknown as LLMGenerationResult;
    expect(buildErrorResultMetadataPassthrough(result)).not.toHaveProperty('failure');
    expect(buildResultMetadataPassthrough(result)).not.toHaveProperty('failure');
  });
});

describe('omitPresetNotices', () => {
  it('drops presetNotices and presetNoticeIds while keeping all other fields', () => {
    const input = {
      modelUsed: 'free/model',
      footerStyle: 'compact' as const,
      presetNotices: [{ presetName: 'Shared', changeKind: 'updated' as const }],
      presetNoticeIds: ['11111111-1111-4111-8111-111111111111'],
    };

    const stripped = omitPresetNotices(input);

    expect(stripped).toEqual({
      modelUsed: 'free/model',
      footerStyle: 'compact',
    });
    expect(stripped).not.toHaveProperty('presetNotices');
    expect(stripped).not.toHaveProperty('presetNoticeIds');
    expect(input.presetNotices).toHaveLength(1);
    expect(input.presetNoticeIds).toHaveLength(1);
  });
});
