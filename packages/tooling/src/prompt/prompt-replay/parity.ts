/**
 * Exact-vs-rebuilt prompt parity comparison and dev DB sync exclusions disclosure.
 *
 * Compares an exact logged `SampleFile` (`prompt:replay save`) against a rebuilt
 * `SampleFile` (`prompt:replay rebuild --from-sample`) down to per-section byte
 * equality while emitting ZERO prompt text or conversation snippets.
 */

import type { ReplayMessage, ReplaySection, SampleFile, SavedTurn } from './types.js';

export interface DevSyncExclusion {
  surface: string;
  synced: boolean;
  impact: string;
}

/**
 * Verified dev DB sync exclusions from `syncTables.ts` plus ephemeral Discord
 * turn-time surfaces, paired with a positive note for `personalities.roster_blurb`.
 */
export const DEV_SYNC_EXCLUSIONS: readonly DevSyncExclusion[] = [
  {
    surface: 'persona_personality_digests',
    synced: false,
    impact:
      'Excluded from prod→dev sync (EXCLUDED_TABLES); <recent_days> digest content is env-local to dev.',
  },
  {
    surface: 'user_persona_history_configs.last_context_reset (+ previous_context_reset)',
    synced: false,
    impact:
      'Excluded from prod→dev sync (excludeColumns); context-reset epochs are env-local to dev.',
  },
  {
    surface: 'admin_settings',
    synced: false,
    impact:
      'Excluded from prod→dev sync (EXCLUDED_TABLES); runtime flags (rosterBlurbEnabled, recentDaysDigestEnabled, recentDaysDigestForEveryone, recentDaysDigestPersonalities, characterMemorySwitches, realMessagesEnabled, headerSpoofNeutralizeEnabled) are env-local to dev.',
  },
  {
    surface: 'user_guild_infos',
    synced: false,
    impact:
      'Excluded from prod→dev sync (EXCLUDED_TABLES); fallback <guild_info> for off-window participants is env-local to dev.',
  },
  {
    surface: 'personality_default_configs',
    synced: false,
    impact:
      'Excluded from prod→dev sync (EXCLUDED_TABLES); character-level LLM fallback presets are env-local to dev.',
  },
  {
    surface: 'ephemeral Discord turn-time state',
    synced: false,
    impact:
      'Not stored in Postgres (environment / knownChannelEnvironments, live participantGuildInfo, cross-channel history, unpersisted extended-context messages); even with production’s history-budget formula, history selection can still differ slightly when these inputs or env-local last_context_reset differ from production.',
  },
  {
    surface: 'personalities.roster_blurb',
    synced: true,
    impact:
      'IS synced prod→dev (part of synced personalities table); sibling character blurbs mirror production when enabled.',
  },
] as const;

export type SectionDeltaStatus = 'identical' | 'changed' | 'added' | 'removed';

export interface SectionDelta {
  id: string;
  tier: ReplaySection['tier'];
  status: SectionDeltaStatus;
  exactChars: number;
  rebuiltChars: number;
  charsDelta: number;
}

export interface TurnParityDelta {
  turnId: string;
  requestId: string;
  exactMessageCount: number;
  rebuiltMessageCount: number;
  messageCountDelta: number;
  exactTotalChars: number;
  rebuiltTotalChars: number;
  totalCharsDelta: number;
  exactMatch: boolean;
  roleSequenceMatch: boolean;
  systemExactMatch: boolean;
  sectionDeltas: SectionDelta[];
}

export interface SectionSummaryEntry {
  id: string;
  identical: number;
  changed: number;
  added: number;
  removed: number;
  totalCharsDelta: number;
}

export interface SampleParityReport {
  matchedTurns: number;
  exactOnlyCount: number;
  rebuiltOnlyCount: number;
  exactMatchCount: number;
  systemExactMatchCount: number;
  messageCountMismatchCount: number;
  sectionSummary: SectionSummaryEntry[];
  turns: TurnParityDelta[];
  disclosedExclusions: readonly DevSyncExclusion[];
}

