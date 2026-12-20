/**
 * PersonalityDefaults Unit Tests
 * Tests placeholder replacement and config merging logic
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { replacePlaceholders, deriveAvatarUrl, mapToPersonality } from './PersonalityDefaults.js';
import type { DatabasePersonality } from './PersonalityValidator.js';
import type { MappedLlmConfig } from '@tzurot/common-types/services/LlmConfigMapper';
import { PLACEHOLDERS } from '@tzurot/common-types/constants/message';
import {
  registerSystemSettings,
  resetSystemSettingsRegistration,
  type SystemSettingsService,
} from '@tzurot/common-types/services/SystemSettingsService';

/**
 * Factory function to create a complete DatabasePersonality mock with sensible defaults.
 * Override specific fields as needed in individual tests.
 */
function createMockDatabasePersonality(
  overrides: Partial<DatabasePersonality> = {}
): DatabasePersonality {
  return {
    id: 'test-id',
    name: 'TestBot',
    displayName: null,
    slug: 'test-bot',
    isPublic: true,
    ownerId: 'owner-123',
    createdAt: new Date('2024-01-21T12:00:00.000Z'),
    updatedAt: new Date('2024-01-21T12:00:00.000Z'),
    systemPrompt: null,
    defaultConfigLink: null,
    characterInfo: 'A helpful AI assistant',
    personalityTraits: 'Friendly and knowledgeable',
    personalityTone: null,
    personalityAge: null,
    personalityAppearance: null,
    personalityLikes: null,
    personalityDislikes: null,
    conversationalGoals: null,
    conversationalExamples: null,
    errorMessage: null,
    voiceEnabled: false,
    ...overrides,
  };
}

