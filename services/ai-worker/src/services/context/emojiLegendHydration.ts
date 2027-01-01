/**
 * Emoji Legend Hydration
 *
 * Read the window's distinct custom-emoji captions off the durable store, and
 * fire the background describes for the refs that have none. Extracted from
 * `ContextStep` so the step stays under the ESLint `max-lines` cap; the step
 * forwards this module the window it needs.
 */

import { getSystemSetting } from '@tzurot/common-types/services/SystemSettingsService';
import type { StoredReferencedMessage } from '@tzurot/common-types/types/schemas/message';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { createLogger } from '@tzurot/common-types/utils/logger';
import type { StructuredHistoryEntry } from '../../jobs/utils/conversationTypes.js';
import type { ApiKeyResolver } from '../ApiKeyResolver.js';
import {
  getAssetDescriptionStore,
  type AssetDescriptionRow,
} from '../multimodal/AssetDescriptionStore.js';
import { describeEmojiRefsInBackground } from './emojiBackgroundDescribe.js';
import { extractEmojiRefs } from './emojiAssetLegend.js';

const logger = createLogger('emojiLegendHydration');

/**
 * The text window and wiring one hydration scan reads. Mirrors what the
 * prompt renders: the live turn, the history window, and the referenced
 * messages — read AFTER the assembler has been applied onto the job, so the
 * surfaces here are the same ones the shipped prompt carries.
 */
export interface EmojiLegendWindow {
  /** The live turn's text (`job.data.message`, post-assembly). */
  message: string | object;
  /** The triggering personality, forwarded to the background describe. */
  personality: LoadedPersonality;
  /** BullMQ job id, for log correlation only. */
  jobId: string | number | undefined;
  /** The rendered history window (chronological). */
  historyEntries: StructuredHistoryEntry[];
  /** Referenced messages (replies, message links), in array order. */
  referencedMessages: StoredReferencedMessage[] | undefined;
  /**
   * Resolver the background emoji-describe walk uses to reach the system key.
   * Absent (unit tests, direct dispatch) → the legend still renders durable
   * rows, but no describes fire.
   */
  emojiDescribeApiKeyResolver: ApiKeyResolver | undefined;
}

/**
 * Read the window's distinct custom-emoji captions off the durable store,
 * and fire the background describes for the refs that have none.
 *
 * HERE (upstream of `PromptBuilder`, fetched once per turn alongside
 * `ContextStep`'s other enrichments) rather than at render time, for the same
 * reason as the roster blurbs and the recent-days digest: the volatile prefix
 * renders twice per turn and both passes must see identical rows — and the
 * store read must not sit behind `PromptBuilder`, which is a pure formatter
 * with no Prisma.
 *
 * The legend is a zero-marginal-cost read: it renders whatever rows exist
 * regardless of the `emojiVisionEnabled` switch. The switch gates ONLY the
 * background describe (the spend), mirroring the roster-blurb kill-switch-first
 * shape. No resolver wired (unit tests, direct dispatch) means no describes
 * fire.
 *
 * Fully failure-tolerant: the scan is pure, the store read degrades to `[]`
 * on a Prisma error (and to `[]` again inside the catch below), and the
 * describe trigger is fire-and-forget — nothing here can fail the turn.
 */
export async function hydrateEmojiLegend(
  window: EmojiLegendWindow
): Promise<AssetDescriptionRow[]> {
  const {
    message,
    personality,
    jobId,
    historyEntries,
    referencedMessages,
    emojiDescribeApiKeyResolver,
  } = window;
  // Newest-first scan of the same set the prompt renders: the live turn,
  // then the history window newest→oldest (the array is chronological), then
  // the referenced messages in their array order. The live turn is narrowed
  // first: the emoji-ref scan reads text, and a non-string message payload
  // contributes none.
  const texts: string[] = [
    typeof message === 'string' ? message : '',
    ...[...historyEntries].reverse().map(entry => entry.content),
    ...(referencedMessages ?? []).map(ref => ref.content),
  ];
  try {
    const refs = extractEmojiRefs(texts.join('\n'));
    if (refs.length === 0) {
      return [];
    }
    const store = getAssetDescriptionStore();
    if (store === undefined) {
      return [];
    }
    const rows = await store.getManyBySnowflakes(refs.map(ref => ref.id));
    const describedIds = new Set(rows.map(row => row.snowflake));
    if (
      getSystemSetting('emojiVisionEnabled') !== false &&
      emojiDescribeApiKeyResolver !== undefined
    ) {
      describeEmojiRefsInBackground(
        refs.filter(ref => !describedIds.has(ref.id)),
        {
          apiKeyResolver: emojiDescribeApiKeyResolver,
          personality,
          jobId,
        }
      );
    }
    // Keep the legend in the refs' newest-first order, not the store's
    // findMany order.
    const byId = new Map(rows.map(row => [row.snowflake, row]));
    return refs.flatMap(ref => {
      const row = byId.get(ref.id);
      return row !== undefined ? [row] : [];
    });
  } catch (error) {
    logger.warn({ err: error, jobId }, 'Emoji legend hydration failed — rendering no legend');
    return [];
  }
}
