/**
 * Per-call timing telemetry for the free-route stream reassembly
 * (`openRouterStreamReassembly.ts`): time to first progress, largest gap
 * between progress events, and the outcome the stream ended with — one log
 * line per streamed call.
 */

import { createLogger } from '@tzurot/common-types/utils/logger';

const logger = createLogger('ModelFactory');

/** How a streamed call ended. */
export type StreamOutcome = 'done' | 'error_event' | 'truncated' | 'aborted' | 'cancelled';

/** Timing of the progress events of one stream, measured from the headers. */
export class StreamTelemetry {
  private firstProgressAt: number | undefined;
  private lastProgressAt: number | undefined;
  private maxGapMs: number | undefined;
  progressEvents = 0;
  malformedChunks = 0;
  /** Set by the first `report`; later reports are dropped (one line per stream). */
  reported = false;

  constructor(
    private readonly model: string,
    private readonly startedAt: number
  ) {}

  recordProgress(): void {
    const now = Date.now();
    if (this.lastProgressAt !== undefined) {
      this.maxGapMs = Math.max(this.maxGapMs ?? 0, now - this.lastProgressAt);
    }
    this.firstProgressAt ??= now;
    this.lastProgressAt = now;
    this.progressEvents++;
  }

  /** Emit the per-call line: info for a clean end, warn for anything abnormal. */
  report(outcome: StreamOutcome, routedModel: string | undefined): void {
    if (this.reported) {
      return;
    }
    this.reported = true;
    const fields = {
      model: this.model,
      routedModel,
      timeToFirstProgressMs:
        this.firstProgressAt === undefined ? null : this.firstProgressAt - this.startedAt,
      maxProgressGapMs: this.maxGapMs ?? null,
      totalMs: Date.now() - this.startedAt,
      progressEvents: this.progressEvents,
      malformedChunks: this.malformedChunks,
      outcome,
    };
    if (outcome === 'done') {
      logger.info(fields, 'Free-route stream completed');
    } else {
      logger.warn(fields, 'Free-route stream ended abnormally');
    }
  }
}
