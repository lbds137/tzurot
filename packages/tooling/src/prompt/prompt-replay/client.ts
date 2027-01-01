/**
 * The z.ai-plan client for `prompt:replay run`.
 *
 * The owner's flat-rate coding plan (the `zai-coding` provider, base URL from
 * `AI_ENDPOINTS.ZAI_CODING_BASE_URL`), key `ZAI_CODING_API_KEY` fetched at
 * runtime — env first, else Railway dev ai-worker. The key is NEVER printed,
 * logged or written to disk; errors surface as status codes + API error
 * codes or key-redacted error `name: message` strings.
 */

import { execFileSync } from 'node:child_process';

import { AI_ENDPOINTS } from '@tzurot/common-types/constants/ai';

import { UsageError } from '../../utils/errors.js';
import type { CallResult, ReplayMessage } from './types.js';

const CALL_TIMEOUT_MS = 300_000;
const MAX_ERROR_MESSAGE_CHARS = 200;

export interface CallParams {
  model: string;
  temperature?: number;
  topP?: number;
  topK?: number;
  maxTokens?: number;
  thinking?: unknown;
}

export interface ReplayClient {
  call(params: CallParams, messages: ReplayMessage[]): Promise<CallResult>;
}

/** The plan key: env var first, else fetched at runtime from Railway dev
 * ai-worker. Never printed, never written to disk. */
export function resolveApiKey(envKey?: string): string {
  if (envKey !== undefined && envKey.length > 0) {
    return envKey;
  }
  const raw = execFileSyncRailway();
  const key = raw.ZAI_CODING_API_KEY;
  if (typeof key !== 'string' || key.length === 0) {
    throw new UsageError(
      'ZAI_CODING_API_KEY missing — set it in the env or ensure railway dev ai-worker carries it.'
    );
  }
  return key;
}

function execFileSyncRailway(): Record<string, unknown> {
  const out = execFileSync(
    'railway',
    ['variables', '--environment', 'development', '--service', 'ai-worker', '--json'],
    { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }
  );
  return JSON.parse(out) as Record<string, unknown>;
}

/** Map the logged `thinking` value to the coding endpoint's object shape.
 * Dev logs carry the string effort form ("high"); the endpoint rejects bare
 * strings with a 400 (probed live: JSON parse error on the Thinking type) and
 * accepts `{type, effort}` objects (probed 200 — effort APPLICATION not
 * verified, only shape acceptance; if inert it degrades to plain enabled,
 * which is still the logged behavior's closest sanctioned shape). */
export function mapLoggedThinking(value: unknown): unknown {
  if (typeof value === 'string') {
    return { type: 'enabled', effort: value };
  }
  return value;
}

export function createZaiClient(apiKey: string, fetchFn: typeof fetch = fetch): ReplayClient {
  const url = `${AI_ENDPOINTS.ZAI_CODING_BASE_URL}/chat/completions`;
  return {
    async call(params, messages) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), CALL_TIMEOUT_MS);
      const t0 = Date.now();
      try {
        const body: Record<string, unknown> = { model: params.model, messages };
        if (params.temperature !== undefined) body.temperature = params.temperature;
        if (params.topP !== undefined) body.top_p = params.topP;
        if (params.topK !== undefined) body.top_k = params.topK;
        if (params.maxTokens !== undefined) body.max_tokens = params.maxTokens;
        if (params.thinking !== undefined) body.thinking = mapLoggedThinking(params.thinking);
        const res = await fetchFn(url, {
          method: 'POST',
          signal: controller.signal,
          headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
          body: JSON.stringify(body),
        });
        const parsed = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (!res.ok) {
          return {
            ok: false,
            status: res.status,
            error: describeApiError(parsed),
            ms: Date.now() - t0,
          };
        }
        const choices = parsed.choices as
          | {
              message?: { content?: unknown; reasoning_content?: unknown };
              finish_reason?: unknown;
            }[]
          | undefined;
        const message = choices?.[0]?.message ?? {};
        const content = typeof message.content === 'string' ? message.content : '';
        return {
          ok: content.length > 0,
          content,
          reasoningChars:
            typeof message.reasoning_content === 'string' ? message.reasoning_content.length : 0,
          reasoning:
            typeof message.reasoning_content === 'string' ? message.reasoning_content : undefined,
          finish:
            typeof choices?.[0]?.finish_reason === 'string' ? choices[0].finish_reason : undefined,
          usage: (parsed.usage as Record<string, unknown> | undefined) ?? null,
          servedModel: typeof parsed.model === 'string' ? parsed.model : undefined,
          ms: Date.now() - t0,
        };
      } catch (error) {
        // The error path records elapsed ms on the SAME clock as the success
        // path — a timed-out call's latency is as real as a completed one's.
        return {
          ok: false,
          error: formatThrownError(error, apiKey),
          ms: Date.now() - t0,
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

function formatThrownError(error: unknown, apiKey: string): string {
  if (!(error instanceof Error)) {
    return 'unknown';
  }
  const rawMessage =
    apiKey.length > 0 ? error.message.replaceAll(apiKey, '[REDACTED]') : error.message;
  const sanitized = rawMessage.replace(/\s+/g, ' ').trim().slice(0, MAX_ERROR_MESSAGE_CHARS);
  return sanitized.length > 0 ? `${error.name}: ${sanitized}` : error.name;
}

function describeApiError(parsed: Record<string, unknown>): string {
  const error = parsed.error as { code?: unknown; message?: unknown } | undefined;
  if (typeof error?.code === 'string') return error.code;
  if (typeof error?.message === 'string') return error.message;
  return 'http';
}
