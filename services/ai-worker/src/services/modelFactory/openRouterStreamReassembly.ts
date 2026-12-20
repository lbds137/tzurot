/**
 * Free-route stream reassembly for the OpenRouter custom fetch.
 *
 * A free OpenRouter route can sit silent for minutes and then either deliver or
 * die; a single non-streaming JSON body gives no signal about which. For
 * in-scope requests (see `planStreamRewrite`) the request is sent with
 * `stream: true`, the SSE response is consumed here, and ONE non-streaming
 * `chat.completion` JSON body is handed to the rest of the pipeline — so
 * `recoverResponse`, LangChain, and the reasoning extractor all see exactly the
 * shape they see today. The gain is timing telemetry (time to first progress,
 * largest gap between progress events) logged per streamed call.
 *
 * Deliberately NO abort, watchdog or idle timeout lives here. An upstream abort
 * (the caller's `init.signal`) or network failure surfaces as a rejection of the
 * synthesized BODY read — the same place it surfaces for a non-streamed
 * response — never as a rejection of the fetch itself.
 *
 * The mid-stream `error` event shape is taken from OpenRouter's documented
 * error object (`{ code, message, metadata }`, carried beside
 * `choices[{ finish_reason: 'error' }]`); it is documentation-derived, not
 * probed. An error event is synthesized by a three-way rule:
 * - when `error.code` is a 400-599 status `parseApiError` classifies by its own
 *   category (429, 402, 401, 403, 404, 400 — anything `classifyHttpStatus` maps
 *   to neither SERVER_ERROR nor UNKNOWN), `{ id, model, provider, error }` with
 *   no `choices`, even when choices or output arrived — the non-streamed
 *   200-error-only shape that `trySurfaceOkErrorBody` turns into that status, so
 *   a mid-stream 429 classifies as a rate limit (pinned by the seam test);
 * - otherwise, when the error chunk carries choices or output already arrived,
 *   the normal completion with every choice's `finish_reason` set to `'error'`
 *   and the error object on `choices[0].error` and top-level `error` — the shape
 *   of a non-streamed 200 with `finish_reason: 'error'`, so `LLMInvoker` throws
 *   `PROVIDER_ERROR_FINISH` with the provider's detail (pinned by the seam test);
 * - otherwise the error-only body above, whose status is `error.code` when
 *   400-599.
 * Both bodies carry the error object without `metadata.flagged_input`.
 */

import { isFreeModel } from '@tzurot/common-types/constants/ai';
import { ApiErrorCategory, classifyHttpStatus } from '@tzurot/common-types/constants/error';
import { StreamTelemetry } from './openRouterStreamTelemetry.js';

type JsonObject = Record<string, unknown>;

function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasText(value: string): boolean {
  return value.trim().length > 0;
}

/**
 * Whether a reasoning_details fragment carries readable text. A
 * `reasoning.summary` fragment carries it in `summary`, not `text` (not
 * verified against a live stream: per OpenRouter's documented reasoning_details
 * fragment types); an encrypted `data`-only fragment carries none.
 */
function detailHasText(fragment: JsonObject): boolean {
  return [fragment.text, fragment.summary].some(
    value => typeof value === 'string' && hasText(value)
  );
}

/**
 * The error object as the synthesized body carries it: a copy whose `metadata`
 * lacks `flagged_input`, a verbatim excerpt of USER INPUT that must not ride a
 * body that can reach the logs (`00-critical.md` § Logging). The parsed chunk
 * is left unmutated.
 */
function withoutFlaggedInput(error: JsonObject): JsonObject {
  if (!isRecord(error.metadata)) {
    return { ...error };
  }
  const { flagged_input: _flaggedInput, ...metadata } = error.metadata;
  return { ...error, metadata };
}

/**
 * Whether an error event's `code` is a status `parseApiError` routes by its
 * own category (rate limit, credits, auth, content policy, model not found).
 * Those events keep the error-only body, which `trySurfaceOkErrorBody` turns
 * into that real status (even when `message` is absent, using a default message
 * for any integer 400-599 `code`); a 5xx, an unmapped code or no code stays on
 * the retryable `finish_reason: 'error'` ladder.
 */
function keepsStatusClassification(error: JsonObject): boolean {
  const { code } = error;
  if (typeof code !== 'number' || !Number.isInteger(code) || code < 400 || code > 599) {
    return false;
  }
  const { category } = classifyHttpStatus(code);
  return category !== ApiErrorCategory.SERVER_ERROR && category !== ApiErrorCategory.UNKNOWN;
}

