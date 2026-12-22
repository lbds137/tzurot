/**
 * CLI/DB bridge script invoked by `packages/tooling`'s `prompt:replay rebuild`.
 *
 * Reconstructs owner-only `SampleFile`-shaped prompts from `conversation_history`
 * (or from an existing `--from-sample` exact sample) using either the working
 * tree's prompt assembly or a detached `--ref` worktree via `--ai-worker-root`.
 *
 * Output is LOCAL-ONLY (`0700` dir / `0600` file). Console output reports only
 * counts, newest turn age, enrichment summary, token estimate, and output path
 * — never message content or user/owner IDs.
 */

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createPrismaClient } from '@tzurot/common-types/services/prisma';
import { DB_POOL_DEFAULTS } from '@tzurot/common-types/services/poolConfig';
import {
  SystemSettingsService,
  registerSystemSettings,
} from '@tzurot/common-types/services/SystemSettingsService';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import type { ConversationContext } from '../services/ConversationalRAGTypes.js';
import type { SectionDescription } from '../services/prompt/sections.js';
import { fetchVoiceEnrichments, type VoiceEnrichmentStatus } from '../services/eval/voiceArms.js';
import {
  defaultPromptAssemblyModules,
  inferRealMessagesMode,
  loadPromptAssemblyModulesFromRoot,
  rebuildTurnPrompt,
  type PromptAssemblyModules,
  type RebuiltMessage,
} from '../services/eval/promptRebuild.js';
import {
  createPrismaRebuildQueryDeps,
  hasNonOwnerUserRow,
  hasNoTraceRow,
  toParticipantInfoMap,
  toStructuredHistoryEntry,
  type HistoryDbRow,
  type OwnerContext,
  type RebuildQueryDeps,
} from '../services/eval/promptRebuildQueries.js';

const DEFAULT_DAYS = 30;
const DEFAULT_HISTORY_LIMIT = 20;
const PRIOR_WINDOW_LIMIT = 200;
const FOLD_TURNS = 3;

export type RealMessagesArg = 'auto' | 'true' | 'false';

export interface RebuildScriptArgs {
  ownerDiscordId: string;
  outPath: string;
  env: 'local' | 'dev';
  fromSamplePath?: string;
  days: number;
  personalitySlugs?: string[];
  limit?: number;
  realMessages: RealMessagesArg;
  omitEnrichments: boolean;
  skipEmbeddings: boolean;
  aiWorkerRoot?: string;
  sourceRef: string;
  workspacePackagesCommit?: string;
}

export interface SampleTurnInput {
  id: string;
  requestId: string;
  createdAt: string;
  personalityId: string | null;
  channelId: string | null;
  guildId: string | null;
  model: string;
  provider: string;
  durationMs: number;
  data: {
    assembledPrompt?: {
      messages?: RebuiltMessage[];
      systemPromptSections?: SectionDescription[];
      totalTokenEstimate?: number;
    };
    llmConfig?: {
      model: string;
      provider: string;
      temperature?: number;
      topP?: number;
      topK?: number;
      maxTokens?: number;
      allParams?: Record<string, unknown>;
    };
    meta?: {
      requestId: string;
      personalityId?: string;
      personalityName?: string;
    };
    [key: string]: unknown;
  };
}

export interface SampleRebuildMetaShape {
  source: 'sample' | 'history';
  ref: string;
  workspacePackagesCommit?: string;
  skippedNoTriggerCount: number;
  droppedNonOwnerCount: number;
}

export interface SampleFileShape {
  savedAt: string;
  env: string;
  days: number;
  turns: SampleTurnInput[];
  rebuildMeta?: SampleRebuildMetaShape;
}

export interface RebuildExecutionSummary {
  rebuiltCount: number;
  skippedCount: number;
  skippedNoTriggerCount: number;
  droppedNonOwnerCount: number;
  droppedNoTraceCount: number;
  blurbsPopulatedCount: number;
  digestPopulatedCount: number;
  totalTokenEstimate: number;
  newestTurnAgeHours: number;
  outPath: string;
}