describe('PersonalityDefaults', () => {
  describe('replacePlaceholders', () => {
    it('should normalize {user} placeholder', () => {
      const result = replacePlaceholders('Hello {user}!', 'TestBot');
      expect(result).toBe('Hello {user}!');
    });

    it('should replace {{user}} with {user}', () => {
      const result = replacePlaceholders('Hello {{user}}!', 'TestBot');
      expect(result).toBe('Hello {user}!');
    });

    it('should replace {assistant} with personality name', () => {
      const result = replacePlaceholders('I am {assistant}', 'TestBot');
      expect(result).toBe('I am TestBot');
    });

    it('should replace {shape} with personality name', () => {
      const result = replacePlaceholders('I am {shape}', 'TestBot');
      expect(result).toBe('I am TestBot');
    });

    it('should replace {{char}} with personality name', () => {
      const result = replacePlaceholders('I am {{char}}', 'TestBot');
      expect(result).toBe('I am TestBot');
    });

    it('should replace {personality} with personality name', () => {
      const result = replacePlaceholders('I am {personality}', 'TestBot');
      expect(result).toBe('I am TestBot');
    });

    it('should handle multiple placeholders', () => {
      const result = replacePlaceholders(
        'Hello {{user}}, I am {assistant}. I am also {shape}.',
        'TestBot'
      );
      expect(result).toBe('Hello {user}, I am TestBot. I am also TestBot.');
    });

    it('should return undefined for null input', () => {
      const result = replacePlaceholders(null, 'TestBot');
      expect(result).toBeUndefined();
    });

    it('should return undefined for undefined input', () => {
      const result = replacePlaceholders(undefined, 'TestBot');
      expect(result).toBeUndefined();
    });

    it('should return undefined for empty string', () => {
      const result = replacePlaceholders('', 'TestBot');
      expect(result).toBeUndefined();
    });

    it('replaces BOTH occurrences of {{user}} — pins the global (g) regex flag, not just the replacement string', () => {
      const result = replacePlaceholders('Hi {{user}}, bye {{user}}', 'TestBot');
      expect(result).toBe('Hi {user}, bye {user}');
    });

    it.each(PLACEHOLDERS.ASSISTANT)(
      'replaces BOTH occurrences of assistant placeholder %s — pins the global (g) regex flag',
      placeholder => {
        const result = replacePlaceholders(`A: ${placeholder} B: ${placeholder}`, 'TestBot');
        expect(result).toBe('A: TestBot B: TestBot');
      }
    );

    it('preserves literal $ replacement sequences in personalityName', () => {
      const name = "Cash $$ $& $` $'";
      const result = replacePlaceholders('Prefix {assistant} suffix {{char}} end', name);
      expect(result).toBe(`Prefix ${name} suffix ${name} end`);
    });
  });

  describe('deriveAvatarUrl', () => {
    const originalEnv = process.env;
    const mockLogger = {
      warn: vi.fn(),
    };
    // Fixed timestamp for deterministic tests
    const testDate = new Date('2024-01-21T12:00:00.000Z');
    const expectedTimestamp = testDate.getTime(); // 1705838400000

    beforeEach(() => {
      vi.resetModules();
      process.env = { ...originalEnv };
    });

    afterEach(() => {
      process.env = originalEnv;
      vi.clearAllMocks();
    });

    it('should derive avatar URL with path-based cache-busting from PUBLIC_GATEWAY_URL', () => {
      process.env.PUBLIC_GATEWAY_URL = 'https://public.example.com';
      const result = deriveAvatarUrl('test-bot', testDate, mockLogger);
      expect(result).toBe(`https://public.example.com/avatars/test-bot-${expectedTimestamp}.png`);
    });

    it('should fallback to GATEWAY_URL if PUBLIC_GATEWAY_URL not set', () => {
      delete process.env.PUBLIC_GATEWAY_URL;
      process.env.GATEWAY_URL = 'http://localhost:3000';
      const result = deriveAvatarUrl('test-bot', testDate, mockLogger);
      expect(result).toBe(`http://localhost:3000/avatars/test-bot-${expectedTimestamp}.png`);
    });

    it('strips trailing slashes so the derived path never doubles the separator', () => {
      process.env.PUBLIC_GATEWAY_URL = 'https://public.example.com/';
      const result = deriveAvatarUrl('test-bot', testDate, mockLogger);
      expect(result).toBe(`https://public.example.com/avatars/test-bot-${expectedTimestamp}.png`);

      // Doubled-slash misconfig: the bounded multi-slash strip's reason to exist.
      process.env.PUBLIC_GATEWAY_URL = 'https://public.example.com//';
      const doubled = deriveAvatarUrl('test-bot', testDate, mockLogger);
      expect(doubled).toBe(`https://public.example.com/avatars/test-bot-${expectedTimestamp}.png`);
    });

    it('treats a slash-only URL as unconfigured (strips to empty, warns)', () => {
      delete process.env.PUBLIC_GATEWAY_URL;
      process.env.GATEWAY_URL = '/';
      const result = deriveAvatarUrl('test-bot', testDate, mockLogger);
      expect(result).toBeUndefined();
      expect(mockLogger.warn).toHaveBeenCalled();
    });

    it('should return undefined and log warning if no URL configured', () => {
      delete process.env.PUBLIC_GATEWAY_URL;
      delete process.env.GATEWAY_URL;
      const result = deriveAvatarUrl('test-bot', testDate, mockLogger);
      expect(result).toBeUndefined();
      expect(mockLogger.warn).toHaveBeenCalled();
    });

    it('should include different timestamps for different update times', () => {
      process.env.PUBLIC_GATEWAY_URL = 'https://example.com';
      const date1 = new Date('2024-01-01T00:00:00.000Z');
      const date2 = new Date('2024-06-15T00:00:00.000Z');

      const result1 = deriveAvatarUrl('cold', date1, mockLogger);
      const result2 = deriveAvatarUrl('cold', date2, mockLogger);

      expect(result1).not.toBe(result2);
      expect(result1).toContain(`cold-${date1.getTime()}.png`);
      expect(result2).toContain(`cold-${date2.getTime()}.png`);
    });
  });

  describe('mapToPersonality', () => {
    const mockLogger = {
      warn: vi.fn(),
    };
    // Fixed timestamp for deterministic tests
    const testDate = new Date('2024-01-21T12:00:00.000Z');
    const expectedTimestamp = testDate.getTime();

    beforeEach(() => {
      process.env.GATEWAY_URL = 'http://localhost:3000';
      vi.clearAllMocks();
    });

    it('the nothing-configured terminal reads the LIVE fallbackTextModel setting (divergent-from-fallback value)', () => {
      // A divergent registered value proves the live read — the registry
      // fallback could coincidentally match a constant and prove nothing.
      registerSystemSettings({
        get: (key: string) => (key === 'fallbackTextModel' ? 'divergent/text-terminal' : undefined),
      } as unknown as SystemSettingsService);
      try {
        const result = mapToPersonality(createMockDatabasePersonality(), null, mockLogger);
        expect(result.model).toBe('divergent/text-terminal');
      } finally {
        resetSystemSettingsRegistration();
      }
    });

    it('should map database personality with personality-specific config', () => {
      const dbPersonality = createMockDatabasePersonality({
        displayName: 'Test Bot',
        updatedAt: testDate,
        systemPrompt: {
          content: 'You are a helpful assistant named {assistant}',
        },
        defaultConfigLink: {
          llmConfig: {
            model: 'anthropic/claude-sonnet-4.5',
            provider: 'openrouter',
            advancedParameters: {
              temperature: 0.7,
              max_tokens: 4096,
            },
            contextWindowTokens: 200000,
          },
        },
      });

      const result = mapToPersonality(dbPersonality, null, mockLogger);

      expect(result.id).toBe('test-id');
      expect(result.name).toBe('TestBot');
      expect(result.displayName).toBe('Test Bot');
      expect(result.slug).toBe('test-bot');
      expect(result.systemPrompt).toBe('You are a helpful assistant named TestBot');
      expect(result.model).toBe('anthropic/claude-sonnet-4.5');
      expect(result.temperature).toBe(0.7);
      expect(result.maxTokens).toBe(4096);
      // Avatar URL includes path-based cache-busting (timestamp in filename)
      expect(result.avatarUrl).toBe(
        `http://localhost:3000/avatars/test-bot-${expectedTimestamp}.png`
      );
    });

    it('should use global default config when personality has no specific config', () => {
      const dbPersonality = createMockDatabasePersonality({
        updatedAt: testDate,
        personalityTraits: 'Friendly',
      });

      const globalConfig: MappedLlmConfig = {
        model: 'global-model',
        provider: 'openrouter',
        temperature: 0.8,
        maxTokens: 2048,
        contextWindowTokens: 100000,
      };

      const result = mapToPersonality(dbPersonality, globalConfig, mockLogger);

      expect(result.model).toBe('global-model');
      expect(result.temperature).toBe(0.8);
      expect(result.maxTokens).toBe(2048);
      expect(result.displayName).toBe('TestBot'); // Falls back to name
    });

    it('should preserve Unicode displayName with SMP characters', () => {
      // SMP characters like Mathematical Bold Italic are codepoints > U+FFFF
      // They require UTF-16 surrogate pairs in JavaScript
      const unicodeDisplayName = '𝑷𝒆𝒓𝒔𝒆𝒑𝒉𝒐𝒏𝒆 ☠🥀'; // Mathematical Bold Italic + emojis
      const dbPersonality = createMockDatabasePersonality({
        name: 'persephone',
        displayName: unicodeDisplayName,
        slug: 'persephone',
        updatedAt: testDate,
      });

      const result = mapToPersonality(dbPersonality, null, mockLogger);

      // Verify displayName is preserved exactly (not replaced with name)
      expect(result.displayName).toBe(unicodeDisplayName);
      expect(result.displayName).not.toBe('persephone');

      // Verify the SMP characters are preserved (codepoint > U+FFFF means surrogate pairs)
      const firstCodepoint = result.displayName.codePointAt(0);
      expect(firstCodepoint).toBeGreaterThan(0xffff); // SMP character preserved
    });

    it('should fall back to name when displayName is null', () => {
      const dbPersonality = createMockDatabasePersonality({
        name: 'FallbackBot',
        slug: 'fallback-bot',
        updatedAt: testDate,
      });

      const result = mapToPersonality(dbPersonality, null, mockLogger);

      expect(result.displayName).toBe('FallbackBot');
    });

    it('should include the thinking level from personality LlmConfig', () => {
      const dbPersonality = createMockDatabasePersonality({
        name: 'ReasoningBot',
        slug: 'reasoning-bot',
        updatedAt: testDate,
        defaultConfigLink: {
          llmConfig: {
            model: 'deepseek/deepseek-r1',
            provider: 'openrouter',
            advancedParameters: {
              temperature: 0.7,
              top_p: 0.95,
              thinking: 'medium',
            },
            contextWindowTokens: 131072,
          },
        },
      });

      const result = mapToPersonality(dbPersonality, null, mockLogger);

      // CRITICAL: the thinking level must flow through to LoadedPersonality
      // This was the root cause of beta.60-62 thinking breakage
      expect(result.thinking).toBe('medium');

      // maxTokens should be undefined when not explicitly set in advancedParameters
      // This allows ModelFactory.getEffectiveMaxTokens() to auto-scale for reasoning models
      expect(result.maxTokens).toBeUndefined();
    });

    it('should include the thinking level from global default when personality has none', () => {
      const dbPersonality = createMockDatabasePersonality({
        name: 'NoConfigBot',
        slug: 'no-config-bot',
        updatedAt: testDate,
      });

      const globalConfig: MappedLlmConfig = {
        model: 'global-model',
        provider: 'openrouter',
        temperature: 0.8,
        maxTokens: 2048,
        contextWindowTokens: 100000,
        thinking: 'high',
      };

      const result = mapToPersonality(dbPersonality, globalConfig, mockLogger);

      // Should inherit the thinking level from global config
      expect(result.thinking).toBe('high');
    });

    it('should NOT fill in default maxTokens when not in advancedParameters', () => {
      // REGRESSION TEST: Previously PersonalityDefaults always filled in AI_DEFAULTS.MAX_TOKENS (4096)
      // as a fallback, which masked the "not set" state and prevented ModelFactory from
      // auto-scaling maxTokens for reasoning models based on effort level.
      const dbPersonality = createMockDatabasePersonality({
        name: 'NoMaxTokensBot',
        slug: 'no-max-tokens-bot',
        updatedAt: testDate,
        defaultConfigLink: {
          llmConfig: {
            model: 'z-ai/glm-4.5-air:free',
            provider: 'openrouter',
            advancedParameters: {
              temperature: 1,
              top_p: 0.95,
              thinking: 'medium',
              // NOTE: no max_tokens here — should NOT default to 4096
            },
            contextWindowTokens: 131072,
          },
        },
      });

      const result = mapToPersonality(dbPersonality, null, mockLogger);

      // maxTokens must be undefined so ModelFactory can auto-scale based on the thinking level
      expect(result.maxTokens).toBeUndefined();
      // Other config fields should still be populated
      expect(result.model).toBe('z-ai/glm-4.5-air:free');
      expect(result.temperature).toBe(1);
      expect(result.thinking).toBe('medium');
    });

    it('should use explicit max_tokens from advancedParameters when set', () => {
      const dbPersonality = createMockDatabasePersonality({
        name: 'ExplicitMaxTokensBot',
        slug: 'explicit-max-tokens-bot',
        updatedAt: testDate,
        defaultConfigLink: {
          llmConfig: {
            model: 'anthropic/claude-sonnet-4.5',
            provider: 'openrouter',
            advancedParameters: {
              temperature: 0.7,
              max_tokens: 16384, // Explicitly set
            },
            contextWindowTokens: 200000,
          },
        },
      });

      const result = mapToPersonality(dbPersonality, null, mockLogger);

      // Explicit value should be preserved
      expect(result.maxTokens).toBe(16384);
    });

    it('should replace placeholders in all character fields', () => {
      const dbPersonality = createMockDatabasePersonality({
        updatedAt: testDate,
        systemPrompt: {
          content: 'I am {assistant}',
        },
        characterInfo: '{assistant} is helpful',
        personalityTraits: '{assistant} is friendly',
        personalityTone: '{assistant} speaks casually',
        personalityAge: '{assistant} is ageless',
        personalityAppearance: '{assistant} has a blue avatar',
        personalityLikes: '{assistant} likes coding',
        personalityDislikes: '{assistant} dislikes bugs',
        conversationalGoals: 'Help {{user}} learn',
        conversationalExamples: '{assistant}: How can I help?',
      });

      const result = mapToPersonality(dbPersonality, null, mockLogger);

      expect(result.systemPrompt).toBe('I am TestBot');
      expect(result.characterInfo).toBe('TestBot is helpful');
      expect(result.personalityTraits).toBe('TestBot is friendly');
      expect(result.personalityTone).toBe('TestBot speaks casually');
      expect(result.personalityAge).toBe('TestBot is ageless');
      expect(result.personalityAppearance).toBe('TestBot has a blue avatar');
      expect(result.personalityLikes).toBe('TestBot likes coding');
      expect(result.personalityDislikes).toBe('TestBot dislikes bugs');
      expect(result.conversationalGoals).toBe('Help {user} learn');
      expect(result.conversationalExamples).toBe('TestBot: How can I help?');
    });

    it('should prioritize personality config over global config (cascade priority)', () => {
      // Personality has its own config via defaultConfigLink; global config differs.
      // Personality-scoped values must win over the global default.
      const dbPersonality = createMockDatabasePersonality({
        name: 'CustomBot',
        slug: 'custom-bot',
        updatedAt: testDate,
        defaultConfigLink: {
          llmConfig: {
            model: 'anthropic/claude-3-opus',
            provider: 'openrouter',
            advancedParameters: {
              temperature: 0.9,
              max_tokens: 4096,
            },
            contextWindowTokens: 200000,
          },
        },
      });

      // Global config has different values - should be overridden by personality
      const globalConfig: MappedLlmConfig = {
        model: 'openai/gpt-4',
        provider: 'openrouter',
        temperature: 0.5,
        maxTokens: 2048,
        contextWindowTokens: 100000,
      };

      const result = mapToPersonality(dbPersonality, globalConfig, mockLogger);

      // Personality config should take priority over global config
      expect(result.model).toBe('anthropic/claude-3-opus'); // From personality, not global
      expect(result.temperature).toBe(0.9); // From personality, not global (0.5)
      expect(result.contextWindowTokens).toBe(200000); // From personality, not global (100000)
    });

    it('provider cascade: personality-scoped provider wins over global', () => {
      const dbPersonality = createMockDatabasePersonality({
        updatedAt: testDate,
        defaultConfigLink: {
          llmConfig: {
            model: 'z-ai/glm-4.6',
            provider: 'zai-coding',
            advancedParameters: {},
            contextWindowTokens: 131072,
          },
        },
      });
      const globalConfig: MappedLlmConfig = {
        model: 'global-model',
        provider: 'openrouter',
        contextWindowTokens: 100000,
      };

      const result = mapToPersonality(dbPersonality, globalConfig, mockLogger);

      expect(result.provider).toBe('zai-coding');
    });

    it('provider cascade: falls back to the literal string "openrouter" when neither personality nor global config sets it', () => {
      const dbPersonality = createMockDatabasePersonality({ updatedAt: testDate });

      const result = mapToPersonality(dbPersonality, null, mockLogger);

      expect(result.provider).toBe('openrouter');
    });

    it('forwards every sampling field from the personality config', () => {
      const dbPersonality = createMockDatabasePersonality({
        updatedAt: testDate,
        defaultConfigLink: {
          llmConfig: {
            model: 'anthropic/claude-sonnet-4.5',
            provider: 'openrouter',
            advancedParameters: {
              top_p: 0.42,
              top_k: 17,
              frequency_penalty: 0.3,
              presence_penalty: 0.4,
              repetition_penalty: 1.1,
            },
            contextWindowTokens: 200000,
          },
        },
      });

      const result = mapToPersonality(dbPersonality, null, mockLogger);

      expect(result.topP).toBe(0.42);
      expect(result.topK).toBe(17);
      expect(result.frequencyPenalty).toBe(0.3);
      expect(result.presencePenalty).toBe(0.4);
      expect(result.repetitionPenalty).toBe(1.1);
    });

    it('maps a null systemPrompt to the empty string, not undefined/falsy', () => {
      const dbPersonality = createMockDatabasePersonality({
        updatedAt: testDate,
        systemPrompt: null,
      });

      const result = mapToPersonality(dbPersonality, null, mockLogger);

      expect(result.systemPrompt).toBe('');
    });

    it('passes through a custom errorMessage exactly', () => {
      const dbPersonality = createMockDatabasePersonality({
        updatedAt: testDate,
        errorMessage: 'Custom failure text',
      });

      const result = mapToPersonality(dbPersonality, null, mockLogger);

      expect(result.errorMessage).toBe('Custom failure text');
    });

    it('maps a null errorMessage to undefined', () => {
      const dbPersonality = createMockDatabasePersonality({
        updatedAt: testDate,
        errorMessage: null,
      });

      const result = mapToPersonality(dbPersonality, null, mockLogger);

      expect(result.errorMessage).toBeUndefined();
    });
  });
});