/** Fields of a reasoning_details fragment whose later fragments extend the earlier text. */
const APPENDED_DETAIL_FIELDS: ReadonlySet<string> = new Set(['text', 'summary', 'data']);

/** Top-level fields copied from the chunks onto the assembled completion. */
const TOP_LEVEL_FIELDS = [
  'id',
  'created',
  'model',
  'provider',
  'system_fingerprint',
  'service_tier',
] as const;

const COMPLETIONS_PATH_SUFFIX = '/chat/completions';

/** Accumulates one choice (by `index`) across the chunks of a stream. */
class ChoiceAccumulator {
  private role = 'assistant';
  private content = '';
  private reasoning: string | undefined;
  private readonly details = new Map<number, JsonObject>();
  private finishReason: unknown = null;
  private nativeFinishReason: unknown = null;

  constructor(readonly index: number) {}

  /** Apply one chunk choice; returns true when it carried visible progress. */
  apply(choice: JsonObject): boolean {
    let progress = false;
    const delta = isRecord(choice.delta) ? choice.delta : {};
    if (typeof delta.role === 'string' && delta.role.length > 0) {
      this.role = delta.role;
    }
    if (typeof delta.content === 'string') {
      this.content += delta.content;
      progress = progress || hasText(delta.content);
    }
    if (typeof delta.reasoning === 'string') {
      this.reasoning = (this.reasoning ?? '') + delta.reasoning;
      progress = progress || hasText(delta.reasoning);
    }
    if (Array.isArray(delta.reasoning_details)) {
      for (const fragment of delta.reasoning_details as unknown[]) {
        if (isRecord(fragment)) {
          progress = this.mergeDetail(fragment) || progress;
        }
      }
    }
    if (choice.finish_reason !== null && choice.finish_reason !== undefined) {
      this.finishReason = choice.finish_reason;
    }
    if (choice.native_finish_reason !== null && choice.native_finish_reason !== undefined) {
      this.nativeFinishReason = choice.native_finish_reason;
    }
    return progress;
  }

  /** Fragments merge by their own `index`, in first-seen order. */
  private mergeDetail(fragment: JsonObject): boolean {
    const key = typeof fragment.index === 'number' ? fragment.index : 0;
    const existing = this.details.get(key);
    if (existing === undefined) {
      this.details.set(key, { ...fragment });
    } else {
      for (const [field, value] of Object.entries(fragment)) {
        if (value === null || value === undefined) {
          continue;
        }
        const previous = existing[field];
        existing[field] =
          APPENDED_DETAIL_FIELDS.has(field) &&
          typeof value === 'string' &&
          typeof previous === 'string'
            ? previous + value
            : value;
      }
    }
    return detailHasText(fragment);
  }

  /** Content, reasoning, or a reasoning_details fragment carrying text arrived. */
  hasOutput(): boolean {
    return (
      this.content.length > 0 ||
      (this.reasoning?.length ?? 0) > 0 ||
      [...this.details.values()].some(detailHasText)
    );
  }

  toChoice(truncated: boolean): JsonObject {
    return {
      index: this.index,
      message: {
        role: this.role,
        content: this.content,
        ...(this.reasoning !== undefined && { reasoning: this.reasoning }),
        ...(this.details.size > 0 && { reasoning_details: [...this.details.values()] }),
      },
      finish_reason: truncated ? 'error' : this.finishReason,
      native_finish_reason: this.nativeFinishReason,
    };
  }
}

/** Reassembles the chunks of one SSE stream into a non-streaming completion. */
class CompletionAssembler {
  private readonly meta: JsonObject = {};
  private usage: unknown;
  private readonly choices = new Map<number, ChoiceAccumulator>();

  get routedModel(): string | undefined {
    return typeof this.meta.model === 'string' ? this.meta.model : undefined;
  }

  /** Apply one data chunk; returns true when it carried visible progress. */
  add(chunk: JsonObject): boolean {
    for (const field of TOP_LEVEL_FIELDS) {
      const value = chunk[field];
      // A null never overwrites a value already seen (the usage chunk repeats
      // the envelope; fields it nulls out must not erase earlier ones).
      if (value !== undefined && !(value === null && this.meta[field] !== undefined)) {
        this.meta[field] = value;
      }
    }
    if (isRecord(chunk.usage)) {
      this.usage = chunk.usage;
    }
    let progress = false;
    if (Array.isArray(chunk.choices)) {
      for (const raw of chunk.choices as unknown[]) {
        if (isRecord(raw)) {
          progress = this.choiceFor(raw).apply(raw) || progress;
        }
      }
    }
    return progress;
  }

