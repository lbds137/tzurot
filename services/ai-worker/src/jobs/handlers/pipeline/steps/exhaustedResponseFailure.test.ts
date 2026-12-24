/**
 * Exhausted-response failure: an all-empty run and a leaked final attempt take
 * the same EMPTY_RESPONSE failure, told apart only by the technical message and
 * diagnostic stage. The leaked text must appear nowhere in the result.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { ApiErrorCategory } from '@tzurot/common-types/constants/error';
import { AIProvider } from '@tzurot/common-types/constants/ai';
import type { RAGResponse } from '../../../../services/ConversationalRAGTypes.js';
import type { DiagnosticCollector } from '../../../../services/DiagnosticCollector.js';
import type { GenerationContext, ResolvedAuth } from '../types.js';
import {
  exhaustedResponseFailure,
  type ExhaustedResponseFailureInput,
} from './exhaustedResponseFailure.js';
import { storeDiagnosticLog } from './diagnosticStorage.js';

vi.mock('@tzurot/common-types/utils/logger', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

vi.mock('./diagnosticStorage.js', () => ({
  storeDiagnosticLog: vi.fn(),
}));

const LEAKED_TEXT = 'The user is asking about X. I should respond with Y.';

function build(overrides: Partial<ExhaustedResponseFailureInput> = {}) {
  const recordError = vi.fn();
  const collector = { recordError } as unknown as DiagnosticCollector;
  const auth = { isGuestMode: false, provider: AIProvider.OpenRouter } as unknown as ResolvedAuth;
  const input: ExhaustedResponseFailureInput = {
    context: { job: {}, auth } as unknown as GenerationContext,
    requestId: 'req-1',
    jobId: 'job-1',
    personalityErrorMessage: undefined,
    response: { content: '', modelUsed: 'test-model' } as unknown as RAGResponse,
    rejectedAs: undefined,
    emptyRetries: 3,
    processingTimeMs: 10,
    configSource: 'personality',
    auth,
    effectiveIsGuestMode: undefined,
    servedProvider: AIProvider.OpenRouter,
    fallbackFromProvider: undefined,
    fallthroughTriggered: undefined,
    quotaFallbackInfo: undefined,
    diagnosticCollector: collector,
    prisma: {} as PrismaClient,
    ...overrides,
  };
  return { input, recordError };
}

describe('exhaustedResponseFailure', () => {
  beforeEach(() => {
    vi.mocked(storeDiagnosticLog).mockClear();
  });

  it('reports an all-empty run as an EMPTY_RESPONSE with the empty message and stage', () => {
    const { input, recordError } = build();

    const out = exhaustedResponseFailure(input);

    expect(out.result?.success).toBe(false);
    expect(out.result?.errorInfo?.category).toBe(ApiErrorCategory.EMPTY_RESPONSE);
    expect(out.result?.errorInfo?.technicalMessage).toBe(
      'LLM returned empty response after all retry attempts'
    );
    expect(recordError).toHaveBeenCalledWith(
      expect.objectContaining({ failedAtStage: 'GenerationStep (empty after retries)' })
    );
  });

  it('reports a leaked final attempt as the same EMPTY_RESPONSE, with the leaked message and stage', () => {
    const { input, recordError } = build({
      rejectedAs: 'leaked-thinking',
      response: { content: LEAKED_TEXT, modelUsed: 'test-model' } as unknown as RAGResponse,
    });

    const out = exhaustedResponseFailure(input);

    expect(out.result?.success).toBe(false);
    expect(out.result?.errorInfo?.category).toBe(ApiErrorCategory.EMPTY_RESPONSE);
    expect(out.result?.errorInfo?.technicalMessage).toContain('leaked chain-of-thought');
    expect(recordError).toHaveBeenCalledWith(
      expect.objectContaining({
        failedAtStage: 'GenerationStep (leaked chain-of-thought after retries)',
      })
    );
  });

  it('keeps the leaked text out of the result and the error message', () => {
    const { input } = build({
      rejectedAs: 'leaked-thinking',
      response: { content: LEAKED_TEXT, modelUsed: 'test-model' } as unknown as RAGResponse,
    });

    const out = exhaustedResponseFailure(input);

    expect(JSON.stringify(out.result)).not.toContain('I should respond with Y');
    expect(out.result?.error).not.toContain('I should respond with Y');
  });

  it('stores the diagnostic log with the served provider and model', () => {
    const { input } = build();

    exhaustedResponseFailure(input);

    expect(storeDiagnosticLog).toHaveBeenCalledWith(
      input.prisma,
      input.diagnosticCollector,
      'test-model',
      AIProvider.OpenRouter
    );
  });

  it('reports the effective guest-mode after a mid-turn credential swap', () => {
    const { input } = build({ effectiveIsGuestMode: true });

    const out = exhaustedResponseFailure(input);

    expect(out.result?.metadata?.isGuestMode).toBe(true);
  });
});
