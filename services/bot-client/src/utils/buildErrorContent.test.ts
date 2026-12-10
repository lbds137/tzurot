/**
 * Tests for buildErrorContent utility
 *
 * Unit tests for the shared error content building logic.
 * Uses real formatPersonalityErrorMessage and formatErrorSpoiler (not mocked)
 * to test the full formatting pipeline.
 */

import { describe, it, expect } from 'vitest';
import { buildErrorContent, stripFooterCarriedSpoiler } from './buildErrorContent.js';
import { buildFooterLines } from '@tzurot/common-types/constants/footerLines';
import { AIProvider } from '@tzurot/common-types/constants/ai';
import {
  ApiErrorCategory,
  ApiErrorType,
  formatErrorSpoiler,
  stripErrorSpoiler,
  USER_ERROR_MESSAGES,
} from '@tzurot/common-types/constants/error';
import { undecryptableApiKeyMessage } from '@tzurot/common-types/utils/providerDisplayName';
import type { LLMGenerationResult } from '@tzurot/common-types/types/schemas/generation';

describe('buildErrorContent', () => {
  describe('with errorInfo and personalityErrorMessage', () => {
    it('should format personality message with error details', () => {
      const result = {
        success: false,
        errorInfo: {
          category: 'rate_limit' as const,
          referenceId: 'ref-123',
        },
        personalityErrorMessage: 'Oops! Something went wrong.',
      } as unknown as LLMGenerationResult;

      const content = buildErrorContent(result);

      expect(content).toBe('Oops! Something went wrong. ||*(error: rate limit; ref: ref-123)*||');
    });

    it('should append error details to personality message', () => {
      const result = {
        success: false,
        errorInfo: {
          category: 'quota_exceeded' as const,
          referenceId: 'ref-456',
        },
        personalityErrorMessage: "I'm having trouble thinking right now...",
      } as unknown as LLMGenerationResult;

      const content = buildErrorContent(result);

      expect(content).toBe(
        "I'm having trouble thinking right now... ||*(error: quota exceeded; ref: ref-456)*||"
      );
    });

    it('should omit technicalMessage from spoiler when provided on errorInfo', () => {
      const result = {
        success: false,
        errorInfo: {
          category: 'quota_exceeded' as const,
          referenceId: 'ref-456',
          technicalMessage: '402 Payment Required',
        },
        personalityErrorMessage: 'Cannot think right now.',
      } as unknown as LLMGenerationResult;

      const content = buildErrorContent(result);

      expect(content).toBe('Cannot think right now. ||*(error: quota exceeded; ref: ref-456)*||');
    });
  });

  describe('with errorInfo but no personalityErrorMessage', () => {
    it('should use category-specific user message with spoiler', () => {
      const result = {
        success: false,
        errorInfo: {
          category: 'rate_limit' as const,
          referenceId: 'ref-789',
        },
        personalityErrorMessage: undefined,
      } as unknown as LLMGenerationResult;

      const content = buildErrorContent(result);

      expect(content).toContain("I'm receiving too many requests right now");
      expect(content).toContain('||*(error: rate limit; ref: ref-789)*||');
    });

    it('should omit technicalMessage from spoiler on category-specific user message', () => {
      const result = {
        success: false,
        errorInfo: {
          category: 'quota_exceeded' as const,
          referenceId: 'ref-001',
          technicalMessage: '402 Insufficient credits',
        },
        personalityErrorMessage: '',
      } as unknown as LLMGenerationResult;

      const content = buildErrorContent(result);

      expect(content).toContain("You've reached your API usage limit");
      expect(content).toContain('||*(error: quota exceeded; ref: ref-001)*||');
      expect(content).not.toContain('402 Insufficient credits');
    });

    it('should use default error for unknown category', () => {
      const result = {
        success: false,
        errorInfo: {
          category: 'unknown_category' as const,
          referenceId: 'ref-unk',
        },
      } as unknown as LLMGenerationResult;

      const content = buildErrorContent(result);

      expect(content).toContain(
        'Sorry, I encountered an error generating a response. Please try again later.'
      );
    });
  });

  describe('userActionMessage (undecryptable BYOK key, rendered plainly)', () => {
    const copy = undecryptableApiKeyMessage(AIProvider.OpenRouter);
    const generic = USER_ERROR_MESSAGES[ApiErrorCategory.AUTHENTICATION];
    const spoiler = formatErrorSpoiler(ApiErrorCategory.AUTHENTICATION, 'ref-key');
    const baseResult = {
      success: false,
      errorInfo: {
        type: ApiErrorType.PERMANENT,
        category: ApiErrorCategory.AUTHENTICATION,
        userMessage: generic,
        userActionMessage: copy,
        referenceId: 'ref-key',
        shouldRetry: false,
      },
    } as unknown as LLMGenerationResult;

    /** Everything outside `||...||` spoiler spans. */
    const outsideSpoilers = (content: string): string => content.replace(/\|\|.*?\|\|/gs, '');

    it('default branch: copy replaces the generic line and sits outside the spoiler', () => {
      const content = buildErrorContent(baseResult);

      expect(outsideSpoilers(content)).toContain(copy);
      expect(content).not.toContain(generic);
      expect(content).toBe(`${copy} ${spoiler}`);
    });

    it('personality branch: personality voice, then the copy on its own line, outside the spoiler', () => {
      const content = buildErrorContent({
        ...baseResult,
        personalityErrorMessage: 'Oops, my circuits fizzled.',
      } as LLMGenerationResult);

      expect(outsideSpoilers(content)).toContain(copy);
      expect(content).toBe(`Oops, my circuits fizzled. ${spoiler}\n${copy}`);
    });

    it('missing-referenceId guard branch: returns the copy plainly', () => {
      const content = buildErrorContent({
        ...baseResult,
        errorInfo: { ...baseResult.errorInfo, referenceId: '' },
      } as LLMGenerationResult);

      expect(content).toBe(copy);
    });

    it('ignores an empty userActionMessage (falls back to the category line)', () => {
      const content = buildErrorContent({
        ...baseResult,
        errorInfo: { ...baseResult.errorInfo, userActionMessage: '' },
      } as LLMGenerationResult);

      expect(content).toContain(generic);
    });
  });

  describe('without errorInfo', () => {
    it('should fall back to personalityErrorMessage when available', () => {
      const result = {
        success: false,
        personalityErrorMessage: 'Custom personality error message.',
      } as unknown as LLMGenerationResult;

      const content = buildErrorContent(result);

      expect(content).toBe('Custom personality error message.');
    });

    it('should use default error when no personalityErrorMessage', () => {
      const result = {
        success: false,
      } as unknown as LLMGenerationResult;

      const content = buildErrorContent(result);

      expect(content).toBe(
        'Sorry, I encountered an error generating a response. Please try again later.'
      );
    });

    it('should use default error when personalityErrorMessage is undefined', () => {
      const result = {
        success: false,
        personalityErrorMessage: undefined,
      } as unknown as LLMGenerationResult;

      const content = buildErrorContent(result);

      expect(content).toBe(
        'Sorry, I encountered an error generating a response. Please try again later.'
      );
    });
  });
});

