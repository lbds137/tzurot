/**
 * Grandfathered inline `•` separators in bot-client source — the shrink-only
 * budget behind `@tzurot/no-inline-bullet-separator`.
 *
 * Contract:
 *   - An entry permits a bot-client source file at most that many inline `•`
 *     separators (see the rule's docblock for what counts). At or under budget:
 *     silent. Over: every violation in the file reports.
 *   - SHRINK-ONLY: budgets go down as sites move onto the inline separator
 *     ` · ` (FOOTER_SEPARATOR in common-types constants/footerVocabulary.ts).
 *     Raising a budget — or adding an entry — means a new inline `•`; use ` · `
 *     instead. The colocated test pins the total so growth fails loudly. A
 *     same-file swap at budget (one site removed, another added) is not caught:
 *     shrink-only bounds the count, it does not mean no new inline separators.
 *   - Paths are repo-relative with forward slashes; the rule suffix-matches
 *     them against the linted file's normalized path (cwd-independent).
 *
 * Seeded from the rule's own measurement at adoption time, never a grep.
 */

export const INLINE_BULLET_ALLOWLIST: Readonly<Record<string, number>> = {
  'services/bot-client/src/commands/character/browseHelpers.ts': 1,
  'services/bot-client/src/commands/character/config.ts': 2,
  'services/bot-client/src/commands/character/sections.ts': 1,
  'services/bot-client/src/commands/character/viewPages.ts': 2,
  'services/bot-client/src/commands/character/viewV2.ts': 1,
  'services/bot-client/src/commands/deny/detailTypes.ts': 1,
  'services/bot-client/src/commands/persona/config.ts': 2,
  'services/bot-client/src/commands/persona/view.ts': 1,
  'services/bot-client/src/commands/preset/browse.ts': 1,
  'services/bot-client/src/commands/preset/config.ts': 2,
  'services/bot-client/src/utils/browse/footer.ts': 1,
  'services/bot-client/src/utils/usageFormatter.ts': 3,
};

/** Total grandfathered inline separators — the shrink-only ceiling pinned by the test. */
export function inlineBulletBudgetTotal(): number {
  return Object.values(INLINE_BULLET_ALLOWLIST).reduce((sum, n) => sum + n, 0);
}
