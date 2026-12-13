/**
 * Grandfathered raw entity-register glyphs in bot-client source — the
 * shrink-only budget behind `@tzurot/no-raw-entity-glyphs`.
 *
 * Contract:
 *   - An entry permits a bot-client source file at most that many string /
 *     template literals carrying an entity-register glyph (the values of
 *     `ENTITY_EMOJI`, uxVocabulary). At or under budget: silent. Over: every
 *     violation in the file reports.
 *   - SHRINK-ONLY: budgets go down as titles/labels compose through
 *     `entityTitle()`/`ENTITY_EMOJI`, or as register collisions (a glyph
 *     reused for another meaning) are resolved. Raising a budget — or adding
 *     an entry — means a new raw glyph; compose through the registry instead.
 *     The colocated test pins the total so growth fails loudly.
 *     A same-file swap at budget (one site removed, another added) is not
 *     caught: shrink-only bounds the count, it does not mean no new raw glyphs.
 *   - Paths are repo-relative with forward slashes; the rule suffix-matches
 *     them against the linted file's normalized path (cwd-independent).
 *
 * Seeded from the rule's own measurement at adoption time, never a grep.
 */

export const ENTITY_GLYPH_ALLOWLIST: Readonly<Record<string, number>> = {
  'services/bot-client/src/commands/channel/deactivate.ts': 1,
  'services/bot-client/src/commands/channel/listTypes.ts': 1,
  'services/bot-client/src/commands/channel/settings.ts': 1,
  'services/bot-client/src/commands/character/config.ts': 2,
  'services/bot-client/src/commands/character/dashboardActions.ts': 1,
  'services/bot-client/src/commands/character/overrides.ts': 1,
  'services/bot-client/src/commands/character/sections.ts': 3,
  'services/bot-client/src/commands/character/settings.ts': 1,
  'services/bot-client/src/commands/character/tagsRendering.ts': 1,
  'services/bot-client/src/commands/character/viewPages.ts': 4,
  'services/bot-client/src/commands/character/viewTypes.ts': 2,
  'services/bot-client/src/commands/character/viewV2.ts': 2,
  'services/bot-client/src/commands/deny/detailTypes.ts': 2,
  'services/bot-client/src/commands/inspect/components.ts': 2,
  'services/bot-client/src/commands/inspect/embed.ts': 2,
  'services/bot-client/src/commands/inspect/views.ts': 1,
  'services/bot-client/src/commands/memory/detail.ts': 1,
  'services/bot-client/src/commands/persona/config.ts': 1,
  'services/bot-client/src/commands/persona/view.ts': 1,
  'services/bot-client/src/commands/preset/config.ts': 2,
  'services/bot-client/src/commands/preset/presetSections.ts': 2,
  'services/bot-client/src/commands/settings/defaults/edit.ts': 1,
  'services/bot-client/src/commands/shapes/detail.ts': 1,
  'services/bot-client/src/commands/shapes/status.ts': 1,
  'services/bot-client/src/commands/voice/stt/set.ts': 1,
  'services/bot-client/src/commands/voice/view.ts': 1,
  'services/bot-client/src/processors/PersonalityTriggerProcessor.ts': 1,
  'services/bot-client/src/services/character/slashChatGates.ts': 1,
  'services/bot-client/src/utils/dashboard/settings/settingsConfig.ts': 7,
  'services/bot-client/src/utils/dashboard/settings/systemSettingsConfig.ts': 5,
  'services/bot-client/src/ux/render/render.ts': 1,
};

/** Total grandfathered literals — the shrink-only ceiling pinned by the test. */
export function entityGlyphBudgetTotal(): number {
  return Object.values(ENTITY_GLYPH_ALLOWLIST).reduce((sum, n) => sum + n, 0);
}
