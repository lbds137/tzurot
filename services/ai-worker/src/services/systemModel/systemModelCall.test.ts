/**
 * Provider-routing tests for invokeSystemModel / resolveSystemModelRoute.
 *
 * These need getConfig mocked (zai vs openrouter routes), which is why they
 * live apart from the callers' own suites. Asserts what crosses the
 * createChatModel seam: provider, key, and the bare-vs-prefixed model id.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AIMessage } from '@langchain/core/messages';

const getConfigMock = vi.hoisted(() => vi.fn());
vi.mock('@tzurot/common-types/config/config', async importOriginal => {
  const actual = await importOriginal<typeof import('@tzurot/common-types/config/config')>();
  return { ...actual, getConfig: (): unknown => getConfigMock() };
});

const mockModelGenerate = vi.hoisted(() =>
  vi.fn().mockResolvedValue({
    generations: [
      [
        {
          text: '{"facts": []}',
          message: {
            content: '{"facts": []}',
            usage_metadata: { input_tokens: 10, output_tokens: 5 },
          },
        },
      ],
    ],
  })
);
const createChatModelMock = vi.hoisted(() =>
  vi.fn().mockReturnValue({
    model: {
      generate: mockModelGenerate,
    },
    modelName: 'x',
  })
);
vi.mock('../ModelFactory.js', () => ({
  createChatModel: createChatModelMock,
}));

const warnMock = vi.hoisted(() => vi.fn());
vi.mock('@tzurot/common-types/utils/logger', async importOriginal => {
  const actual = await importOriginal<typeof import('@tzurot/common-types/utils/logger')>();
  return {
    ...actual,
    // Only this module's logger shares warnMock; other modules get their own spy.
    createLogger: (name: string) => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: name === 'systemModelCall' ? warnMock : vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { invokeSystemModel, resolveSystemModelRoute } from './systemModelCall.js';
import { AIProvider } from '@tzurot/common-types/constants/ai';
import {
  registerSystemSettings,
  resetSystemSettingsRegistration,
  type SystemSettingsService,
} from '@tzurot/common-types/services/SystemSettingsService';

/** Register system model/provider fixtures through the ambient accessor. */
function setExtractionSettings(settings: { model?: string; provider?: string }): void {
  const values: Record<string, unknown> = {
    extractionModel: settings.model ?? 'z-ai/glm-5.2',
    extractionProvider: settings.provider ?? 'openrouter',
  };
  registerSystemSettings({
    get: (key: string) => values[key],
  } as unknown as SystemSettingsService);
}

afterEach(() => resetSystemSettingsRegistration());

const baseConfig = {
  ZAI_CODING_API_KEY: undefined as string | undefined,
};

describe('resolveSystemModelRoute', () => {
  beforeEach(() => vi.clearAllMocks());

  it('routes to z.ai with the system key when configured', () => {
    setExtractionSettings({ provider: 'zai-coding' });
    getConfigMock.mockReturnValue({ ...baseConfig, ZAI_CODING_API_KEY: 'zai-system-key' });
    expect(resolveSystemModelRoute()).toEqual({
      provider: 'zai-coding',
      apiKey: 'zai-system-key',
    });
  });

  it('falls back to OpenRouter when zai-coding is set WITHOUT a key (misconfiguration)', () => {
    setExtractionSettings({ provider: 'zai-coding' });
    getConfigMock.mockReturnValue(baseConfig);
    expect(resolveSystemModelRoute()).toEqual({ provider: 'openrouter' });
  });
});

