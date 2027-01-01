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
  //
  // Window boundary (documented, not aligned): this scan runs over the
  // pre-trim history window and does not see `crossChannelHistory`, which the
  // prompt may still render — emoji appearing only there get no legend line
  // and no cold-start describe until another scanned surface shows them.
  // The rendered legend stays bounded by EMOJI_LEGEND_MAX_ENTRIES (newest
  // first), but describes fired from this window land permanent rows, so a
  // pre-trim window can mint rows the post-trim prompt never asked about.
  // Worth revisiting when the legend's post-deploy prompt-token read lands.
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
    // The legend renders emoji captions only. The store lookup is a bare PK
    // read, so a user-typed `<:name:<sticker snowflake>>` can resolve to a
    // STICKER row; filter here rather than in the store `where`, so the store
    // stays a pure PK read for every kind and the emoji-only semantics live at
    // the emoji legend's own seam. Filtering before `describedIds` also keeps
    // a sticker row from blocking its id's emoji describe.
    const emojiRows = rows.filter(row => row.kind === 'emoji');
    const describedIds = new Set(emojiRows.map(row => row.snowflake));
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
    // findMany order. Each returned row spreads onto the ref's CURRENT name:
    // `row.name` is the shortcode at describe time, and an emoji renamed since
    // (or two distinct emoji sharing a shortcode — the renderer also carries
    // the id to keep those distinguishable) must not render stale. The store
    // returns fresh objects per read, so copying without mutating is safe.
    const byId = new Map(emojiRows.map(row => [row.snowflake, row]));
    return refs.flatMap(ref => {
      const row = byId.get(ref.id);
      return row !== undefined ? [{ ...row, name: ref.name }] : [];
    });
  } catch (error) {
    logger.warn({ err: error, jobId }, 'Emoji legend hydration failed — rendering no legend');
    return [];
  }
}