function messagesChars(messages: ReplayMessage[]): number {
  return messages.reduce((sum, message) => sum + message.content.length, 0);
}

function systemContent(messages: ReplayMessage[]): string {
  return messages.find(message => message.role === 'system')?.content ?? '';
}

function sliceSection(systemText: string, section: ReplaySection): string {
  return systemText.slice(section.offset, section.offset + section.chars);
}

function buildSectionDeltas(
  exactSystem: string,
  exactSections: ReplaySection[],
  rebuiltSystem: string,
  rebuiltSections: ReplaySection[]
): SectionDelta[] {
  const exactById = new Map(exactSections.map(section => [section.id, section]));
  const rebuiltById = new Map(rebuiltSections.map(section => [section.id, section]));
  const orderedIds: string[] = [];
  for (const section of exactSections) {
    if (!orderedIds.includes(section.id)) orderedIds.push(section.id);
  }
  for (const section of rebuiltSections) {
    if (!orderedIds.includes(section.id)) orderedIds.push(section.id);
  }

  return orderedIds.flatMap((id): SectionDelta[] => {
    const exactSec = exactById.get(id);
    const rebuiltSec = rebuiltById.get(id);
    if (exactSec !== undefined && rebuiltSec === undefined) {
      return [
        {
          id,
          tier: exactSec.tier,
          status: 'removed',
          exactChars: exactSec.chars,
          rebuiltChars: 0,
          charsDelta: -exactSec.chars,
        },
      ];
    }
    if (exactSec === undefined && rebuiltSec !== undefined) {
      return [
        {
          id,
          tier: rebuiltSec.tier,
          status: 'added',
          exactChars: 0,
          rebuiltChars: rebuiltSec.chars,
          charsDelta: rebuiltSec.chars,
        },
      ];
    }
    if (exactSec === undefined || rebuiltSec === undefined) {
      return [];
    }
    const exactSlice = sliceSection(exactSystem, exactSec);
    const rebuiltSlice = sliceSection(rebuiltSystem, rebuiltSec);
    return [
      {
        id,
        tier: rebuiltSec.tier,
        status: exactSlice === rebuiltSlice ? 'identical' : 'changed',
        exactChars: exactSec.chars,
        rebuiltChars: rebuiltSec.chars,
        charsDelta: rebuiltSec.chars - exactSec.chars,
      },
    ];
  });
}

/**
 * Compare one exact logged turn against its rebuilt counterpart. Returns ONLY
 * ids, tiers, counts, char lengths, and booleans — never prompt text.
 */
export function compareTurnPrompts(exact: SavedTurn, rebuilt: SavedTurn): TurnParityDelta {
  const exactMessages = exact.data.assembledPrompt?.messages ?? [];
  const rebuiltMessages = rebuilt.data.assembledPrompt?.messages ?? [];
  const exactTotalChars = messagesChars(exactMessages);
  const rebuiltTotalChars = messagesChars(rebuiltMessages);
  const roleSequenceMatch =
    exactMessages.length === rebuiltMessages.length &&
    exactMessages.every((message, idx) => message.role === rebuiltMessages[idx]?.role);
  const exactMatch =
    roleSequenceMatch &&
    exactMessages.every((message, idx) => message.content === rebuiltMessages[idx]?.content);

  const exactSystem = systemContent(exactMessages);
  const rebuiltSystem = systemContent(rebuiltMessages);
  const systemExactMatch = exactSystem === rebuiltSystem;

  const sectionDeltas = buildSectionDeltas(
    exactSystem,
    exact.data.assembledPrompt?.systemPromptSections ?? [],
    rebuiltSystem,
    rebuilt.data.assembledPrompt?.systemPromptSections ?? []
  );

  return {
    turnId: exact.id,
    requestId: exact.requestId,
    exactMessageCount: exactMessages.length,
    rebuiltMessageCount: rebuiltMessages.length,
    messageCountDelta: rebuiltMessages.length - exactMessages.length,
    exactTotalChars,
    rebuiltTotalChars,
    totalCharsDelta: rebuiltTotalChars - exactTotalChars,
    exactMatch,
    roleSequenceMatch,
    systemExactMatch,
    sectionDeltas,
  };
}

