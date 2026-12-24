/**
 * Waited confirmation: a command posts a yes/no confirmation and waits for the
 * click, and that click is answered exactly once, by the command that is
 * waiting.
 *
 * There is no discord.js collector. The global interaction router already
 * receives every click and hands component clicks to `CommandHandler`, which
 * calls `settleConfirmation` first. The waiting command therefore has one
 * listener, the router's, so two listeners never race to acknowledge the same
 * click. A command that must wait for a yes/no click uses this helper.
 *
 * The wait lives in memory. It does not survive a restart, and a click that
 * arrives after a restart, after the timeout, or on a second press gets the
 * "no longer active" reply rather than a silent failure. A click by another
 * user is refused and the wait stays open. The helper never acknowledges the
 * click it hands over: the caller acknowledges it.
 */

import { randomUUID } from 'node:crypto';
import {
  MessageFlags,
  type ActionRowBuilder,
  type ButtonBuilder,
  type ButtonInteraction,
  type EmbedBuilder,
} from 'discord.js';
import { defineCustomIdFamily, seg } from '../customIdFamily.js';
import { buildConfirmAction } from './confirmAction.js';

/** Wait budget for a click, in milliseconds. */
const DEFAULT_TIMEOUT_MS = 60_000;

const NO_LONGER_ACTIVE_TEXT =
  'This confirmation is no longer active. If nothing happened, run the command again.';
const WRONG_USER_TEXT = 'Only the person who ran this command can answer it.';

/** Custom ids of the confirm and cancel buttons: `confirm-wait::<action>::<token>`. */
const confirmWaitFamily = defineCustomIdFamily('confirm-wait', {
  confirm: [seg.str('token')],
  cancel: [seg.str('token')],
});

/** How a waited confirmation ended. */
export type ConfirmationOutcome =
  | { kind: 'confirmed'; interaction: ButtonInteraction }
  | { kind: 'cancelled'; interaction: ButtonInteraction }
  | { kind: 'timeout' };

/** Texts for the confirmation embed and its confirm button. */
export interface AskConfirmationTexts {
  title: string;
  description: string;
  confirmLabel: string;
  confirmEmoji?: string;
}

export interface AskConfirmationOptions extends AskConfirmationTexts {
  /** Posts the confirmation embed and its buttons (e.g. the command's editReply). */
  send: (message: {
    embeds: EmbedBuilder[];
    components: ActionRowBuilder<ButtonBuilder>[];
  }) => Promise<unknown>;
  /** The only user whose click is accepted. */
  userId: string;
  /** Wait budget after `send` resolves. Defaults to 60 seconds. */
  timeoutMs?: number;
}

/** A pending wait, keyed by its token. Lives only while the command is waiting. */
interface PendingWait {
  userId: string;
  resolve: (outcome: ConfirmationOutcome) => void;
}

const pendingWaits = new Map<string, PendingWait>();

/**
 * Post a confirmation and wait for the click on it.
 *
 * The wait is registered before `send` runs, so a click that lands while
 * `send` is still pending resolves the wait and is not lost. The timeout starts
 * after `send` resolves. A throw from `send` leaves nothing registered and is
 * rethrown.
 */
export async function askConfirmation(
  options: AskConfirmationOptions
): Promise<ConfirmationOutcome> {
  const { send, userId, timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  const token = randomUUID();
  const { embed, components } = buildConfirmAction({
    title: options.title,
    description: options.description,
    confirmCustomId: confirmWaitFamily.build.confirm(token),
    cancelCustomId: confirmWaitFamily.build.cancel(token),
    confirmLabel: options.confirmLabel,
    confirmEmoji: options.confirmEmoji,
  });

  const clicked = new Promise<ConfirmationOutcome>(resolve => {
    pendingWaits.set(token, { userId, resolve });
  });

  try {
    await send({ embeds: [embed], components });
  } catch (error) {
    pendingWaits.delete(token);
    throw error;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<ConfirmationOutcome>(resolve => {
    timer = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs);
  });

  try {
    return await Promise.race([clicked, timedOut]);
  } finally {
    clearTimeout(timer);
    pendingWaits.delete(token);
  }
}

/**
 * Answer a click on a waited confirmation, if the click belongs to one.
 *
 * Returns false when the custom id is not of this family, so the caller routes
 * the click as usual. Otherwise returns true and:
 * - a pending wait for the same user resolves; this function does not ack the
 *   click, the waiting command does;
 * - a pending wait for another user gets an ephemeral refusal and stays pending;
 * - no pending wait (a restart, a timeout, a second click) gets an ephemeral
 *   "no longer active" reply.
 */
export async function settleConfirmation(interaction: ButtonInteraction): Promise<boolean> {
  const parsed = confirmWaitFamily.parse(interaction.customId);
  if (parsed === null) {
    return false;
  }

  const wait = pendingWaits.get(parsed.token);
  if (wait === undefined) {
    await interaction.reply({ content: NO_LONGER_ACTIVE_TEXT, flags: MessageFlags.Ephemeral });
    return true;
  }

  if (wait.userId !== interaction.user.id) {
    await interaction.reply({ content: WRONG_USER_TEXT, flags: MessageFlags.Ephemeral });
    return true;
  }

  pendingWaits.delete(parsed.token);
  wait.resolve({
    kind: parsed.action === 'confirm' ? 'confirmed' : 'cancelled',
    interaction,
  });
  return true;
}
