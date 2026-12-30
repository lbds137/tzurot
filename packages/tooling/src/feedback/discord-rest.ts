/**
 * Discord REST v10 helpers for the one-time feedback owner-channel cleanup CLI.
 *
 * Uses raw `fetch` with `encodeURIComponent` on every dynamic URL segment
 * (CodeQL SSRF compliance) and honors HTTP 429 `Retry-After` with bounded
 * retries. Never prints tokens or message contents.
 */

import { execFileSync } from 'node:child_process';
import { type Environment, getRailwayEnvName } from '../utils/env-runner.js';

const DISCORD_API_BASE = 'https://discord.com/api/v10';
const FETCH_PAGE_SIZE = 100;
const MAX_RATE_LIMIT_RETRIES = 5;
const DEFAULT_RATE_LIMIT_MS = 1_000;
const DISCORD_UNKNOWN_MESSAGE_CODE = 10008;

export interface DiscordEmbedLike {
  title?: string | null;
  footer?: { text?: string | null } | null;
}

export interface DiscordChannelMessage {
  id: string;
  timestamp: string;
  author?: { id?: string } | null;
  embeds?: DiscordEmbedLike[];
}

export type DeleteMessageOutcome = 'deleted' | 'already_gone' | 'failed';

export const defaultSleep = (ms: number): Promise<void> =>
  new Promise(resolve => {
    setTimeout(resolve, ms);
  });

async function parseRetryAfterMs(response: Response): Promise<number> {
  const header = response.headers.get('retry-after');
  if (header !== null) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.ceil(seconds * 1000);
    }
  }
  try {
    const body = (await response.json()) as { retry_after?: unknown };
    if (
      typeof body.retry_after === 'number' &&
      Number.isFinite(body.retry_after) &&
      body.retry_after > 0
    ) {
      return Math.ceil(body.retry_after * 1000);
    }
  } catch {
    // Fall back to default delay if body is not JSON.
  }
  return DEFAULT_RATE_LIMIT_MS;
}

async function fetchJsonWithRetry<T>(
  url: string,
  discordToken: string,
  actionDescription: string,
  fetchImpl: typeof globalThis.fetch,
  sleep: (ms: number) => Promise<void>
): Promise<T> {
  for (let attempt = 0; attempt <= MAX_RATE_LIMIT_RETRIES; attempt += 1) {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { Authorization: `Bot ${discordToken}` },
    });
    if (response.status === 429) {
      if (attempt === MAX_RATE_LIMIT_RETRIES) {
        throw new Error(`Discord API rate limit exceeded while ${actionDescription}`);
      }
      await sleep(await parseRetryAfterMs(response));
      continue;
    }
    if (!response.ok) {
      throw new Error(`Discord API returned HTTP ${response.status} while ${actionDescription}`);
    }
    return (await response.json()) as T;
  }
  throw new Error(`Discord API rate limit exceeded while ${actionDescription}`);
}

/**
 * Resolve the authenticated bot's own Discord user ID via `GET /users/@me`.
 * Used to restrict cleanup strictly to messages authored by this env's bot.
 */
export async function fetchBotUserId(params: {
  discordToken: string;
  fetchImpl?: typeof globalThis.fetch;
  sleep?: (ms: number) => Promise<void>;
}): Promise<string> {
  const fetchImpl = params.fetchImpl ?? globalThis.fetch;
  const sleep = params.sleep ?? defaultSleep;
  const body = await fetchJsonWithRetry<{ id?: unknown }>(
    `${DISCORD_API_BASE}/users/@me`,
    params.discordToken,
    'fetching bot user id',
    fetchImpl,
    sleep
  );
  if (typeof body.id !== 'string' || body.id.length === 0) {
    throw new Error('Discord API /users/@me response did not include a valid bot user id');
  }
  return body.id;
}

/**
 * Paginate all messages in a Discord channel via REST v10, honoring 429 retries.
 */