/**
 * Compare an exact `SampleFile` against a rebuilt `SampleFile`. Matches turns
 * by `id` (with `requestId` fallback) and aggregates per-section deltas.
 */
export function compareSamples(exact: SampleFile, rebuilt: SampleFile): SampleParityReport {
  const rebuiltById = new Map<string, SavedTurn>();
  const rebuiltByRequestId = new Map<string, SavedTurn>();
  for (const turn of rebuilt.turns) {
    rebuiltById.set(turn.id, turn);
    rebuiltByRequestId.set(turn.requestId, turn);
  }

  const matchedRebuilt = new Set<SavedTurn>();
  const turnDeltas: TurnParityDelta[] = [];
  let exactOnlyCount = 0;

  for (const exactTurn of exact.turns) {
    const candidate = rebuiltById.get(exactTurn.id) ?? rebuiltByRequestId.get(exactTurn.requestId);
    if (candidate === undefined || matchedRebuilt.has(candidate)) {
      exactOnlyCount += 1;
      continue;
    }
    matchedRebuilt.add(candidate);
    turnDeltas.push(compareTurnPrompts(exactTurn, candidate));
  }

  const rebuiltOnlyCount = rebuilt.turns.length - matchedRebuilt.size;
  const sectionMap = new Map<string, SectionSummaryEntry>();
  for (const delta of turnDeltas) {
    for (const sec of delta.sectionDeltas) {
      const entry = sectionMap.get(sec.id) ?? {
        id: sec.id,
        identical: 0,
        changed: 0,
        added: 0,
        removed: 0,
        totalCharsDelta: 0,
      };
      entry[sec.status] += 1;
      entry.totalCharsDelta += sec.charsDelta;
      sectionMap.set(sec.id, entry);
    }
  }

  return {
    matchedTurns: turnDeltas.length,
    exactOnlyCount,
    rebuiltOnlyCount,
    exactMatchCount: turnDeltas.filter(t => t.exactMatch).length,
    systemExactMatchCount: turnDeltas.filter(t => t.systemExactMatch).length,
    messageCountMismatchCount: turnDeltas.filter(t => t.messageCountDelta !== 0).length,
    sectionSummary: [...sectionMap.values()],
    turns: turnDeltas,
    disclosedExclusions: DEV_SYNC_EXCLUSIONS,
  };
}

/** Format a human-readable parity report + Dev DB Sync Exclusions Disclosure. */
export function formatParitySummary(report: SampleParityReport): string {
  const lines: string[] = [
    '=== Exact-vs-Rebuilt Prompt Parity ===',
    `Matched turns: ${report.matchedTurns} (exact-only: ${report.exactOnlyCount}, rebuilt-only: ${report.rebuiltOnlyCount})`,
    `Full prompt exact matches: ${report.exactMatchCount}/${report.matchedTurns}`,
    `System message exact matches: ${report.systemExactMatchCount}/${report.matchedTurns}`,
    `Message-count mismatches: ${report.messageCountMismatchCount}/${report.matchedTurns}`,
  ];

  if (report.sectionSummary.length > 0) {
    lines.push('', 'Per-section parity:');
    for (const sec of report.sectionSummary) {
      const sign = sec.totalCharsDelta > 0 ? '+' : '';
      lines.push(
        `  ${sec.id}: identical=${sec.identical} changed=${sec.changed} ` +
          `added=${sec.added} removed=${sec.removed} deltaChars=${sign}${sec.totalCharsDelta}`
      );
    }
  }

  lines.push('', 'Dev DB Sync Exclusions Disclosure:');
  for (const item of report.disclosedExclusions) {
    const tag = item.synced ? '[SYNCED]' : '[NOT SYNCED]';
    lines.push(`  ${tag} ${item.surface} — ${item.impact}`);
  }

  return lines.join('\n');
}
