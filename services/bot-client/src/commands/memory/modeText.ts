/**
 * Pure text builders for `/memory mode` and the repointed `/memory fresh` /
 * `/memory incognito` commands.
 *
 * Labels come from `SESSION_MODE_LABELS`, and privacy-mode emojis come from
 * `FOOTER_MODE_TAGS` (with `✅` for Normal) so there is no second label or
 * emoji table. No Discord interaction or gateway imports live here.
 */

import { escapeMarkdown } from 'discord.js';
import type { z } from 'zod';
import { FOOTER_MODE_TAGS } from '@tzurot/common-types/constants/footerVocabulary';
import type { SessionModeEntrySchema } from '@tzurot/common-types/schemas/api/memoryModes';
import { SESSION_MODE_LABELS, type SessionMode } from '@tzurot/common-types/types/memory-modes';
import { formatDiscordTimestamp } from '@tzurot/common-types/utils/dateFormatting';

export type SessionModeEntry = z.infer<typeof SessionModeEntrySchema>;

/** Display label when a privacy mode targets every character (`personalityId === 'all'`). */
export const ALL_CHARACTERS_LABEL = 'all characters';

/** Pointer line appended to the repointed `/memory fresh` and `/memory incognito` replies. */
export const OLD_COMMAND_POINTER =
  '`/memory mode` replaces this command, which goes away in the next release.';

const MODE_EMOJI: Record<SessionMode, string> = {
  normal: '✅',
  fresh: FOOTER_MODE_TAGS.fresh.emoji,
  offRecord: FOOTER_MODE_TAGS.offRecord.emoji,
  incognito: FOOTER_MODE_TAGS.incognito.emoji,
};

const WHAT_THIS_CANT_DO =
  "**What this can't do:** your messages stay in Discord, where people in this channel can read them and the character can see them while you're here. The AI provider still receives them. The bot keeps its own copy for about 30 days, and a debugging copy for 7.";

const CHANGE_OR_TURN_OFF = 'Change or turn off: `/memory mode set`';

/** Escape a character name for Discord markdown, or use the global label for `null`. */
function formatCharacter(name: string | null): string {
  return name === null ? ALL_CHARACTERS_LABEL : escapeMarkdown(name);
}

/** Format an expiry for `ends {ends}` phrasing. */
export function formatEnds(expiresAt: string | null): string {
  return expiresAt !== null ? formatDiscordTimestamp(expiresAt, 'R') : 'when you turn it off';
}

/** Format an expiry for `until {ends}` phrasing (never `until when you turn it off`). */
export function formatUntil(expiresAt: string | null): string {
  return expiresAt !== null
    ? `until ${formatDiscordTimestamp(expiresAt, 'R')}`
    : 'until you turn it off';
}

function buildModeLines(
  mode: SessionMode,
  character: string,
  expiresAt: string | null,
  previousMode: SessionMode
): string[] {
  switch (mode) {
    case 'fresh':
      return [
        `${MODE_EMOJI.fresh} **${SESSION_MODE_LABELS.fresh} mode is on for ${character}** · ends ${formatEnds(expiresAt)}`,
        "It won't use what it remembers about you: memories, facts, or your chats in other channels. It still knows your persona and can still see recent messages in this channel.",
        `**This chat is still remembered afterwards.** To keep nothing, choose ${SESSION_MODE_LABELS.incognito}.`,
        CHANGE_OR_TURN_OFF,
      ];
    case 'incognito':
      return [
        `${MODE_EMOJI.incognito} **${SESSION_MODE_LABELS.incognito} is on for ${character}** · ends ${formatEnds(expiresAt)}`,
        "It starts from a blank slate and won't remember this chat. No memories are used or saved, and nothing from here shows up when you talk to it elsewhere.",
        WHAT_THIS_CANT_DO,
        'It still knows your persona.',
        CHANGE_OR_TURN_OFF,
      ];
    case 'offRecord':
      return [
        `${MODE_EMOJI.offRecord} **You're off the record with ${character}** · ends ${formatEnds(expiresAt)}`,
        "It still knows you and uses what it remembers. It won't remember this chat, and nothing from here shows up when you talk to it elsewhere.",
        WHAT_THIS_CANT_DO,
        CHANGE_OR_TURN_OFF,
      ];
    case 'normal': {
      const lines = [
        `${MODE_EMOJI.normal} **Back to normal with ${character}**`,
        'It uses what it remembers about you, and it remembers your chats from here on.',
      ];
      if (previousMode === 'offRecord' || previousMode === 'incognito') {
        lines.push(
          `What you said while ${SESSION_MODE_LABELS[previousMode]} was on stays out of its memory.`
        );
      }
      return lines;
    }
  }
}

export interface ModeSetReplyInput {
  entry: SessionModeEntry;
  effectiveMode: SessionMode;
  previousMode: SessionMode;
  /** Character name, or `null` when targeting `'all'`. */
  characterName: string | null;
  /**
   * The global `'all'` session when `entry.personalityId !== 'all'` and
   * `effectiveMode !== entry.mode`. Pass `null` or `undefined` when that
   * secondary read failed or returned no `'all'` entry to emit the fallback line.
   */
  allSession?: { mode: SessionMode; expiresAt: string | null } | null;
}

