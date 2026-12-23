/**
 * Tests for LLM generation job id derivation
 */

import { describe, it, expect } from 'vitest';
import { llmJobIdFor, requestIdFromLlmJobId } from './llmJobId.js';

describe('llmJobIdFor', () => {
  // Pinned here, next to the derivation, rather than only through the route test:
  // the helper exists so the dedup reservation and the enqueued job share ONE
  // derivation, and that contract should survive any change to how the route
  // test mocks the orchestrator.
  it('is the literal wire form the reservation records', () => {
    expect(llmJobIdFor('abc')).toBe('llm-abc');
  });
});

describe('requestIdFromLlmJobId', () => {
  it('strips the LLM generation prefix', () => {
    expect(requestIdFromLlmJobId('llm-abc')).toBe('abc');
  });

  it('round-trips with llmJobIdFor', () => {
    expect(requestIdFromLlmJobId(llmJobIdFor('req-123'))).toBe('req-123');
  });

  it('strips only ONE leading prefix', () => {
    expect(requestIdFromLlmJobId('llm-llm-x')).toBe('llm-x');
  });

  it('returns an id without the prefix unchanged', () => {
    expect(requestIdFromLlmJobId('abc')).toBe('abc');
  });
});
