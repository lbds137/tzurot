/**
 * Emoji background describe — the cold-start trigger behind the emoji legend.
 *
 * The legend renderer (`emojiAssetLegend.ts`) is a pure formatter; this module
 * carries the spend: the fire-and-forget describes that mint captions into
 * `discord_asset_descriptions` for emoji the window shows but the store has
 * never heard of. Split from the renderer so prompt assembly can import the
 * renderer without pulling the vision-describe dependency chain.
 *
 * The describes go through the SAME entry the sticker path uses
 * (`describeImageWithFallback` → `describeImage`, fallback chain included),
 * instance-funded: no user key in play, the walk resolves the system key, and
 * the primary model is pinned to the operator's fallback vision model — the
 * same pin the sticker path uses, because `isGuestMode` doubles as a tier
 * selector and would otherwise collapse every describe onto the free floor
 * permanently.
 */

import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { createLogger } from '@tzurot/common-types/utils/logger';
import type { ApiKeyResolver } from '../ApiKeyResolver.js';
import { sharedAssetVisionModel } from '../MultimodalProcessor.js';
import { describeImageWithFallback } from '../multimodal/describeImageWithFallback.js';
import { hasHonouredCachedFailure } from '../multimodal/visionDescribeGates.js';
import type { ResolveVisionConfigOptions } from '../multimodal/visionAuthResolver.js';
import { syntheticEmojiAttachment, type EmojiRef } from './emojiAssetLegend.js';

const logger = createLogger('EmojiBackgroundDescribe');

/**
 * Cap on background describes fired per trigger call. A window full of
 * never-seen emoji would otherwise mint a model call per ref on the turn it
 * first appears; the cap bounds that cold-start burst to the few most recent,
 * and later turns describe the rest as they surface.
 */
export const EMOJI_DESCRIBE_BATCH_CAP = 3;

/** Inputs the background describe needs from the caller. */
export interface EmojiDescribeDeps {
  /** Resolver the instance-funded walk uses to reach the system key. */
  apiKeyResolver: ApiKeyResolver;
  /** The triggering personality — the same input the sticker path describes with. */
  personality: LoadedPersonality;
  /** BullMQ job id, for log correlation only. */
  jobId?: string | number;
}

/**
 * The auth inputs for an instance-funded describe: the same shape the sticker
 * path reshapes to (`MultimodalProcessor`'s `asInstanceFundedAuth`) — no user
 * key in play, guest-mode auth so the walk reaches the system key.
 */
function instanceFundedVisionAuth(
  personality: LoadedPersonality,
  apiKeyResolver: ApiKeyResolver
): ResolveVisionConfigOptions {
  return {
    personality,
    mainApiKey: undefined,
    mainProvider: undefined,
    isGuestMode: true,
    userId: undefined,
    apiKeyResolver,
  };
}

async function runEmojiDescribeBatch(refs: EmojiRef[], deps: EmojiDescribeDeps): Promise<void> {
  const model = sharedAssetVisionModel();
  // The caller passes refs newest-first and already removed the ones holding a
  // durable row; this cap bounds the cold-start burst per turn.
  const batch = refs.slice(0, EMOJI_DESCRIBE_BATCH_CAP);
  for (const ref of batch) {
    const attachment = syntheticEmojiAttachment(ref);
    try {
      // Cheap negative-cache guard: a model that already failed this emoji with
      // an attachment-bound failure (a 404 for a fake id) is skipped before the
      // fetch — the gates would refuse the call anyway. Inside the try so a
      // Redis error on one ref only skips THAT ref; the batch continues.
      if (await hasHonouredCachedFailure(attachment, model)) {
        continue;
      }
      await describeImageWithFallback(
        attachment,
        deps.personality,
        instanceFundedVisionAuth(deps.personality, deps.apiKeyResolver),
        {
          model,
          loggingContext: { apiKeySource: 'system', jobId: deps.jobId?.toString() },
        }
      );
    } catch (error) {
      // One emoji's failure must not stop the rest of the batch; the describe
      // is never allowed to surface into the turn regardless.
      logger.warn(
        { err: error, snowflake: ref.id, kind: 'emoji' },
        'Background emoji describe failed — skipping this emoji'
      );
    }
  }
}

/**
 * Fire the cold-start describes for `refs` (the refs holding no durable row)
 * and return immediately. Errors are logged (snowflake and kind only — never
 * the emoji name or caption text) and swallowed INSIDE this function: the
 * caller never awaits it and no rejection can escape, so a describe failure is
 * invisible to the reply.
 */
export function describeEmojiRefsInBackground(refs: EmojiRef[], deps: EmojiDescribeDeps): void {
  if (refs.length === 0) {
    return;
  }
  void runEmojiDescribeBatch(refs, deps).catch((error: unknown) => {
    logger.warn(
      {
        err: error,
        jobId: deps.jobId?.toString(),
        kind: 'emoji',
        batchCount: Math.min(refs.length, EMOJI_DESCRIBE_BATCH_CAP),
      },
      'Background emoji describe batch failed'
    );
  });
}
