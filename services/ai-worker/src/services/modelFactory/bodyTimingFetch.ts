/**
 * Body-timing fetch wrapper for the z.ai-direct client.
 *
 * Pure observability: the response handed back to the SDK is the original
 * object, untouched, and a fetch rejection is rethrown unchanged. Every line
 * of one call carries the same `callSeq` (a per-process counter, incremented
 * once per call) and `model`, so the lines of overlapping calls can be paired.
 * The lines, in order:
 *
 * 1. `z.ai-direct fetch request sent` — fires before the request goes out. It
 *    proves the wrapper was called. A timeout with this line and no headers
 *    line for the same `callSeq` means the stall was before headers.
 * 2. `z.ai-direct fetch received response headers` — fires as soon as headers
 *    arrive, BEFORE the body, with `headersMs` since the request line. It
 *    proves only that the server answered. If `fetch` itself rejects first,
 *    `z.ai-direct fetch failed before headers` is logged instead, with
 *    `elapsedMs` and `errName`.
 * 3. `z.ai-direct fetch body received` — fires when a cloned read of the body
 *    completes, with `bodyMs` since headers and `bodyChars`. This is the only
 *    proof the body completed.
 * 4. `z.ai-direct fetch body read failed` — logged instead of 3 when the read
 *    fails, with `errName`; an AbortError/TimeoutError near the configured
 *    timeout means the body never arrived.
 *
 * Only the model name, lengths, timings, status and content type are logged —
 * never the url, headers or body content. The lines are pinned by
 * `bodyTimingFetch.test.ts`.
 */

import { createLogger } from '@tzurot/common-types/utils/logger';

const logger = createLogger('ModelFactory');

/** Per-process call counter shared by every wrapper instance. */
let nextCallSeq = 1;

function errNameOf(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}

export function createBodyTimingFetch(
  model: string
): (url: string | URL | Request, init?: RequestInit) => Promise<Response> {
  return async (url, init) => {
    const callSeq = nextCallSeq++;
    // `Date.now()` rather than `performance.now()`: vitest's fake timers fake
    // `Date` by default and leave `performance` real.
    const startedAt = Date.now();
    logger.info({ callSeq, model }, 'z.ai-direct fetch request sent');

    let response: Response;
    try {
      response = await fetch(url, init);
    } catch (err) {
      logger.warn(
        { callSeq, model, elapsedMs: Date.now() - startedAt, errName: errNameOf(err) },
        'z.ai-direct fetch failed before headers'
      );
      throw err;
    }
    const fetchedAt = Date.now();
    const status = response.status;

    logger.info(
      {
        callSeq,
        model,
        status,
        ok: response.ok,
        contentType: response.headers.get('content-type'),
        headersMs: fetchedAt - startedAt,
      },
      'z.ai-direct fetch received response headers'
    );

    // Not awaited: the SDK gets the original response immediately. The chain
    // carries its own catch so a failed read cannot become an unhandled rejection.
    void response
      .clone()
      .text()
      .then(
        text => {
          logger.info(
            { callSeq, model, status, bodyMs: Date.now() - fetchedAt, bodyChars: text.length },
            'z.ai-direct fetch body received'
          );
        },
        (err: unknown) => {
          logger.warn(
            {
              callSeq,
              model,
              status,
              bodyMs: Date.now() - fetchedAt,
              errName: errNameOf(err),
            },
            'z.ai-direct fetch body read failed'
          );
        }
      );

    return response;
  };
}
