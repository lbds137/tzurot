/**
 * Emoji asset legend — the ref extractor, renderer and synthetic-attachment
 * mint for custom-emoji captions stored in `discord_asset_descriptions`.
 *
 * A custom emoji reaches the model as raw `<a?:name:id>` markup (nothing in the
 * prompt pipeline strips it — `escapeXmlContent` only neutralizes protected
 * structural tags). The legend gives the model what the pixels show: one short
 * vision caption per DISTINCT emoji seen in the window, rendered once per
 * prompt in a `<emoji_legend>` section beside the chat log, with the inline
 * markup untouched.
 *
 * Captions are written by the SAME durable tier-3 layer as sticker
 * descriptions (`AssetDescriptionStore`): a caption costs a model call, the
 * asset is immutable and shared, so it is described once on the system key and
 * read forever after from the store. The cold-start describe trigger lives in
 * `emojiBackgroundDescribe.ts` — split from this file so prompt assembly can
 * import the renderer without pulling the vision-describe dependency chain.
 */

import { isValidDiscordId } from '@tzurot/common-types/constants/discord';
import { type AttachmentMetadata } from '@tzurot/common-types/types/schemas/discord';
import { escapeXmlContent } from '@tzurot/common-types/utils/promptSanitizer';
import { escapeXml } from '@tzurot/common-types/utils/xmlBuilder';
import type { AssetDescriptionRow } from '../multimodal/AssetDescriptionStore.js';

/**
 * One distinct custom emoji reference found in prompt-visible text.
 */
export interface EmojiRef {
  /** True for the animated form (`<a:name:id>`); decides the `.gif` CDN URL. */
  animated: boolean;
  /** Emoji shortcode (the markup's name segment, `\w+` by construction). */
  name: string;
  /** The emoji's Discord snowflake — the durable row's primary key. */
  id: string;
}

/**
 * Custom Discord emoji, static and animated: `<:name:id>` / `<a:name:id>`,
 * with capture groups for the name and the id. Same shape the query-fold gate
 * matches (`queryFoldGate.ts`), kept as a separate constant because the two
 * consumers strip different things.
 */
const EMOJI_REF_PATTERN = /<a?:(\w+):(\d+)>/g;

/**
 * Extract the DISTINCT custom emoji refs in scan order. The caller scans
 * prompt-visible sources newest-first, so scan order here is newest-first.
 * A capture whose id is not a Discord snowflake shape is dropped — a malformed
 * or toy id has no CDN URL and no durable row, and would only mint describe
 * calls destined for a 404.
 */
export function extractEmojiRefs(text: string): EmojiRef[] {
  const refs: EmojiRef[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(EMOJI_REF_PATTERN)) {
    const animated = match[0].startsWith('<a:');
    const name = match[1];
    const id = match[2];
    if (name === undefined || id === undefined || !isValidDiscordId(id)) {
      continue;
    }
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    refs.push({ animated, name, id });
  }
  return refs;
}

/**
 * Cap on the legend's rendered entries. Bounds the recurring prompt-token cost:
 * each entry is one short caption re-sent on every prompt the emoji appears
 * in, so a pathological window with dozens of distinct emoji renders only the
 * most recent dozen. Tune from the prompt-token delta read rather than by guess.
 */
export const EMOJI_LEGEND_MAX_ENTRIES = 12;

/**
 * Render the `<emoji_legend>` section: one
 * `<emoji name="…" id="…">caption</emoji>` line per row, capped at
 * {@link EMOJI_LEGEND_MAX_ENTRIES}. Short and factual — no prose around it.
 * Empty input renders `''` (the section omits itself via `layoutSections`).
 * Rows arrive in newest-first ref order and are kept in it.
 *
 * `name` is entity-escaped for the attribute (it is `\w+` by the pattern's
 * construction, so this is belt-and-suspenders) and `description` — model
 * output — goes through `escapeXmlContent` so it cannot close the legend or
 * any protected section. The `id` attribute is the row's snowflake (digits
 * only, XML-attribute safe): the hydration step overlays the ref's CURRENT
 * name onto each row, so two emoji sharing one shortcode stay distinguishable.
 */
export function buildEmojiLegendSection(rows: AssetDescriptionRow[]): string {
  if (rows.length === 0) {
    return '';
  }
  const lines = rows
    .slice(0, EMOJI_LEGEND_MAX_ENTRIES)
    .map(
      row =>
        `<emoji name="${escapeXml(row.name)}" id="${row.snowflake}">${escapeXmlContent(
          row.description
        )}</emoji>`
    );
  return `<emoji_legend>\n${lines.join('\n')}\n</emoji_legend>`;
}

/**
 * Build the synthetic attachment a describe rides. The emoji CDN URL is
 * DETERMINISTIC per emoji (`<id>.png` static, `.gif` animated — the `a` prefix
 * decides), so the canonical cache key and the durable snowflake key stay
 * stable and the negative cache can suppress a permanently-dead id.
 */
export function syntheticEmojiAttachment(ref: EmojiRef): AttachmentMetadata {
  return {
    id: ref.id,
    url: `https://cdn.discordapp.com/emojis/${ref.id}.${ref.animated ? 'gif' : 'png'}`,
    contentType: ref.animated ? 'image/gif' : 'image/png',
    name: ref.name,
    isEmoji: true,
  };
}