export async function fetchChannelMessages(params: {
  channelId: string;
  discordToken: string;
  fetchImpl?: typeof globalThis.fetch;
  sleep?: (ms: number) => Promise<void>;
}): Promise<DiscordChannelMessage[]> {
  const fetchImpl = params.fetchImpl ?? globalThis.fetch;
  const sleep = params.sleep ?? defaultSleep;
  const messages: DiscordChannelMessage[] = [];
  let before: string | undefined;

  for (;;) {
    const basePath = `${DISCORD_API_BASE}/channels/${encodeURIComponent(params.channelId)}/messages?limit=${FETCH_PAGE_SIZE}`;
    const url =
      before === undefined ? basePath : `${basePath}&before=${encodeURIComponent(before)}`;

    const page = await fetchJsonWithRetry<DiscordChannelMessage[]>(
      url,
      params.discordToken,
      'fetching channel messages',
      fetchImpl,
      sleep
    );
    messages.push(...page);
    if (page.length < FETCH_PAGE_SIZE) {
      break;
    }
    before = page[page.length - 1]?.id;
    if (before === undefined) {
      break;
    }
  }

  return messages;
}

/**
 * Delete one message from a Discord channel via REST v10.
 * Treats HTTP 404 or Discord code 10008 as `already_gone`, retries 429 up to
 * the retry bound, and returns `'failed'` on other errors instead of throwing.
 */
async function isUnknownMessageResponse(response: Response): Promise<boolean> {
  try {
    const body = (await response.json()) as { code?: unknown };
    return body.code === DISCORD_UNKNOWN_MESSAGE_CODE;
  } catch {
    return false;
  }
}

export async function deleteDiscordMessage(params: {
  channelId: string;
  messageId: string;
  discordToken: string;
  fetchImpl?: typeof globalThis.fetch;
  sleep?: (ms: number) => Promise<void>;
}): Promise<DeleteMessageOutcome> {
  const fetchImpl = params.fetchImpl ?? globalThis.fetch;
  const sleep = params.sleep ?? defaultSleep;
  const url = `${DISCORD_API_BASE}/channels/${encodeURIComponent(params.channelId)}/messages/${encodeURIComponent(params.messageId)}`;

  for (let attempt = 0; attempt <= MAX_RATE_LIMIT_RETRIES; attempt += 1) {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: 'DELETE',
        headers: { Authorization: `Bot ${params.discordToken}` },
      });
    } catch {
      return 'failed';
    }

    if (response.ok) {
      return 'deleted';
    }
    if (response.status === 404) {
      return 'already_gone';
    }
    if (response.status === 429) {
      if (attempt === MAX_RATE_LIMIT_RETRIES) {
        return 'failed';
      }
      await sleep(await parseRetryAfterMs(response));
      continue;
    }

    return (await isUnknownMessageResponse(response)) ? 'already_gone' : 'failed';
  }
  return 'failed';
}

/**
 * Resolve DISCORD_TOKEN and FEEDBACK_CHANNEL_ID from local env or Railway's
 * bot-client service variables. Never prints or logs the token.
 */
export function resolveDiscordCredentials(env: Environment): {
  discordToken: string;
  channelId: string;
} {
  if (env === 'local') {
    const discordToken = process.env.DISCORD_TOKEN;
    const channelId = process.env.FEEDBACK_CHANNEL_ID;
    if (discordToken === undefined || discordToken.length === 0) {
      throw new Error('DISCORD_TOKEN is not set in local environment');
    }
    if (channelId === undefined || channelId.length === 0) {
      throw new Error('FEEDBACK_CHANNEL_ID is not set in local environment');
    }
    return { discordToken, channelId };
  }

  const railwayEnv = getRailwayEnvName(env);
  const raw = execFileSync(
    'railway',
    ['variables', '--environment', railwayEnv, '--service', 'bot-client', '--json'],
    { stdio: 'pipe', encoding: 'utf-8' }
  );
  const variables = JSON.parse(raw) as Record<string, string | undefined>;
  const discordToken = variables.DISCORD_TOKEN;
  const channelId = variables.FEEDBACK_CHANNEL_ID;
  if (discordToken === undefined || discordToken.length === 0) {
    throw new Error(`DISCORD_TOKEN not found on Railway ${railwayEnv} bot-client service`);
  }
  if (channelId === undefined || channelId.length === 0) {
    throw new Error(`FEEDBACK_CHANNEL_ID not found on Railway ${railwayEnv} bot-client service`);
  }
  return { discordToken, channelId };
}
