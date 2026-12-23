/**
 * Grandfathered hand-rolled customId parses in bot-client source — the
 * shrink-only budget behind `@tzurot/no-raw-custom-id-split`.
 *
 * Contract:
 *   - An entry permits a bot-client source file at most that many `.split`
 *     calls on a customId receiver chain or on the customId delimiter
 *     constant. At or under budget: silent. Over: every violation in the file
 *     reports.
 *   - SHRINK-ONLY: budgets go down as customId surfaces move onto
 *     `defineCustomIdFamily` (utils/customIdFamily.ts) and its parse/is
 *     helpers. Raising a budget — or adding an entry — means a new hand-rolled
 *     parse; declare a family instead. The colocated test pins the total so
 *     growth fails loudly. A same-file swap at budget (one site removed,
 *     another added) is not caught: shrink-only bounds the count, it does not
 *     mean no new raw splits.
 *   - The factory file itself is exempt in the rule (it is the sanctioned
 *     parser) and never appears here: a budget on it would shrink-pressure the
 *     one site that should stay.
 *   - Paths are repo-relative with forward slashes; the rule suffix-matches
 *     them against the linted file's normalized path (cwd-independent).
 *
 * Seeded from the rule's own measurement at adoption time, never a grep.
 */

export const CUSTOM_ID_SPLIT_ALLOWLIST: Readonly<Record<string, number>> = {
  'services/bot-client/src/commands/character/aliasBrowse.ts': 1,
  'services/bot-client/src/commands/deny/browse.ts': 1,
  'services/bot-client/src/commands/inspect/customIds.ts': 2,
  'services/bot-client/src/commands/memory/detail.ts': 1,
  'services/bot-client/src/commands/memory/factsDetail.ts': 1,
  'services/bot-client/src/utils/customIds.ts': 3,
  'services/bot-client/src/utils/dashboard/settings/types.ts': 1,
  'services/bot-client/src/utils/dashboard/types.ts': 1,
  'services/bot-client/src/utils/overrideBrowse.ts': 2,
};

/** Total grandfathered splits — the shrink-only ceiling pinned by the test. */
export function customIdSplitBudgetTotal(): number {
  return Object.values(CUSTOM_ID_SPLIT_ALLOWLIST).reduce((sum, n) => sum + n, 0);
}
