/**
 * Tests for the named privacy-mode vocabulary and its request schema.
 */

import { describe, it, expect } from 'vitest';
import {
  SESSION_MODES,
  SESSION_MODE_SWITCHES,
  SetSessionModeRequestSchema,
  sessionModeFor,
} from './memory-modes.js';

const PERSONALITY_ID = '550e8400-e29b-41d4-a716-446655440002';

describe('sessionModeFor', () => {
  it.each(SESSION_MODES)('inverts the switch table for %s', mode => {
    expect(sessionModeFor(SESSION_MODE_SWITCHES[mode])).toBe(mode);
  });

  it('maps the switch pairs to the four named modes', () => {
    expect(sessionModeFor({ fresh: false, incognito: false })).toBe('normal');
    expect(sessionModeFor({ fresh: true, incognito: false })).toBe('fresh');
    expect(sessionModeFor({ fresh: false, incognito: true })).toBe('offRecord');
    expect(sessionModeFor({ fresh: true, incognito: true })).toBe('incognito');
  });
});

describe('SetSessionModeRequestSchema', () => {
  it('rejects a timed mode with no duration', () => {
    const result = SetSessionModeRequestSchema.safeParse({
      personalityId: PERSONALITY_ID,
      mode: 'fresh',
    });
    expect(result.success).toBe(false);
  });

  it('accepts normal with no duration', () => {
    const result = SetSessionModeRequestSchema.safeParse({
      personalityId: 'all',
      mode: 'normal',
    });
    expect(result.success).toBe(true);
  });

  it('accepts a timed mode with a duration, for all', () => {
    const result = SetSessionModeRequestSchema.safeParse({
      personalityId: 'all',
      mode: 'offRecord',
      duration: 'forever',
    });
    expect(result.success).toBe(true);
  });

  it('accepts a duration sent with normal', () => {
    const result = SetSessionModeRequestSchema.safeParse({
      personalityId: PERSONALITY_ID,
      mode: 'normal',
      duration: '1h',
    });
    expect(result.success).toBe(true);
  });

  it('rejects a mode outside the four named modes', () => {
    const result = SetSessionModeRequestSchema.safeParse({
      personalityId: 'all',
      mode: 'private',
      duration: '1h',
    });
    expect(result.success).toBe(false);
  });
});