function parsePositiveInt(raw: string | undefined, flag: string): number {
  if (raw === undefined || !/^\d+$/.test(raw)) {
    throw new Error(`${flag} must be a positive integer, got: ${String(raw)}`);
  }
  const value = Number.parseInt(raw, 10);
  if (value < 1) {
    throw new Error(`${flag} must be at least 1, got: ${value}`);
  }
  return value;
}

function readNextValue(argv: string[], idx: number, flag: string): string {
  const next = argv[idx + 1];
  if (next === undefined || next.startsWith('--')) {
    throw new Error(`Missing value for ${flag}`);
  }
  return next;
}

interface ParsedArgsDraft {
  ownerDiscordId?: string;
  outPath?: string;
  envRaw: string;
  fromSamplePath?: string;
  days: number;
  personalitySlugs?: string[];
  limit?: number;
  realMessages: RealMessagesArg;
  omitEnrichments: boolean;
  skipEmbeddings: boolean;
  aiWorkerRoot?: string;
  sourceRef: string;
  workspacePackagesCommit?: string;
}

const VALUE_FLAG_SETTERS: Record<string, (draft: ParsedArgsDraft, value: string) => void> = {
  '--owner': (draft, value) => {
    draft.ownerDiscordId = value;
  },
  '--out': (draft, value) => {
    draft.outPath = value;
  },
  '--env': (draft, value) => {
    draft.envRaw = value;
  },
  '--from-sample': (draft, value) => {
    draft.fromSamplePath = value;
  },
  '--days': (draft, value) => {
    draft.days = parsePositiveInt(value, '--days');
  },
  '--personalities': (draft, value) => {
    draft.personalitySlugs = value
      .split(',')
      .map(slug => slug.trim())
      .filter(slug => slug.length > 0);
  },
  '--limit': (draft, value) => {
    draft.limit = parsePositiveInt(value, '--limit');
  },
  '--real-messages': (draft, value) => {
    if (value !== 'auto' && value !== 'true' && value !== 'false') {
      throw new Error(`--real-messages must be auto | true | false, got: ${value}`);
    }
    draft.realMessages = value;
  },
  '--ai-worker-root': (draft, value) => {
    draft.aiWorkerRoot = value;
  },
  '--source-ref': (draft, value) => {
    draft.sourceRef = value;
  },
  '--workspace-packages-commit': (draft, value) => {
    draft.workspacePackagesCommit = value;
  },
};