/** Build the confirmation reply for `/memory mode set` from the gateway response. */
export function formatModeSetReply(input: ModeSetReplyInput): string {
  const character = formatCharacter(input.characterName);

  if (input.entry.personalityId !== 'all' && input.effectiveMode !== input.entry.mode) {
    const firstLine =
      input.allSession !== null && input.allSession !== undefined
        ? `You set ${SESSION_MODE_LABELS[input.entry.mode]} for ${character}, but ${SESSION_MODE_LABELS[input.allSession.mode]} is on for all characters ${formatUntil(input.allSession.expiresAt)}, so ${SESSION_MODE_LABELS[input.effectiveMode]} applies here too.`
        : `You set ${SESSION_MODE_LABELS[input.entry.mode]} for ${character}, but a stricter mode is on for all characters, so ${SESSION_MODE_LABELS[input.effectiveMode]} applies here too.`;
    const bodyLines = buildModeLines(
      input.effectiveMode,
      character,
      input.entry.expiresAt,
      input.previousMode
    ).slice(1);
    const lines = [firstLine, ...bodyLines];
    if (
      input.entry.mode === 'normal' &&
      input.effectiveMode === 'fresh' &&
      (input.previousMode === 'offRecord' || input.previousMode === 'incognito')
    ) {
      lines.push(
        `What you said while ${SESSION_MODE_LABELS[input.previousMode]} was on stays out of its memory.`
      );
    }
    return lines.join('\n');
  }

  return buildModeLines(
    input.entry.mode,
    character,
    input.entry.expiresAt,
    input.previousMode
  ).join('\n');
}

/** Format one active session line for `/memory mode status`. */
export function formatStatusLine(entry: SessionModeEntry, characterName: string | null): string {
  const character = formatCharacter(characterName);
  const head = `${MODE_EMOJI[entry.mode]} **${SESSION_MODE_LABELS[entry.mode]}** with ${character}`;
  if (entry.expiresAt !== null && entry.nextMode !== null && entry.nextMode !== 'normal') {
    return `${head} until ${formatDiscordTimestamp(entry.expiresAt, 'R')}, then ${SESSION_MODE_LABELS[entry.nextMode]}`;
  }
  return `${head} · ends ${formatEnds(entry.expiresAt)}`;
}

export interface ModeStatusReplyInput {
  sessions: readonly { entry: SessionModeEntry; characterName: string | null }[];
  /** Present when a specific character was queried and the gateway reported an effective mode. */
  queriedCharacter?: { name: string; effectiveMode: SessionMode };
  /** Optional final line (used by the repointed `/memory fresh|incognito status`). */
  trailingNote?: string;
}

/** Build the status reply for `/memory mode status` (and repointed status subcommands). */
export function formatModeStatusReply(input: ModeStatusReplyInput): string {
  const lines: string[] = [];

  if (input.sessions.length === 0) {
    lines.push('No mode is on. Characters remember you and your chats as usual.');
  } else {
    if (input.queriedCharacter !== undefined) {
      const { name, effectiveMode } = input.queriedCharacter;
      lines.push(
        `${MODE_EMOJI[effectiveMode]} **${SESSION_MODE_LABELS[effectiveMode]}** applies to ${escapeMarkdown(name)}.`
      );
    }
    for (const { entry, characterName } of input.sessions) {
      lines.push(formatStatusLine(entry, characterName));
    }
  }

  if (input.trailingNote !== undefined && input.trailingNote.length > 0) {
    lines.push(input.trailingNote);
  }

  return lines.join('\n');
}

/** Build the repointed `/memory incognito enable` reply. */
export function formatOldIncognitoEnableReply(input: ModeSetReplyInput): string {
  const character = formatCharacter(input.characterName);
  return [
    formatModeSetReply(input),
    `**Incognito changed:** it now also starts from a blank slate. To let ${character} keep using what it remembers, choose ${SESSION_MODE_LABELS.offRecord}.`,
    OLD_COMMAND_POINTER,
  ].join('\n');
}

/** Build the repointed `/memory incognito disable` reply. */
export function formatOldIncognitoDisableReply(input: ModeSetReplyInput): string {
  return [formatModeSetReply(input), OLD_COMMAND_POINTER].join('\n');
}

/** Build the repointed `/memory fresh enable` reply from the post-write mode read. */
export function formatOldFreshEnableReply(input: ModeSetReplyInput): string {
  const parts = [formatModeSetReply(input)];
  if (input.effectiveMode === 'incognito') {
    parts.push('You were already off the record, so nothing from this chat is kept either.');
  }
  parts.push(OLD_COMMAND_POINTER);
  return parts.join('\n');
}

/** Fallback when `/memory fresh enable` succeeded but the post-write status read failed. */
export function formatOldFreshEnableFallbackReply(characterName: string | null): string {
  const character = formatCharacter(characterName);
  return [
    `${MODE_EMOJI.fresh} **Fresh mode was turned on for ${character}.**`,
    'Use `/memory mode status` to see which mode is active.',
    OLD_COMMAND_POINTER,
  ].join('\n');
}

/** Build the repointed `/memory fresh disable` reply from the post-write mode read. */
export function formatOldFreshDisableReply(input: ModeSetReplyInput): string {
  const parts = [formatModeSetReply(input)];
  if (input.effectiveMode === 'offRecord' || input.effectiveMode === 'incognito') {
    parts.push('This chat is still not kept.');
  }
  parts.push(OLD_COMMAND_POINTER);
  return parts.join('\n');
}

/** Fallback when `/memory fresh disable` succeeded but the post-write status read failed. */
export function formatOldFreshDisableFallbackReply(characterName: string | null): string {
  const character = formatCharacter(characterName);
  return [
    `${MODE_EMOJI.fresh} **Fresh mode was turned off for ${character}.**`,
    'Use `/memory mode status` to see which mode is active.',
    OLD_COMMAND_POINTER,
  ].join('\n');
}
