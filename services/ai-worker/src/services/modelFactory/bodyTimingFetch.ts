/**
 * Body-timing fetch wrapper for the z.ai-direct client.
 *
 * Pure observability: the response handed back to the SDK is the original
 * object, untouched. Two log lines are emitted per request:
 *
 * 1. `z.ai-direct fetch received response headers` — fires as soon as headers
 *    arrive, BEFORE the body. It proves only that the server answered.
 * 2. `z.ai-direct fetch body received` — fires when a cloned read of the body
 *    completes, with `bodyMs` since headers and `bodyChars`. This is the only
 *    proof the body completed. If the read instead fails, `z.ai-direct fetch
 *    body read failed` is logged with `errName`; an AbortError/TimeoutError
 *    near the configured timeout means the body never arrived.
 *
 * Only lengths, timings, status and content type are logged — never the url,
 * headers or body content. The lines are pinned by `bodyTimingFetch.test.ts`.
 */

import { createLogger } from '@tzurot/common-types/utils/logger';

const logger = createLogger('ModelFactory');

export function createBodyTimingFetch(): (
  url: string | URL | Request,
  init?: RequestInit
) => Promise<Response> {
  return async (url, init) => {
    const response = await fetch(url, init);
    // `Date.now()` rather than `performance.now()`: vitest's fake timers fake
    // `Date` by default and leave `performance` real.
    const fetchedAt = Date.now();
    const status = response.status;

    logger.info(
      { status, ok: response.ok, contentType: response.headers.get('content-type') },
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
            { status, bodyMs: Date.now() - fetchedAt, bodyChars: text.length },
            'z.ai-direct fetch body received'
          );
        },
        (err: unknown) => {
          logger.warn(
            {
              status,
              bodyMs: Date.now() - fetchedAt,
              errName: err instanceof Error ? err.name : typeof err,
            },
            'z.ai-direct fetch body read failed'
          );
        }
      );

    return response;
  };
}