export function parseRebuildScriptArgs(argv: string[]): RebuildScriptArgs {
  const draft: ParsedArgsDraft = {
    envRaw: 'dev',
    days: DEFAULT_DAYS,
    realMessages: 'auto',
    omitEnrichments: false,
    skipEmbeddings: false,
    sourceRef: 'working-tree',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const valueSetter = VALUE_FLAG_SETTERS[arg];
    if (valueSetter !== undefined) {
      valueSetter(draft, readNextValue(argv, i, arg));
      i += 1;
    } else if (arg === '--omit-enrichments' || arg === '--no-enrichments') {
      draft.omitEnrichments = true;
    } else if (arg === '--skip-embeddings' || arg === '--no-embeddings') {
      draft.skipEmbeddings = true;
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }

  if (draft.ownerDiscordId === undefined || draft.ownerDiscordId.length === 0) {
    throw new Error('--owner is required');
  }
  if (draft.outPath === undefined || draft.outPath.length === 0) {
    throw new Error('--out is required');
  }
  if (draft.envRaw !== 'local' && draft.envRaw !== 'dev') {
    throw new Error(`--env must be local | dev, got: ${draft.envRaw}`);
  }

  return {
    ownerDiscordId: draft.ownerDiscordId,
    outPath: draft.outPath,
    env: draft.envRaw,
    fromSamplePath: draft.fromSamplePath,
    days: draft.days,
    personalitySlugs: draft.personalitySlugs,
    limit: draft.limit,
    realMessages: draft.realMessages,
    omitEnrichments: draft.omitEnrichments,
    skipEmbeddings: draft.skipEmbeddings,
    aiWorkerRoot: draft.aiWorkerRoot,
    sourceRef: draft.sourceRef,
    workspacePackagesCommit: draft.workspacePackagesCommit,
  };
}

interface BuildSingleTurnParams {
  args: RebuildScriptArgs;
  deps: RebuildQueryDeps;
  modules: PromptAssemblyModules;
  owner: OwnerContext;
  trigger: HistoryDbRow;
  priorRows: HistoryDbRow[];
  personality: LoadedPersonality;
  exactTurn?: SampleTurnInput;
}

async function buildSingleRebuiltTurn(
  params: BuildSingleTurnParams
): Promise<{ turn: SampleTurnInput; enrichmentStatus: VoiceEnrichmentStatus }> {
  const { args, deps, modules, owner, trigger, priorRows, personality, exactTurn } = params;
  const rawHistory = priorRows.map(toStructuredHistoryEntry);
  const turnDate =
    exactTurn !== undefined ? new Date(exactTurn.createdAt) : new Date(trigger.created_at);

  const personaIds = [trigger.persona_id, ...priorRows.map(row => row.persona_id)];
  const personaRows = await deps.fetchParticipantPersonas(personaIds);
  const participantPersonas = toParticipantInfoMap(personaRows, trigger.persona_id);

  const settings = deps.getRebuildSettings();

  const enrichments = await fetchVoiceEnrichments({
    dataSource: deps.dataSource,
    historyEntries: rawHistory,
    personality,
    personalitySlug: personality.slug,
    activePersonaId: trigger.persona_id,
    internalUserId: owner.internalUserId,
    now: turnDate,
    omitEnrichments: args.omitEnrichments,
    enrichmentGates: {
      rosterBlurbEnabled: settings.rosterBlurbEnabled,
      recentDaysDigestEnabled: settings.recentDaysDigestEnabled,
      recentDaysDigestPersonalities: settings.recentDaysDigestPersonalities,
    },
  });

  const builder = new modules.PromptBuilder();
  const fold = rawHistory
    .slice(-FOLD_TURNS)
    .map(entry => entry.content)
    .join('\n');
  const searchQuery = builder.buildSearchQuery(trigger.content, [], undefined, fold);
  const retrieved =
    !args.skipEmbeddings && deps.retrieveContextMemory !== undefined
      ? await deps.retrieveContextMemory({
          searchQuery,
          personaId: trigger.persona_id,
          personalityId: personality.id,
        })
      : { memories: [], facts: [] };

  const activePersonaName = trigger.persona_preferred_name ?? trigger.persona_name;
  const context: ConversationContext = {
    userId: owner.internalUserId,
    channelId: trigger.channel_id,
    serverId: trigger.guild_id ?? undefined,
    activePersonaId: trigger.persona_id,
    activePersonaName,
    discordUsername: owner.username,
    userTimezone: owner.timezone,
    rawConversationHistory: rawHistory,
    characterBlurbs: enrichments.characterBlurbs,
    recentDaysDigest: enrichments.recentDaysDigest,
  };

  const realMessagesEnabled =
    args.realMessages === 'true'
      ? true
      : args.realMessages === 'false'
        ? false
        : inferRealMessagesMode(
            exactTurn?.data.assembledPrompt?.messages,
            settings.realMessagesEnabled
          );

  const rebuilt = rebuildTurnPrompt(
    {
      personality,
      context,
      participantPersonas,
      rawHistory,
      relevantMemories: retrieved.memories,
      facts: retrieved.facts,
      userMessage: trigger.content,
      createdAt: turnDate,
      realMessagesEnabled,
      headerSpoofNeutralizeEnabled: settings.headerSpoofNeutralizeEnabled,
      enrichmentStatus: enrichments.status,
    },
    modules
  );

  const fallbackLlmConfig = {
    model: personality.model,
    provider: personality.provider,
    temperature: personality.temperature,
    topP: personality.topP,
    maxTokens: personality.maxTokens,
  };
  const llmConfig = exactTurn?.data.llmConfig ?? fallbackLlmConfig;
  const requestId = exactTurn?.requestId ?? `rebuilt-${trigger.id}`;

  const turn: SampleTurnInput = {
    id: exactTurn?.id ?? trigger.id,
    requestId,
    createdAt: turnDate.toISOString(),
    personalityId: exactTurn?.personalityId ?? personality.id,
    channelId: exactTurn?.channelId ?? trigger.channel_id,
    guildId: exactTurn?.guildId ?? trigger.guild_id,
    model: exactTurn?.model ?? llmConfig.model,
    provider: exactTurn?.provider ?? llmConfig.provider,
    durationMs: exactTurn?.durationMs ?? 0,
    data: {
      assembledPrompt: {
        messages: rebuilt.messages,
        systemPromptSections: rebuilt.systemPromptSections,
        totalTokenEstimate: rebuilt.totalTokenEstimate,
      },
      llmConfig,
      meta: {
        requestId,
        personalityId: personality.id,
        personalityName: personality.name,
      },
      rebuildMeta: {
        source: exactTurn !== undefined ? 'sample' : 'history',
        ref: args.sourceRef,
        ...(args.workspacePackagesCommit !== undefined
          ? { workspacePackagesCommit: args.workspacePackagesCommit }
          : {}),
        realMessagesEnabled: rebuilt.realMessagesEnabled,
        embeddingsUsed: !args.skipEmbeddings && deps.retrieveContextMemory !== undefined,
        enrichments: rebuilt.enrichmentStatus,
      },
    },
  };

  return { turn, enrichmentStatus: rebuilt.enrichmentStatus };
}

interface CollectResult {
  turns: SampleTurnInput[];
  enrichmentStatuses: VoiceEnrichmentStatus[];
  skippedCount: number;
  skippedNoTriggerCount: number;
  droppedNonOwnerCount: number;
  droppedNoTraceCount: number;
}

async function rebuildFromSample(
  args: RebuildScriptArgs,
  deps: RebuildQueryDeps,
  modules: PromptAssemblyModules,
  owner: OwnerContext,
  sample: SampleFileShape
): Promise<CollectResult> {
  const sourceTurns = args.limit === undefined ? sample.turns : sample.turns.slice(0, args.limit);
  const turns: SampleTurnInput[] = [];
  const enrichmentStatuses: VoiceEnrichmentStatus[] = [];
  let skippedCount = 0;
  let skippedNoTriggerCount = 0;
  let droppedNonOwnerCount = 0;
  let droppedNoTraceCount = 0;

  for (const exactTurn of sourceTurns) {
    if (exactTurn.personalityId === null || exactTurn.channelId === null) {
      skippedCount += 1;
      continue;
    }
    const trigger = await deps.fetchTriggerForSampleTurn({
      channelId: exactTurn.channelId,
      createdAt: new Date(exactTurn.createdAt),
      ownerPersonaIds: owner.ownerPersonaIds,
      personalityId: exactTurn.personalityId,
    });
    if (trigger === null) {
      skippedNoTriggerCount += 1;
      continue;
    }
    if (!owner.ownerPersonaIds.has(trigger.persona_id)) {
      droppedNonOwnerCount += 1;
      continue;
    }
    if (hasNoTraceRow([trigger])) {
      droppedNoTraceCount += 1;
      continue;
    }
    const priorRows = await deps.fetchPriorWindow({
      channelId: exactTurn.channelId,
      beforeCreatedAt: new Date(trigger.created_at),
      beforeId: trigger.id,
      limit: PRIOR_WINDOW_LIMIT,
    });
    if (hasNonOwnerUserRow(priorRows, owner.ownerPersonaIds)) {
      droppedNonOwnerCount += 1;
      continue;
    }
    if (hasNoTraceRow(priorRows)) {
      droppedNoTraceCount += 1;
      continue;
    }
    const personality = await deps.loadPersonality(exactTurn.personalityId);
    if (personality === null) {
      skippedCount += 1;
      continue;
    }
    const built = await buildSingleRebuiltTurn({
      args,
      deps,
      modules,
      owner,
      trigger,
      priorRows,
      personality,
      exactTurn,
    });
    turns.push(built.turn);
    enrichmentStatuses.push(built.enrichmentStatus);
  }

  return {
    turns,
    enrichmentStatuses,
    skippedCount,
    skippedNoTriggerCount,
    droppedNonOwnerCount,
    droppedNoTraceCount,
  };
}

async function rebuildFromHistory(
  args: RebuildScriptArgs,
  deps: RebuildQueryDeps,
  modules: PromptAssemblyModules,
  owner: OwnerContext
): Promise<CollectResult> {
  const targetLimit = args.limit ?? DEFAULT_HISTORY_LIMIT;
  const candidates = await deps.fetchHistoryCandidates({
    ownerPersonaIds: owner.ownerPersonaIds,
    days: args.days,
    personalitySlugs: args.personalitySlugs,
    limit: targetLimit,
  });

  const turns: SampleTurnInput[] = [];
  const enrichmentStatuses: VoiceEnrichmentStatus[] = [];
  let skippedCount = 0;
  let droppedNonOwnerCount = 0;
  let droppedNoTraceCount = 0;

  for (const trigger of candidates) {
    if (turns.length >= targetLimit) {
      break;
    }
    if (!owner.ownerPersonaIds.has(trigger.persona_id)) {
      droppedNonOwnerCount += 1;
      continue;
    }
    if (hasNoTraceRow([trigger])) {
      droppedNoTraceCount += 1;
      continue;
    }
    const priorRows = await deps.fetchPriorWindow({
      channelId: trigger.channel_id,
      beforeCreatedAt: new Date(trigger.created_at),
      beforeId: trigger.id,
      limit: PRIOR_WINDOW_LIMIT,
    });
    if (hasNonOwnerUserRow(priorRows, owner.ownerPersonaIds)) {
      droppedNonOwnerCount += 1;
      continue;
    }
    if (hasNoTraceRow(priorRows)) {
      droppedNoTraceCount += 1;
      continue;
    }
    const personality = await deps.loadPersonality(trigger.personality_id);
    if (personality === null) {
      skippedCount += 1;
      continue;
    }
    const built = await buildSingleRebuiltTurn({
      args,
      deps,
      modules,
      owner,
      trigger,
      priorRows,
      personality,
    });
    turns.push(built.turn);
    enrichmentStatuses.push(built.enrichmentStatus);
  }

  return {
    turns,
    enrichmentStatuses,
    skippedCount,
    skippedNoTriggerCount: 0,
    droppedNonOwnerCount,
    droppedNoTraceCount,
  };
}

export async function executeRebuildScript(
  args: RebuildScriptArgs,
  deps: RebuildQueryDeps,
  modules: PromptAssemblyModules = defaultPromptAssemblyModules(),
  now: Date = new Date()
): Promise<RebuildExecutionSummary> {
  const owner = await deps.resolveOwner(args.ownerDiscordId);
  const exactSample =
    args.fromSamplePath !== undefined
      ? (JSON.parse(readFileSync(args.fromSamplePath, 'utf-8')) as SampleFileShape)
      : undefined;

  const collected =
    exactSample !== undefined
      ? await rebuildFromSample(args, deps, modules, owner, exactSample)
      : await rebuildFromHistory(args, deps, modules, owner);

  const outputSample: SampleFileShape = {
    savedAt: now.toISOString(),
    env: args.env,
    days: exactSample?.days ?? args.days,
    turns: collected.turns,
    rebuildMeta: {
      source: exactSample !== undefined ? 'sample' : 'history',
      ref: args.sourceRef,
      ...(args.workspacePackagesCommit !== undefined
        ? { workspacePackagesCommit: args.workspacePackagesCommit }
        : {}),
      skippedNoTriggerCount: collected.skippedNoTriggerCount,
      droppedNonOwnerCount: collected.droppedNonOwnerCount,
    },
  };

  mkdirSync(dirname(args.outPath), { recursive: true, mode: 0o700 });
  chmodSync(dirname(args.outPath), 0o700);
  writeFileSync(args.outPath, `${JSON.stringify(outputSample, null, 2)}\n`, { mode: 0o600 });
  chmodSync(args.outPath, 0o600);

  const totalTokenEstimate = collected.turns.reduce(
    (sum, turn) => sum + (turn.data.assembledPrompt?.totalTokenEstimate ?? 0),
    0
  );
  const newestMs = collected.turns.reduce(
    (max, turn) => Math.max(max, new Date(turn.createdAt).getTime()),
    0
  );
  const newestTurnAgeHours =
    newestMs === 0 ? 0 : Math.max(0, (now.getTime() - newestMs) / 3_600_000);
  const blurbsPopulatedCount = collected.enrichmentStatuses.filter(
    s => s.characterBlurbs.status === 'included' && (s.characterBlurbs.count ?? 0) > 0
  ).length;
  const digestPopulatedCount = collected.enrichmentStatuses.filter(
    s => s.recentDaysDigest.status === 'included' && (s.recentDaysDigest.count ?? 0) > 0
  ).length;

  return {
    rebuiltCount: collected.turns.length,
    skippedCount: collected.skippedCount,
    skippedNoTriggerCount: collected.skippedNoTriggerCount,
    droppedNonOwnerCount: collected.droppedNonOwnerCount,
    droppedNoTraceCount: collected.droppedNoTraceCount,
    blurbsPopulatedCount,
    digestPopulatedCount,
    totalTokenEstimate,
    newestTurnAgeHours,
    outPath: args.outPath,
  };
}

export function formatRebuildConsoleSummary(summary: RebuildExecutionSummary): string[] {
  const lines = [
    `Rebuilt ${summary.rebuiltCount} turns → ${summary.outPath} (LOCAL-ONLY, gitignored, mode 600).`,
    `Newest rebuilt turn: ${summary.newestTurnAgeHours.toFixed(1)}h old · total token estimate ≈ ${summary.totalTokenEstimate}`,
    `Enrichments: characterBlurbs=${summary.blurbsPopulatedCount}/${summary.rebuiltCount} populated · recentDaysDigest=${summary.digestPopulatedCount}/${summary.rebuiltCount} populated`,
  ];
  if (
    summary.skippedCount > 0 ||
    summary.skippedNoTriggerCount > 0 ||
    summary.droppedNonOwnerCount > 0 ||
    summary.droppedNoTraceCount > 0
  ) {
    const parts = [
      `skipped=${summary.skippedCount}`,
      ...(summary.skippedNoTriggerCount > 0
        ? [`skippedNoTrigger=${summary.skippedNoTriggerCount}`]
        : []),
      `droppedNonOwnerWindows=${summary.droppedNonOwnerCount}`,
      ...(summary.droppedNoTraceCount > 0 ? [`droppedNoTrace=${summary.droppedNoTraceCount}`] : []),
    ];
    lines.push(`Filtered: ${parts.join(' · ')}`);
  }
  return lines;
}

async function main(): Promise<void> {
  const args = parseRebuildScriptArgs(process.argv.slice(2));
  const { prisma, dispose } = createPrismaClient({ max: DB_POOL_DEFAULTS.TRANSIENT_MAX });
  try {
    const systemSettings = new SystemSettingsService(prisma);
    await systemSettings.prime();
    registerSystemSettings(systemSettings);

    const modules =
      args.aiWorkerRoot !== undefined
        ? await loadPromptAssemblyModulesFromRoot(args.aiWorkerRoot)
        : defaultPromptAssemblyModules();
    const deps = await createPrismaRebuildQueryDeps(prisma, args.skipEmbeddings);
    const summary = await executeRebuildScript(args, deps, modules);
    for (const line of formatRebuildConsoleSummary(summary)) {
      console.log(line);
    }
  } finally {
    await dispose();
  }
}

const isEntry =
  process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isEntry) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
