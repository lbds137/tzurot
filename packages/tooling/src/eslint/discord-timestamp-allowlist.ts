/**
 * Grandfathered hand-built Discord timestamps in bot-client source — the
 * shrink-only budget behind `@tzurot/no-raw-discord-timestamp`.
 *
 * Contract:
 *   - An entry permits a bot-client source file at most that many hand-built
 *     timestamps: a `<t:` template or string literal, or a call to the discord.js
 *     `time()` helper. At or under budget: silent. Over: every violation in the
 *     file reports.
 *   - SHRINK-ONLY: budgets go down as sites move onto
 *     `formatDiscordTimestamp(date, 'R' | 'D')` (common-types
 *     utils/dateFormatting.ts). Raising a budget — or adding an entry — means a
 *     new hand-built timestamp; use the formatter instead. The colocated test
 *     pins the total so growth fails loudly. A same-file swap at budget (one
 *     site removed, another added) is not caught: shrink-only bounds the count,
 *     it does not mean no new raw timestamps.
 *   - Paths are repo-relative with forward slashes; the rule suffix-matches
 *     them against the linted file's normalized path (cwd-independent).
 *
 * Seeded from the rule's own measurement at adoption time, never a grep.
 */

export const DISCORD_TIMESTAMP_ALLOWLIST: Readonly<Record<string, number>> = {
  'services/bot-client/src/commands/admin/servers.ts': 1,
  'services/bot-client/src/commands/inspect/browse.ts': 1,
  'services/bot-client/src/commands/settings/data/export.ts': 1,
  'services/bot-client/src/services/retentionNotice/noticeContent.ts': 1,
  'services/bot-client/src/utils/usageFormatter.ts': 2,
};

/** Total grandfathered timestamps — the shrink-only ceiling pinned by the test. */
export function discordTimestampBudgetTotal(): number {
  return Object.values(DISCORD_TIMESTAMP_ALLOWLIST).reduce((sum, n) => sum + n, 0);
}