  private choiceFor(raw: JsonObject): ChoiceAccumulator {
    const index = typeof raw.index === 'number' ? raw.index : 0;
    let choice = this.choices.get(index);
    if (choice === undefined) {
      choice = new ChoiceAccumulator(index);
      this.choices.set(index, choice);
    }
    return choice;
  }

  hasOutput(): boolean {
    return [...this.choices.values()].some(choice => choice.hasOutput());
  }

  build(truncated: boolean): JsonObject {
    const ordered = [...this.choices.values()].sort((a, b) => a.index - b.index);
    return {
      ...this.meta,
      object: 'chat.completion',
      choices: ordered.map(choice => choice.toChoice(truncated)),
      ...(this.usage !== undefined && { usage: this.usage }),
    };
  }

  /**
   * The body for a mid-stream error event that arrived with choices or after
   * output: the completion so far, every choice finished with `'error'`, the
   * error object on the first choice (where the provider-error extractor looks
   * first) and at the top level.
   */
  buildErrorCompletion(error: JsonObject): JsonObject {
    const body = this.build(true);
    const choices = body.choices as JsonObject[];
    if (choices[0] !== undefined) {
      choices[0].error = error;
    }
    return { ...body, error };
  }

  /** The body for a mid-stream error event with no choices: the error object alone. */
  buildError(error: JsonObject): JsonObject {
    const envelope: JsonObject = {};
    for (const field of ['id', 'model', 'provider'] as const) {
      if (this.meta[field] !== undefined) {
        envelope[field] = this.meta[field];
      }
    }
    return { ...envelope, error };
  }
}

type LineResult = 'continue' | 'done' | 'error';

/** Line-level SSE consumer: feeds data chunks to the assembler and telemetry. */
class SseSession {
  errorObject: JsonObject | undefined;
  /** Whether the chunk carrying the error event also carried a choice. */
  errorHadChoices = false;

  constructor(
    readonly assembler: CompletionAssembler,
    readonly telemetry: StreamTelemetry
  ) {}

  feedLine(rawLine: string): LineResult {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    // Comment lines (": OPENROUTER PROCESSING"), blanks and non-data fields.
    if (!line.startsWith('data:')) {
      return 'continue';
    }
    const payload = line.slice('data:'.length).trim();
    if (payload === '[DONE]') {
      return 'done';
    }
    let chunk: unknown;
    try {
      chunk = JSON.parse(payload);
    } catch {
      this.telemetry.malformedChunks++;
      return 'continue';
    }
    if (!isRecord(chunk)) {
      this.telemetry.malformedChunks++;
      return 'continue';
    }
    // A non-object `error` (a string, or null) is not an error event: the chunk
    // is assembled as ordinary data and relies on its `finish_reason`
    // propagating to the completion.
    if (isRecord(chunk.error)) {
      this.assembler.add(chunk);
      this.errorObject = withoutFlaggedInput(chunk.error);
      this.errorHadChoices = Array.isArray(chunk.choices) && chunk.choices.some(isRecord);
      return 'error';
    }
    if (this.assembler.add(chunk)) {
      this.telemetry.recordProgress();
    }
    return 'continue';
  }
}

type ConsumeEnd = 'done' | 'error' | 'eof';

/**
 * Read the upstream to its end. Rejects with the reader's own error (abort or
 * network failure) — never swallowed or replaced. Decoding is stateful and
 * lines are buffered because network chunks split lines mid-JSON and multi-byte
 * characters mid-sequence.
 */
async function consumeStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  session: SseSession
): Promise<ConsumeEnd> {
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      buffer += decoder.decode();
      break;
    }
    buffer += decoder.decode(value, { stream: true });
    let newline = buffer.indexOf('\n');
    while (newline !== -1) {
      const result = session.feedLine(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      if (result !== 'continue') {
        await reader.cancel().catch(() => undefined);
        return result;
      }
      newline = buffer.indexOf('\n');
    }
  }
  if (buffer.length > 0) {
    const result = session.feedLine(buffer);
    if (result !== 'continue') {
      return result;
    }
  }
  return 'eof';
}

/**
 * A `ReadableStream` that consumes the upstream SSE and enqueues exactly one
 * non-streaming completion body when the upstream ends.
 */