describe('invokeSystemModel provider seam', () => {
  beforeEach(() => vi.clearAllMocks());

  it('z.ai route: system key attached and the z-ai/ prefix stripped to the bare model id', async () => {
    setExtractionSettings({ provider: 'zai-coding' });
    getConfigMock.mockReturnValue({ ...baseConfig, ZAI_CODING_API_KEY: 'zai-system-key' });

    const result = await invokeSystemModel('prompt', {
      appTitleSuffix: 'Test',
      timeoutMs: 1000,
      maxTokens: 1000,
    });

    expect(createChatModelMock).toHaveBeenCalledWith(
      expect.objectContaining({
        modelName: 'glm-5.2', // bare — z.ai-direct rejects the OpenRouter prefix
        provider: 'zai-coding',
        apiKey: 'zai-system-key',
      })
    );
    expect(result).toEqual({
      content: '{"facts": []}',
      tokensIn: 10,
      tokensOut: 5,
      provider: 'zai-coding',
      // The SETTING's form, not the bare id the request carried. Callers write
      // this into usage_logs, whose model column has always recorded the
      // prefixed name regardless of which route billed it.
      model: 'z-ai/glm-5.2',
    });
  });

  it('z.ai route: strips a mixed-case z-ai/ prefix (widening — case-sensitive startsWith used to leave this unstripped and 400)', async () => {
    setExtractionSettings({ provider: 'zai-coding', model: 'Z-AI/glm-5' });
    getConfigMock.mockReturnValue({ ...baseConfig, ZAI_CODING_API_KEY: 'zai-system-key' });

    await invokeSystemModel('prompt', { appTitleSuffix: 'Test', timeoutMs: 1000, maxTokens: 1000 });

    expect(createChatModelMock).toHaveBeenCalledWith(
      expect.objectContaining({ modelName: 'glm-5' })
    );
  });

  it('default route: OpenRouter keeps the prefixed model id and attaches no key', async () => {
    setExtractionSettings({});
    getConfigMock.mockReturnValue(baseConfig);

    await invokeSystemModel('prompt', { appTitleSuffix: 'Test', timeoutMs: 1000, maxTokens: 1000 });

    const args = createChatModelMock.mock.calls[0][0] as Record<string, unknown>;
    expect(args.modelName).toBe('z-ai/glm-5.2');
    expect(args.provider).toBe('openrouter');
    expect(args).not.toHaveProperty('apiKey');
    expect(args.appTitleSuffix).toBe('Test');
    // The bot's own OpenRouter key pays for operator-initiated system calls.
    expect(args.botPays).toBe(true);
  });

  it('forwards the prompt and timeout across the model seam (generate, via invokeModelGuarded)', async () => {
    setExtractionSettings({});
    getConfigMock.mockReturnValue(baseConfig);

    await invokeSystemModel('the actual prompt text', {
      appTitleSuffix: 'Test',
      timeoutMs: 4242,
      maxTokens: 1000,
    });

    expect(mockModelGenerate).toHaveBeenCalledWith(
      [[expect.objectContaining({ content: 'the actual prompt text' })]],
      { timeout: 4242 },
      undefined
    );
  });

  it('forwards maxTokens and omits thinking when thinking is not supplied (no key present, not just undefined-valued)', async () => {
    setExtractionSettings({});
    getConfigMock.mockReturnValue(baseConfig);

    await invokeSystemModel('prompt', { appTitleSuffix: 'Test', timeoutMs: 1000, maxTokens: 1000 });

    const args = createChatModelMock.mock.calls[0][0] as Record<string, unknown>;
    expect(Object.keys(args)).not.toContain('thinking');
    expect(args.maxTokens).toBe(1000);
  });

  it('forwards thinking and maxTokens when both are supplied', async () => {
    setExtractionSettings({});
    getConfigMock.mockReturnValue(baseConfig);

    await invokeSystemModel('prompt', {
      appTitleSuffix: 'Test',
      timeoutMs: 1000,
      thinking: 'off',
      maxTokens: 512,
    });

    expect(createChatModelMock).toHaveBeenCalledWith(
      expect.objectContaining({ thinking: 'off', maxTokens: 512 })
    );
  });

  it('an explicit route overrides what resolveSystemModelRoute would return', async () => {
    setExtractionSettings({ provider: 'openrouter' });
    getConfigMock.mockReturnValue(baseConfig);

    await invokeSystemModel('prompt', {
      appTitleSuffix: 'Test',
      timeoutMs: 1000,
      maxTokens: 1000,
      route: { provider: AIProvider.ZaiCoding, apiKey: 'gate-key' },
    });

    expect(createChatModelMock).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'zai-coding',
        apiKey: 'gate-key',
        modelName: 'glm-5.2',
      })
    );
  });

  it('a zero-choices 200 rejects as a classified EMPTY_RESPONSE instead of a TypeError', async () => {
    setExtractionSettings({});
    getConfigMock.mockReturnValue(baseConfig);
    mockModelGenerate.mockResolvedValueOnce({ generations: [[]] });

    await expect(
      invokeSystemModel('prompt', { appTitleSuffix: 'Test', timeoutMs: 1000, maxTokens: 1000 })
    ).rejects.toThrow('LLM returned empty response');
  });

  it('runs the OpenRouter extractor on the response: drops __raw_response, keeps the diagnostics, leaves content intact', async () => {
    setExtractionSettings({});
    getConfigMock.mockReturnValue(baseConfig);

    const sentinelContent = 'Distilled roster blurb summary text.';
    const fixture = new AIMessage({
      content: sentinelContent,
      response_metadata: { finish_reason: 'stop' },
      additional_kwargs: {
        __raw_response: {
          provider: 'Parasail',
          choices: [{ message: { role: 'assistant', content: sentinelContent } }],
        },
      },
    });

    createChatModelMock.mockReturnValueOnce({
      model: { generate: mockModelGenerate },
      modelName: 'x',
      expectsRawResponse: true,
    });
    mockModelGenerate.mockResolvedValueOnce({
      generations: [[{ text: '', message: fixture }]],
    });

    const result = await invokeSystemModel('prompt', {
      appTitleSuffix: 'Test',
      timeoutMs: 1000,
      maxTokens: 1000,
    });

    expect((fixture.additional_kwargs as Record<string, unknown>).__raw_response).toBeUndefined();
    expect((fixture.response_metadata as Record<string, unknown>).openrouter).toMatchObject({
      provider: 'Parasail',
    });
    expect(result.content).toBe(sentinelContent);
  });

  it('warns once when output tokens reach the maxTokens cap (likely truncation)', async () => {
    setExtractionSettings({});
    getConfigMock.mockReturnValue(baseConfig);
    mockModelGenerate.mockResolvedValueOnce({
      generations: [
        [
          {
            text: '{"facts": []}',
            message: {
              content: '{"facts": []}',
              usage_metadata: { input_tokens: 10, output_tokens: 512 },
            },
          },
        ],
      ],
    });

    const result = await invokeSystemModel('prompt', {
      appTitleSuffix: 'Test',
      timeoutMs: 1000,
      maxTokens: 512,
    });

    expect(result.tokensOut).toBe(512);
    expect(warnMock).toHaveBeenCalledTimes(1);
    expect(warnMock).toHaveBeenCalledWith(
      expect.objectContaining({ tokensOut: 512, maxTokens: 512 }),
      'System model response is likely truncated (output reached max_tokens or finish reason was length)'
    );
  });

  it('warns once when the provider reports a length finish reason below the maxTokens cap', async () => {
    setExtractionSettings({});
    getConfigMock.mockReturnValue(baseConfig);
    mockModelGenerate.mockResolvedValueOnce({
      generations: [
        [
          {
            text: '{"facts": [',
            message: {
              content: '{"facts": [',
              usage_metadata: { input_tokens: 10, output_tokens: 5 },
              response_metadata: { finish_reason: 'length' },
            },
          },
        ],
      ],
    });

    await invokeSystemModel('prompt', { appTitleSuffix: 'Test', timeoutMs: 1000, maxTokens: 1000 });

    expect(warnMock).toHaveBeenCalledTimes(1);
    expect(warnMock).toHaveBeenCalledWith(
      expect.objectContaining({ tokensOut: 5, maxTokens: 1000, finishReason: 'length' }),
      'System model response is likely truncated (output reached max_tokens or finish reason was length)'
    );
  });

  it('does not warn when output tokens stay below the maxTokens cap', async () => {
    setExtractionSettings({});
    getConfigMock.mockReturnValue(baseConfig);

    // Default fixture reports 5 output tokens against a cap of 1000.
    await invokeSystemModel('prompt', { appTitleSuffix: 'Test', timeoutMs: 1000, maxTokens: 1000 });

    expect(warnMock).not.toHaveBeenCalled();
  });

  it('promotes reasoning into the returned content when the response content is empty', async () => {
    setExtractionSettings({});
    getConfigMock.mockReturnValue(baseConfig);

    const sentinelReasoning = 'The distilled summary the model misplaced into reasoning.';
    const fixture = new AIMessage({
      content: '',
      response_metadata: { finish_reason: 'stop' },
      additional_kwargs: {
        __raw_response: {
          provider: 'Parasail',
          choices: [{ message: { role: 'assistant', content: '', reasoning: sentinelReasoning } }],
        },
      },
    });

    createChatModelMock.mockReturnValueOnce({
      model: { generate: mockModelGenerate },
      modelName: 'x',
      expectsRawResponse: true,
    });
    mockModelGenerate.mockResolvedValueOnce({
      generations: [[{ text: '', message: fixture }]],
    });

    const result = await invokeSystemModel('prompt', {
      appTitleSuffix: 'Test',
      timeoutMs: 1000,
      maxTokens: 1000,
    });

    expect(result.content).toBe(sentinelReasoning);
    expect((fixture.additional_kwargs as Record<string, unknown>).__raw_response).toBeUndefined();
  });
});
