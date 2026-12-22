/**
 * System-settings registry entries for the `operations`, `memory-archive`,
 * and `recent-days` groups — split out of `systemSettingsRegistry.ts` purely
 * to stay under the `max-lines` limit as the registry grew past it. NOT a
 * re-export module: the entries here are spread directly into
 * `SYSTEM_SETTINGS_REGISTRY`, so this file is one more piece of that single
 * object, just declared separately.
 */

import type { SystemSettings } from './systemSettings.js';
// From the shared types module, NOT from systemSettingsRegistry.ts — that
// module imports this one's value export back, so importing from it here
// (even type-only) would be a real dependency-cruiser-flagged cycle.
import {
  SEED_SOURCE_NEW,
  type OperationsRegistryKey,
  type SystemSettingMeta,
  type SystemSettingGroup,
} from './systemSettingsRegistryTypes.js';

const GROUP_OPERATIONS: SystemSettingGroup = 'operations';
const GROUP_MEMORY_ARCHIVE: SystemSettingGroup = 'memory-archive';
const GROUP_RECENT_DAYS: SystemSettingGroup = 'recent-days';

export const SYSTEM_SETTINGS_REGISTRY_OPERATIONS: {
  readonly [K in OperationsRegistryKey]: SystemSettingMeta<K>;
} = {
  archiveSplitRenderPersonalities: {
    key: 'archiveSplitRenderPersonalities',
    label: 'Characters with condensed memories',
    description:
      'These characters see their own side of older memories as short summaries, next to what the person said. Empty means nobody.',
    // GROUP_MEMORY_ARCHIVE, not GROUP_OPERATIONS/GROUP_EXTRACTION: the
    // memory-archive group holds this render switch beside the summarizer's
    // own switches — a rendering-shape and a write-path knob that both govern
    // the same feature, rather than splitting them across unrelated pages.
    group: GROUP_MEMORY_ARCHIVE,
    control: 'list',
    liveness: 'live',
    fallback: [] as SystemSettings['archiveSplitRenderPersonalities'],
    seedSource: SEED_SOURCE_NEW,
  },
  archiveSummaryEnqueueEnabled: {
    key: 'archiveSummaryEnqueueEnabled',
    label: 'Queue memories for summaries',
    description: 'Puts new memories in line to be summarized. Off means new ones are never queued.',
    group: GROUP_MEMORY_ARCHIVE,
    control: 'boolean',
    liveness: 'live',
    fallback: false,
    seedSource: SEED_SOURCE_NEW,
  },
  archiveSummaryModelEnabled: {
    key: 'archiveSummaryModelEnabled',
    label: 'Write memory summaries',
    description: 'Writes the queued summaries, which uses the model. Off keeps them waiting.',
    group: GROUP_MEMORY_ARCHIVE,
    control: 'boolean',
    liveness: 'live',
    fallback: false,
    seedSource: SEED_SOURCE_NEW,
  },
  archiveSummaryDailyCap: {
    key: 'archiveSummaryDailyCap',
    label: 'Memory summaries per day',
    description:
      'For all characters together, per UTC day. Above it, the rest wait and try again an hour later.',
    group: GROUP_MEMORY_ARCHIVE,
    control: 'integer',
    liveness: 'live',
    fallback: 2000,
    seedSource: SEED_SOURCE_NEW,
    min: 1,
    max: 100000,
  },
  archivePromotionEnabled: {
    key: 'archivePromotionEnabled',
    label: 'Turn on condensed memories automatically',
    description:
      'Adds a character to the condensed-memories and recent-days lists once enough of its memories have summaries. Off stops adding; both lists stay as they are.',
    group: GROUP_MEMORY_ARCHIVE,
    control: 'boolean',
    liveness: 'live',
    // Defaults ON: promotion is the designed steady state for the archive
    // rollout, and the opt-out list is the per-character escape hatch.
    fallback: true,
    seedSource: SEED_SOURCE_NEW,
  },
  archivePromotionOptOutPersonalities: {
    key: 'archivePromotionOptOutPersonalities',
    label: 'Never turn on automatically',
    description:
      'Characters the bot must not add to those lists by itself. Empty means any character can be added.',
    group: GROUP_MEMORY_ARCHIVE,
    control: 'list',
    liveness: 'live',
    fallback: [] as SystemSettings['archivePromotionOptOutPersonalities'],
    seedSource: SEED_SOURCE_NEW,
  },
  nightlySyncEnabled: {
    key: 'nightlySyncEnabled',
    label: 'Nightly copy between dev and prod',
    description: 'Only the prod bot runs it.',
    group: GROUP_OPERATIONS,
    control: 'boolean',
    liveness: 'live',
    // Defaults ON: the scheduled sync is the mechanism that keeps dev usable as
    // a rehearsal of prod, and it is silent when nothing moved. The switch
    // exists to park it during a migration soak, not because the steady state
    // is risky.
    fallback: true,
    // No predecessor: this setting is new, not migrated from an env var.
    seedSource: SEED_SOURCE_NEW,
  },
  nightlySyncHourUtc: {
    key: 'nightlySyncHourUtc',
    label: 'Nightly copy: hour (UTC)',
    description: '7 is 3am US Eastern in summer, 2am in winter.',
    group: GROUP_OPERATIONS,
    control: 'integer',
    liveness: 'live',
    fallback: 7,
    // No predecessor: this setting is new, not migrated from an env var.
    seedSource: SEED_SOURCE_NEW,
    min: 0,
    max: 23,
  },
  realMessagesEnabled: {
    key: 'realMessagesEnabled',
    label: 'Send chat as separate messages',
    description:
      'Sends the conversation to the model as real messages instead of one block of text.',
    group: GROUP_OPERATIONS,
    control: 'boolean',
    liveness: 'live',
    // Defaults OFF: this is a staged rollout switch for a structural prompt
    // change (§9c of the prompt-assembly design) — flip explicitly, never by
    // a lost DB row silently changing what every persona's prompt looks like.
    fallback: false,
    // No predecessor: this setting is new, not migrated from an env var.
    seedSource: SEED_SOURCE_NEW,
  },
  headerSpoofNeutralizeEnabled: {
    key: 'headerSpoofNeutralizeEnabled',
    label: 'Block faked speaker names',
    description:
      'Stops someone from writing a line that looks like another speaker. Works only while "Send chat as separate messages" is on. It changes only what people write; cleaning up the character\'s own replies depends on that other setting alone.',
    group: GROUP_OPERATIONS,
    control: 'boolean',
    liveness: 'live',
    // Defaults ON, unlike the rollout switch it rides: this is a hardening
    // measure with no staged-rollout semantics, and a lost DB row must not
    // silently reopen the spoof path on a flag-on deployment. The empirical
    // exit is an owner flip when false-positive volume outweighs the
    // invariant, not a dark default.
    fallback: true,
    // No predecessor: this setting is new, not migrated from an env var.
    seedSource: SEED_SOURCE_NEW,
  },
  recentDaysDigestEnabled: {
    key: 'recentDaysDigestEnabled',
    label: 'Recent-days recaps',
    description:
      'Gives the characters listed below a short recap of their last few days. Off stops new recaps and hides the saved ones.',
    group: GROUP_RECENT_DAYS,
    control: 'boolean',
    liveness: 'live',
    fallback: false,
    // No predecessor: this setting is new, not migrated from an env var.
    seedSource: SEED_SOURCE_NEW,
  },
  recentDaysDigestPersonalities: {
    key: 'recentDaysDigestPersonalities',
    label: 'Characters with a recent-days recap',
    description: 'Only these characters get a recap and see it. Empty means nobody.',
    group: GROUP_RECENT_DAYS,
    control: 'list',
    liveness: 'live',
    fallback: [] as SystemSettings['recentDaysDigestPersonalities'],
    // No predecessor: this setting is new, not migrated from an env var.
    seedSource: SEED_SOURCE_NEW,
  },
  characterMemorySwitches: {
    key: 'characterMemorySwitches',
    label: 'Memory switches per character',
    description: 'Explicit condensed-memories and recent-days choices for single characters.',
    group: GROUP_MEMORY_ARCHIVE,
    control: 'internal',
    liveness: 'live',
    fallback: {},
    seedSource: SEED_SOURCE_NEW,
  },
};