describe('persistence strip removes a personality-authored ref spoiler', () => {
  // The personality's own token comes FIRST in the string, so a first-match strip would
  // remove it and leave the appended ref spoiler (LEAK_REF) in the saved turn. The
  // assertion on LEAK_REF is what discriminates first-match from strip-all.
  const LEAK_REF = 'PERSONA_REF_LEAK_9';
  const personaSpoiler = '||*(error: timeout; ref: PERSONA_REF_PRIOR_1)*||';
  const base = {
    success: false,
    personalityErrorMessage: `Oops ${personaSpoiler}`,
    errorInfo: {
      type: ApiErrorType.PERMANENT,
      category: ApiErrorCategory.AUTHENTICATION,
      userMessage: 'u',
      referenceId: LEAK_REF,
      shouldRetry: false,
    },
  } as unknown as LLMGenerationResult;

  it('personality branch: the saved turn keeps no appended ref id', () => {
    const content = buildErrorContent(base);
    expect(content).toContain(LEAK_REF);
    expect(stripErrorSpoiler(content)).not.toContain(LEAK_REF);
    expect(stripErrorSpoiler(content)).toBe('Oops');
  });

  it('actionMessage branch: the saved turn keeps no appended ref id', () => {
    const content = buildErrorContent({
      ...base,
      errorInfo: { ...base.errorInfo, userActionMessage: 'Re-enter your key.' },
    } as LLMGenerationResult);
    expect(content).toContain(LEAK_REF);
    expect(stripErrorSpoiler(content)).not.toContain(LEAK_REF);
    expect(stripErrorSpoiler(content)).toBe('Oops  \nRe-enter your key.');
  });
});

describe('stripFooterCarriedSpoiler', () => {
  const failed = (referenceId: string): LLMGenerationResult =>
    ({
      requestId: 'r',
      success: false,
      personalityErrorMessage: 'Oops ||*(my own spoiler)*||',
      errorInfo: {
        type: ApiErrorType.PERMANENT,
        category: ApiErrorCategory.CREDIT_EXHAUSTION,
        userMessage: 'u',
        technicalMessage: 't',
        referenceId,
        shouldRetry: false,
      },
    }) as LLMGenerationResult;

  it('removes the appended spoiler exactly, keeping a spoiler the personality wrote', () => {
    const result = failed('a1b2c3');
    const content = buildErrorContent(result);
    expect(content).toContain(formatErrorSpoiler(ApiErrorCategory.CREDIT_EXHAUSTION, 'a1b2c3'));
    expect(stripFooterCarriedSpoiler(content, result)).toBe('Oops ||*(my own spoiler)*||');
  });

  it('leaves the text alone when there is no reference id to carry', () => {
    const result = failed('');
    expect(stripFooterCarriedSpoiler('Oops', result)).toBe('Oops');
  });

  it('keeps the spoiler when the ref would not render intact in the footer (sanitized empty)', () => {
    // `///` sanitizes to nothing, so the footer's Failed line drops the ref
    // part entirely — the strip follows that rule and leaves the spoiler,
    // which carries the intact id, in place.
    const result = failed('///');
    const content = buildErrorContent(result);
    expect(content).toContain(formatErrorSpoiler(ApiErrorCategory.CREDIT_EXHAUSTION, '///'));
    expect(
      buildFooterLines({
        failure: { category: ApiErrorCategory.CREDIT_EXHAUSTION, referenceId: '///' },
      })
    ).toEqual(['Failed: out of credit']);
    expect(stripFooterCarriedSpoiler(content, result)).toBe(content);
  });

  it('keeps the spoiler when the ref would be partially altered by footer sanitization', () => {
    // `abc/123` sanitizes to `abc123` in the footer rather than rendering
    // verbatim, so the spoiler — which carries the intact id — stays.
    const result = failed('abc/123');
    const content = buildErrorContent(result);
    expect(content).toContain(formatErrorSpoiler(ApiErrorCategory.CREDIT_EXHAUSTION, 'abc/123'));
    expect(
      buildFooterLines({
        failure: { category: ApiErrorCategory.CREDIT_EXHAUSTION, referenceId: 'abc/123' },
      })
    ).toEqual(['Failed: out of credit · ref abc123']);
    expect(stripFooterCarriedSpoiler(content, result)).toBe(content);
  });
});
