/**
 * Tests for the free-route stream telemetry: progress timing, the one-line
 * report, and its level by outcome. The reassembly suite pins which chunks
 * count as progress; this suite pins what is measured from them.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return { ...actual, createLogger: () => mockLogger };
});

import { StreamTelemetry } from './openRouterStreamTelemetry.js';

const MODEL = 'recursive/flint-v1.1:free';

describe('StreamTelemetry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('measures time to first progress, the largest gap and the total from the start time', () => {
    const telemetry = new StreamTelemetry(MODEL, Date.now());
    vi.advanceTimersByTime(100);
    telemetry.recordProgress(); // 100
    vi.advanceTimersByTime(250);
    telemetry.recordProgress(); // 350 (gap 250)
    vi.advanceTimersByTime(50);
    telemetry.recordProgress(); // 400 (gap 50)
    vi.advanceTimersByTime(15);
    telemetry.malformedChunks++;
    telemetry.report('done', 'routed/model');

    expect(mockLogger.info).toHaveBeenCalledWith(
      {
        model: MODEL,
        routedModel: 'routed/model',
        timeToFirstProgressMs: 100,
        maxProgressGapMs: 250,
        totalMs: 415,
        progressEvents: 3,
        malformedChunks: 1,
        outcome: 'done',
      },
      'Free-route stream completed'
    );
    expect(mockLogger.warn).not.toHaveBeenCalled();
  });

  it('reports a null max gap with a single progress event', () => {
    const telemetry = new StreamTelemetry(MODEL, Date.now());
    telemetry.recordProgress();
    telemetry.report('done', undefined);
    expect(mockLogger.info).toHaveBeenCalledWith(
      expect.objectContaining({ progressEvents: 1, maxProgressGapMs: null }),
      'Free-route stream completed'
    );
  });

  it('reports null timings when no progress arrived', () => {
    const telemetry = new StreamTelemetry(MODEL, Date.now());
    telemetry.report('truncated', undefined);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        progressEvents: 0,
        timeToFirstProgressMs: null,
        maxProgressGapMs: null,
        outcome: 'truncated',
      }),
      'Free-route stream ended abnormally'
    );
  });

  it.each(['error_event', 'truncated', 'aborted', 'cancelled'] as const)(
    'logs a "%s" outcome at warn',
    outcome => {
      new StreamTelemetry(MODEL, Date.now()).report(outcome, undefined);
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ outcome }),
        'Free-route stream ended abnormally'
      );
      expect(mockLogger.info).not.toHaveBeenCalled();
    }
  );

  it('emits one line per stream: a later report is dropped', () => {
    const telemetry = new StreamTelemetry(MODEL, Date.now());
    telemetry.report('done', undefined);
    telemetry.report('cancelled', undefined);
    expect(telemetry.reported).toBe(true);
    expect(mockLogger.info).toHaveBeenCalledTimes(1);
    expect(mockLogger.warn).not.toHaveBeenCalled();
  });
});
