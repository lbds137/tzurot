/**
 * Tests for generation schema bounds.
 *
 * Pins the bounded fields on `llmGenerationResultSchema.metadata` so a
 * future PR adjusting the caps gets a failing test instead of a silent
 * semantic shift. Today we cover the pieces that have explicit max() /
 * enum() constraints; if more bounds land, add cases here.
 */

import { describe, it, expect } from 'vitest';
import { ApiErrorCategory, QUOTA_FALLBACK_CATEGORIES } from '../../constants/error.js';
import {
  MAX_PRESET_NOTICES_PER_REPLY,
  PRESET_NOTICE_KINDS,
} from '../../constants/footerVocabulary.js';
import { PRESET_CHANGE_NOTICE_ACK_MAX_IDS } from '../../schemas/api/internal.js';
import { TTS_PROVIDER_IDS } from '../../services/tts/TtsProvider.js';
import { CONFIG_SOURCE_IDS, llmGenerationResultSchema } from './generation.js';

const baseValid = {
  requestId: 'req-1',
  success: true,
  content: 'hello world',
};

describe('llmGenerationResultSchema.metadata', () => {
  describe('quotaFallback', () => {
    it('accepts a well-formed quota-fallback record', () => {
      const parsed = llmGenerationResultSchema.safeParse({
        ...baseValid,
        metadata: {
          quotaFallback: {
            fromModel: 'expensive/primary',
            toModel: 'free/model',
            category: 'credit_exhaustion',
            mode: 'reactive',
          },
        },
      });
      expect(parsed.success).toBe(true);
    });

    it('accepts every retargetable category (positive acceptance across the enum)', () => {
      // Iterate the source-of-truth tuple so a future category automatically
      // gets a positive-acceptance case (no 5th hand-typed copy of the list).
      for (const category of QUOTA_FALLBACK_CATEGORIES) {
        const parsed = llmGenerationResultSchema.safeParse({
          ...baseValid,
          metadata: {
            quotaFallback: { fromModel: 'a', toModel: 'b', category, mode: 'proactive' },
          },
        });
        expect(parsed.success, `category '${category}' should parse`).toBe(true);
      }
    });

    it('accepts the rejected-key demotion category on the wire (key_invalid survives the parse)', () => {
      const parsed = llmGenerationResultSchema.safeParse({
        ...baseValid,
        metadata: {
          quotaFallback: {
            fromModel: 'a',
            toModel: 'b',
            category: 'key_invalid',
            mode: 'proactive',
          },
        },
      });
      expect(parsed.success).toBe(true);
      expect(parsed.data?.metadata?.quotaFallback?.category).toBe('key_invalid');
    });

    it('rejects unknown categories and modes (closed enums)', () => {
      const badCategory = llmGenerationResultSchema.safeParse({
        ...baseValid,
        metadata: {
          quotaFallback: {
            fromModel: 'a',
            toModel: 'b',
            category: 'transient',
            mode: 'reactive',
          },
        },
      });
      expect(badCategory.success).toBe(false);

      const badMode = llmGenerationResultSchema.safeParse({
        ...baseValid,
        metadata: {
          quotaFallback: { fromModel: 'a', toModel: 'b', category: 'quota_exceeded', mode: 'auto' },
        },
      });
      expect(badMode.success).toBe(false);
    });

    it('is optional (absent on the common no-fallback turn)', () => {
      const parsed = llmGenerationResultSchema.safeParse({ ...baseValid, metadata: {} });
      expect(parsed.success).toBe(true);
    });
  });

  describe('ttsNotices bounds', () => {
    it('accepts a notice exactly at the 500-char per-element max', () => {
      const longest = 'x'.repeat(500);
      const parsed = llmGenerationResultSchema.safeParse({
        ...baseValid,
        metadata: { ttsNotices: [longest] },
      });
      expect(parsed.success).toBe(true);
    });

    it('rejects a notice that exceeds the 500-char per-element max by one', () => {
      const tooLong = 'x'.repeat(501);
      const parsed = llmGenerationResultSchema.safeParse({
        ...baseValid,
        metadata: { ttsNotices: [tooLong] },
      });
      expect(parsed.success).toBe(false);
    });

    it('accepts an array exactly at the 10-element max', () => {
      const ten = Array.from({ length: 10 }, (_, i) => `notice ${i}`);
      const parsed = llmGenerationResultSchema.safeParse({
        ...baseValid,
        metadata: { ttsNotices: ten },
      });
      expect(parsed.success).toBe(true);
    });

    it('rejects an array that exceeds the 10-element max by one', () => {
      const eleven = Array.from({ length: 11 }, (_, i) => `notice ${i}`);
      const parsed = llmGenerationResultSchema.safeParse({
        ...baseValid,
        metadata: { ttsNotices: eleven },
      });
      expect(parsed.success).toBe(false);
    });

    it('accepts an absent ttsNotices field (optional)', () => {
      const parsed = llmGenerationResultSchema.safeParse({
        ...baseValid,
        metadata: {},
      });
      expect(parsed.success).toBe(true);
    });
  });

  describe('fallbackProviderAttempted', () => {
    it('accepts a provider string and stays optional', () => {
      const withField = llmGenerationResultSchema.safeParse({
        ...baseValid,
        success: false,
        metadata: { providerUsed: 'zai-coding', fallbackProviderAttempted: 'openrouter' },
      });
      expect(withField.success).toBe(true);

      const withoutField = llmGenerationResultSchema.safeParse({
        ...baseValid,
        metadata: { providerUsed: 'zai-coding' },
      });
      expect(withoutField.success).toBe(true);
    });

    it('rejects a non-string value', () => {
      const parsed = llmGenerationResultSchema.safeParse({
        ...baseValid,
        metadata: { fallbackProviderAttempted: 42 },
      });
      expect(parsed.success).toBe(false);
    });
  });

  describe('fallbackFailureCategory', () => {
    it('accepts every ApiErrorCategory value, preserves it on parse, and stays optional', () => {
      for (const category of Object.values(ApiErrorCategory)) {
        const parsed = llmGenerationResultSchema.safeParse({
          ...baseValid,
          success: false,
          metadata: {
            providerUsed: 'zai-coding',
            fallbackProviderAttempted: 'openrouter',
            fallbackFailureCategory: category,
          },
        });
        expect(parsed.success, category).toBe(true);
        if (parsed.success) {
          expect(parsed.data.metadata?.fallbackFailureCategory).toBe(category);
        }
      }

      const withoutField = llmGenerationResultSchema.safeParse({
        ...baseValid,
        metadata: { providerUsed: 'zai-coding' },
      });
      expect(withoutField.success).toBe(true);
    });

    it('rejects an unknown category or non-string value', () => {
      expect(
        llmGenerationResultSchema.safeParse({
          ...baseValid,
          metadata: { fallbackFailureCategory: 'not_a_category' },
        }).success
      ).toBe(false);
      expect(
        llmGenerationResultSchema.safeParse({
          ...baseValid,
          metadata: { fallbackFailureCategory: 42 },
        }).success
      ).toBe(false);
    });
  });

  describe('fallbackFromProvider', () => {
    it('survives the parse so the served-swap chain reaches bot-client', () => {
      // The response crosses this schema; a field it does not declare is
      // stripped before the renderer ever sees it, and a mocked client never
      // exercises that strip.
      const parsed = llmGenerationResultSchema.safeParse({
        ...baseValid,
        metadata: { providerUsed: 'openrouter', fallbackFromProvider: 'zai-coding' },
      });
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.metadata?.fallbackFromProvider).toBe('zai-coding');
      }

      const withoutField = llmGenerationResultSchema.safeParse({
        ...baseValid,
        metadata: { providerUsed: 'openrouter' },
      });
      expect(withoutField.success).toBe(true);
    });

    it('rejects a non-string value', () => {
      const parsed = llmGenerationResultSchema.safeParse({
        ...baseValid,
        metadata: { fallbackFromProvider: 42 },
      });
      expect(parsed.success).toBe(false);
    });
  });

  describe('fallthroughTriggered', () => {
    it('survives llmGenerationResultSchema.parse when metadata.fallthroughTriggered is true', () => {
      const parsed = llmGenerationResultSchema.parse({
        ...baseValid,
        metadata: { providerUsed: 'openrouter', fallthroughTriggered: true },
      });
      expect(parsed.metadata?.fallthroughTriggered).toBe(true);

      const withoutField = llmGenerationResultSchema.safeParse({
        ...baseValid,
        metadata: { providerUsed: 'openrouter' },
      });
      expect(withoutField.success).toBe(true);
    });

    it('rejects a non-boolean value', () => {
      const parsed = llmGenerationResultSchema.safeParse({
        ...baseValid,
        metadata: { fallthroughTriggered: 'yes' },
      });
      expect(parsed.success).toBe(false);
    });
  });

  describe('piggybackSkipped / piggybackModel', () => {
    it('parses a metadata object carrying both fields and BOTH survive the parse', () => {
      // The pair crosses this schema on its way to bot-client's footer; a
      // field it does not declare is stripped before the renderer ever sees
      // it, so the survive-the-parse assertions are the load-bearing ones.
      const parsed = llmGenerationResultSchema.safeParse({
        ...baseValid,
        metadata: {
          quotaFallback: {
            fromModel: 'z-ai/glm-5.3-flash',
            toModel: 'openrouter/free',
            category: 'guest_mode',
            mode: 'proactive',
          },
          piggybackSkipped: true,
          piggybackModel: 'z-ai/glm-5.3-flash',
        },
      });
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.metadata?.piggybackSkipped).toBe(true);
        expect(parsed.data.metadata?.piggybackModel).toBe('z-ai/glm-5.3-flash');
      }
    });

    it('is optional (absent on a turn with no piggyback denial)', () => {
      const parsed = llmGenerationResultSchema.safeParse({ ...baseValid, metadata: {} });
      expect(parsed.success).toBe(true);
    });

    it('rejects a non-boolean flag', () => {
      const parsed = llmGenerationResultSchema.safeParse({
        ...baseValid,
        metadata: { piggybackSkipped: 'yes', piggybackModel: 'z-ai/glm-5.3-flash' },
      });
      expect(parsed.success).toBe(false);
    });

    it('rejects a non-string model id', () => {
      const parsed = llmGenerationResultSchema.safeParse({
        ...baseValid,
        metadata: { piggybackSkipped: true, piggybackModel: 42 },
      });
      expect(parsed.success).toBe(false);
    });
  });

  describe('routedModel', () => {
    it('survives the parse and keeps the exact value declared on the metadata object', () => {
      const parsed = llmGenerationResultSchema.safeParse({
        ...baseValid,
        metadata: { routedModel: '<sentinel-routed-model>' },
      });
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.metadata?.routedModel).toBe('<sentinel-routed-model>');
      }
    });

    it('is optional (absent on a non-routed turn)', () => {
      const parsed = llmGenerationResultSchema.safeParse({ ...baseValid, metadata: {} });
      expect(parsed.success).toBe(true);
    });
  });

  describe('ttsProviderUsed enum', () => {
    it('accepts each TTS_PROVIDER_IDS value', () => {
      // Iterate the shared constant rather than hardcoding the list, so a
      // future provider added to TTS_PROVIDER_IDS is automatically covered.
      // Hardcoding the literals would let the test name lie if drift occurs.
      for (const provider of TTS_PROVIDER_IDS) {
        const parsed = llmGenerationResultSchema.safeParse({
          ...baseValid,
          metadata: { ttsProviderUsed: provider },
        });
        expect(parsed.success).toBe(true);
      }
    });

    it('rejects an unknown provider id', () => {
      const parsed = llmGenerationResultSchema.safeParse({
        ...baseValid,
        metadata: { ttsProviderUsed: 'azure' },
      });
      expect(parsed.success).toBe(false);
    });
  });

  describe('configSource enum', () => {
    it('accepts each CONFIG_SOURCE_IDS value', () => {
      // Iterate the shared constant for the same reason as ttsProviderUsed
      // above — hardcoding would let a new cascade layer slip into the schema
      // without the positive-coverage assertion picking it up.
      for (const source of CONFIG_SOURCE_IDS) {
        const parsed = llmGenerationResultSchema.safeParse({
          ...baseValid,
          metadata: { configSource: source },
        });
        expect(parsed.success).toBe(true);
      }
    });

    it('rejects an undocumented configSource value', () => {
      const parsed = llmGenerationResultSchema.safeParse({
        ...baseValid,
        metadata: { configSource: 'admin' },
      });
      expect(parsed.success).toBe(false);
    });
  });

  describe('presetNotices / presetNoticeIds', () => {
    const SAMPLE_UUID = '11111111-1111-4111-8111-111111111111';

    it('accepts each PRESET_NOTICE_KINDS value and preserves both fields on parse', () => {
      for (const changeKind of PRESET_NOTICE_KINDS) {
        const parsed = llmGenerationResultSchema.safeParse({
          ...baseValid,
          metadata: {
            presetNotices: [{ presetName: 'Fast', changeKind }],
            presetNoticeIds: [SAMPLE_UUID],
          },
        });
        expect(parsed.success, changeKind).toBe(true);
        if (parsed.success) {
          expect(parsed.data.metadata?.presetNotices).toEqual([{ presetName: 'Fast', changeKind }]);
          expect(parsed.data.metadata?.presetNoticeIds).toEqual([SAMPLE_UUID]);
        }
      }
    });

    it('enforces MAX_PRESET_NOTICES_PER_REPLY and rejects unknown changeKind', () => {
      const atCap = Array.from({ length: MAX_PRESET_NOTICES_PER_REPLY }, (_, i) => ({
        presetName: `P${i}`,
        changeKind: 'updated' as const,
      }));
      expect(
        llmGenerationResultSchema.safeParse({ ...baseValid, metadata: { presetNotices: atCap } })
          .success
      ).toBe(true);
      expect(
        llmGenerationResultSchema.safeParse({
          ...baseValid,
          metadata: { presetNotices: [...atCap, { presetName: 'Extra', changeKind: 'updated' }] },
        }).success
      ).toBe(false);
      expect(
        llmGenerationResultSchema.safeParse({
          ...baseValid,
          metadata: { presetNotices: [{ presetName: 'P', changeKind: 'deleted' }] },
        }).success
      ).toBe(false);
    });

    it('enforces PRESET_CHANGE_NOTICE_ACK_MAX_IDS and uuid format on presetNoticeIds', () => {
      const atCap = Array.from({ length: PRESET_CHANGE_NOTICE_ACK_MAX_IDS }, () => SAMPLE_UUID);
      expect(
        llmGenerationResultSchema.safeParse({ ...baseValid, metadata: { presetNoticeIds: atCap } })
          .success
      ).toBe(true);
      expect(
        llmGenerationResultSchema.safeParse({
          ...baseValid,
          metadata: { presetNoticeIds: [...atCap, SAMPLE_UUID] },
        }).success
      ).toBe(false);
      expect(
        llmGenerationResultSchema.safeParse({
          ...baseValid,
          metadata: { presetNoticeIds: ['not-a-uuid'] },
        }).success
      ).toBe(false);
    });
  });

  describe('metadata as a whole', () => {
    it('accepts a payload with no metadata key at all (entire object optional)', () => {
      // metadata itself is .optional() on the schema; pin that explicitly so
      // a future tightening (e.g., switching to .default({})) is surfaced
      // instead of silently breaking callers that omit the key.
      const parsed = llmGenerationResultSchema.safeParse(baseValid);
      expect(parsed.success).toBe(true);
    });
  });
});
