/**
 * Replace confirmation for /character import: asks before an import overwrites
 * an existing character. Nothing is saved here; the caller saves only on a
 * confirmed, acknowledged click.
 */

import { escapeMarkdown, type ButtonInteraction } from 'discord.js';
import { createLogger } from '@tzurot/common-types/utils/logger';
import type { DeferredCommandContext } from '../../utils/commandContext/types.js';
import { askConfirmation } from '../../utils/confirmation/askConfirmation.js';
import { CATALOG } from '../../ux/catalog/catalog.js';
import { classifyGatewayFailure } from '../../ux/catalog/classify.js';
import { renderSpec } from '../../ux/render/render.js';

const logger = createLogger('character-import');

// Rendered through the catalog: the no-raw-content-literals guard keeps
// user-facing copy out of this file. `info.note` is the neutral outcome
// (nothing failed, nothing was saved), so it carries the info glyph.
const IMPORT_CANCELLED_TEXT = renderSpec(
  CATALOG.info.note('Import cancelled. Nothing was changed.')
);
const IMPORT_TIMED_OUT_TEXT = renderSpec(
  CATALOG.info.note('Import cancelled - confirmation timed out. Nothing was changed.')
);

/**
 * Acknowledge a replace-flow click with `ackContent`. If the ack throws, nothing
 * is saved and `fallbackFor(error)` is shown on the fallback surface instead,
 * which also clears the stale confirm buttons. Returns true only when acked.
 */
async function ackReplaceClick(
  context: DeferredCommandContext,
  interaction: ButtonInteraction,
  ackContent: string,
  fallbackFor: (error: unknown) => string,
  failureLog: string
): Promise<boolean> {
  try {
    await interaction.update({ content: ackContent, embeds: [], components: [] });
    return true;
  } catch (error) {
    logger.error({ err: error, userId: context.user.id }, failureLog);
    await context.editReply({ content: fallbackFor(error), embeds: [], components: [] });
    return false;
  }
}

/**
 * Ask before an import replaces an existing character. Resolves true only when
 * the user confirmed and the update was acknowledged. Otherwise the flow has
 * already been answered (cancelled, timed out, or its ack failed) and the
 * caller must stop. Nothing is saved here.
 */
export async function confirmReplacement(
  context: DeferredCommandContext,
  slug: string,
  storedDisplayName: string
): Promise<boolean> {
  const outcome = await askConfirmation({
    title: 'Replace This Character?',
    description:
      `**${escapeMarkdown(storedDisplayName, { maskedLink: true })}** (\`${slug}\`) already exists.\n\n` +
      'What this file contains will replace what the character has now, including any edits made by hand. ' +
      'Anything the file leaves out stays as it is.\n\n' +
      '**This action cannot be undone.**',
    confirmLabel: 'Replace Character',
    confirmEmoji: '♻️',
    userId: context.user.id,
    send: message => context.editReply(message),
  });

  if (outcome.kind === 'timeout') {
    await context.editReply({ content: IMPORT_TIMED_OUT_TEXT, embeds: [], components: [] });
    return false;
  }
  if (outcome.kind === 'cancelled') {
    await ackReplaceClick(
      context,
      outcome.interaction,
      IMPORT_CANCELLED_TEXT,
      () => IMPORT_CANCELLED_TEXT,
      'Failed to acknowledge import cancel'
    );
    return false;
  }

  return ackReplaceClick(
    context,
    outcome.interaction,
    renderSpec(CATALOG.progress.working('Updating the character')),
    error =>
      renderSpec(
        classifyGatewayFailure(error, 'character', { failedAction: 'import the character' })
      ),
    'Failed to acknowledge import confirmation'
  );
}