function reassembleEventStream(
  upstream: ReadableStream<Uint8Array>,
  model: string,
  startedAt: number
): ReadableStream<Uint8Array> {
  const reader = upstream.getReader();
  const session = new SseSession(new CompletionAssembler(), new StreamTelemetry(model, startedAt));
  const { assembler, telemetry } = session;
  const encoder = new TextEncoder();

  return new ReadableStream<Uint8Array>({
    async pull(controller): Promise<void> {
      let end: ConsumeEnd;
      try {
        end = await consumeStream(reader, session);
      } catch (err) {
        telemetry.report('aborted', assembler.routedModel);
        // eslint-disable-next-line no-restricted-syntax -- ReadableStream controller.error(reason), not a pino logger call; the Pino one-argument rule matches any `.error(x)`
        controller.error(err);
        return;
      }
      const send = (body: JsonObject): void => {
        controller.enqueue(encoder.encode(JSON.stringify(body)));
        controller.close();
      };
      if (end === 'done') {
        telemetry.report('done', assembler.routedModel);
        send(assembler.build(false));
      } else if (end === 'error' && session.errorObject !== undefined) {
        telemetry.report('error_event', assembler.routedModel);
        const completion =
          !keepsStatusClassification(session.errorObject) &&
          (session.errorHadChoices || assembler.hasOutput());
        send(
          completion
            ? assembler.buildErrorCompletion(session.errorObject)
            : assembler.buildError(session.errorObject)
        );
      } else if (assembler.hasOutput()) {
        telemetry.report('truncated', assembler.routedModel);
        send(assembler.build(true));
      } else {
        telemetry.report('truncated', assembler.routedModel);
        controller.error(new Error('OpenRouter stream ended before any data'));
      }
    },
    // The consumer gave up on the body. A no-op report when pull already
    // reported this stream's outcome.
    cancel(reason): Promise<void> {
      telemetry.report('cancelled', assembler.routedModel);
      return reader.cancel(reason);
    },
  });
}

function requestUrlString(url: string | URL | Request): string {
  return typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
}

function isChatCompletionsUrl(url: string | URL | Request): boolean {
  try {
    return new URL(requestUrlString(url)).pathname.endsWith(COMPLETIONS_PATH_SUFFIX);
  } catch {
    return false;
  }
}

/**
 * Decide whether a request is in scope for the stream rewrite and, if so,
 * return the free model id and the rewritten init. In scope means ALL of: a
 * POST to a `/chat/completions` URL whose JSON string body names a free model,
 * does not already ask for a stream, and carries no `tools`. Everything else
 * returns null and is sent exactly as received.
 *
 * Must run AFTER param injection so every injected key (provider routing,
 * transforms, cache_control, session_id) is preserved in the rewritten body.
 */
function planStreamRewrite(
  url: string | URL | Request,
  init: RequestInit
): { model: string; init: RequestInit } | null {
  const method = (init.method ?? (url instanceof Request ? url.method : 'GET')).toUpperCase();
  if (method !== 'POST' || !isChatCompletionsUrl(url) || typeof init.body !== 'string') {
    return null;
  }
  let body: unknown;
  try {
    body = JSON.parse(init.body);
  } catch {
    return null;
  }
  if (!isRecord(body) || typeof body.model !== 'string' || !isFreeModel(body.model)) {
    return null;
  }
  if (body.stream === true || Object.hasOwn(body, 'tools')) {
    return null;
  }
  const streamOptions = isRecord(body.stream_options) ? body.stream_options : {};
  const rewritten = {
    ...body,
    stream: true,
    stream_options: { ...streamOptions, include_usage: true },
  };
  return { model: body.model, init: { ...init, body: JSON.stringify(rewritten) } };
}

/**
 * Turn an upstream event-stream 200 into a JSON response whose body is the
 * lazily reassembled completion. Any other response is returned untouched.
 */
function toReassembledResponse(response: Response, model: string, startedAt: number): Response {
  const contentType = response.headers.get('content-type');
  if (
    response.status !== 200 ||
    response.body === null ||
    contentType?.includes('text/event-stream') !== true
  ) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.set('content-type', 'application/json');
  headers.delete('content-length');
  // The synthesized body is freshly encoded plain JSON, never compressed.
  headers.delete('content-encoding');
  return new Response(reassembleEventStream(response.body, model, startedAt), {
    status: 200,
    statusText: 'OK',
    headers,
  });
}

/**
 * The OpenRouter custom fetch's network call: sends the request, streaming
 * free-model chat completions internally (see the file header) and returning
 * everything else exactly as `fetch(url, init)` would.
 */
export async function fetchMaybeStreamed(
  url: string | URL | Request,
  init: RequestInit | undefined
): Promise<Response> {
  const plan = init === undefined ? null : planStreamRewrite(url, init);
  if (plan === null) {
    return fetch(url, init);
  }
  const response = await fetch(url, plan.init);
  return toReassembledResponse(response, plan.model, Date.now());
}
