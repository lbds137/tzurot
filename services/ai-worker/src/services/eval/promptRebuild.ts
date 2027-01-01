/**
 * Pure prompt-reconstruction engine for `prompt:replay rebuild`.
 *
 * Rebuilds a turn's assembled messages from hydrated DB/history inputs using
 * either the working tree's prompt-assembly modules or modules dynamically
 * loaded from a detached `--ref` worktree (`loadPromptAssemblyModulesFromRoot`).
 * Supports both real-message mode (`realMessagesEnabled: true`, multi-message)
 * and legacy single-container mode (`realMessagesEnabled: false`, 2 messages
 * with `<chat_log>` in the system prompt).
 */

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { BaseMessage } from '@langchain/core/messages';
import { AI_DEFAULTS, getZaiCodingPlanContextLength } from '@tzurot/common-types/constants/ai';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import {
  clampContextWindow,
  isUsableContextWindow,
} from '@tzurot/common-types/utils/contextWindowCap';
import type {
  ResponderIdentity,
  StructuredHistoryEntry,
} from '../../jobs/utils/conversationTypes.js';
import { contentToText } from '../../utils/baseMessageContent.js';
import { PromptBuilder } from '../PromptBuilder.js';
import { activeSpeakerPronouns } from '../ContentBudgetManager.js';
import { ContextWindowManager } from '../context/ContextWindowManager.js';
import {
  buildShippedHistoryMessages,
  computeHeaderIdTags,
} from '../context/shippedHistoryMessages.js';
import type { SectionDescription } from '../prompt/sections.js';
import type {
  ConversationContext,
  FactForPrompt,
  MemoryDocument,
  ParticipantInfo,
} from '../ConversationalRAGTypes.js';
import { describeEnrichmentStatus, type VoiceEnrichmentStatus } from './voiceArms.js';

export interface PromptAssemblyModules {
  PromptBuilder: typeof PromptBuilder;
  ContextWindowManager: typeof ContextWindowManager;
  computeHeaderIdTags: typeof computeHeaderIdTags;
  buildShippedHistoryMessages: typeof buildShippedHistoryMessages;
  activeSpeakerPronouns: typeof activeSpeakerPronouns;
}

export interface RebuiltMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface RebuildTurnInput {
  personality: LoadedPersonality;
  context: ConversationContext;
  participantPersonas: Map<string, ParticipantInfo>;
  rawHistory: StructuredHistoryEntry[];
  relevantMemories: MemoryDocument[];
  facts: FactForPrompt[];
  referencedMessagesFormatted?: string;
  userMessage: string;
  createdAt: Date;
  realMessagesEnabled: boolean;
  headerSpoofNeutralizeEnabled?: boolean;
  crossChannelXml?: string;
  historyBudgetTokens?: number;
  enrichmentStatus?: VoiceEnrichmentStatus;
}

export interface RebuiltTurnResult {
  messages: RebuiltMessage[];
  systemPromptSections: SectionDescription[];
  totalTokenEstimate: number;
  historyBudget: number;
  realMessagesEnabled: boolean;
  enrichmentStatus: VoiceEnrichmentStatus;
}

/**
 * Synchronously pin `globalThis.Date` (`new Date()`, `Date()`, `Date.now()`)
 * to `fixedDate` while forwarding parameterized `new Date(...args)`,
 * `Date.UTC`, and `Date.parse`. Always restores `globalThis.Date` in `finally`.
 */
export function withPinnedDate<T>(fixedDate: Date, fn: () => T): T {
  const RealDate = globalThis.Date;
  const fixedMs = fixedDate.getTime();
  const PinnedDate = new Proxy(RealDate, {
    construct(target, args: unknown[], newTarget): object {
      if (args.length === 0) {
        return Reflect.construct(target, [fixedMs], newTarget) as object;
      }
      return Reflect.construct(target, args, newTarget) as object;
    },
    apply() {
      return new RealDate(fixedMs).toString();
    },
    get(target, prop, receiver) {
      if (prop === 'now') {
        return () => fixedMs;
      }
      return Reflect.get(target, prop, receiver) as unknown;
    },
  });

  globalThis.Date = PinnedDate;
  try {
    return fn();
  } finally {
    globalThis.Date = RealDate;
  }
}

export function defaultPromptAssemblyModules(): PromptAssemblyModules {
  return {
    PromptBuilder,
    ContextWindowManager,
    computeHeaderIdTags,
    buildShippedHistoryMessages,
    activeSpeakerPronouns,
  };
}

/**
 * Dynamically load prompt-assembly modules from an external `services/ai-worker`
 * directory (used by `prompt:replay rebuild --ref`).
 */
export async function loadPromptAssemblyModulesFromRoot(
  aiWorkerRoot: string
): Promise<PromptAssemblyModules> {
  const servicesDir = join(aiWorkerRoot, 'src', 'services');
  const [promptBuilderMod, windowManagerMod, shippedHistoryMod, budgetManagerMod] =
    await Promise.all([
      import(pathToFileURL(join(servicesDir, 'PromptBuilder.ts')).href) as Promise<{
        PromptBuilder: typeof PromptBuilder;
      }>,
      import(
        pathToFileURL(join(servicesDir, 'context', 'ContextWindowManager.ts')).href
      ) as Promise<{
        ContextWindowManager: typeof ContextWindowManager;
      }>,
      import(
        pathToFileURL(join(servicesDir, 'context', 'shippedHistoryMessages.ts')).href
      ) as Promise<{
        computeHeaderIdTags: typeof computeHeaderIdTags;
        buildShippedHistoryMessages: typeof buildShippedHistoryMessages;
      }>,
      import(pathToFileURL(join(servicesDir, 'ContentBudgetManager.ts')).href) as Promise<{
        activeSpeakerPronouns: typeof activeSpeakerPronouns;
      }>,
    ]);

  return {
    PromptBuilder: promptBuilderMod.PromptBuilder,
    ContextWindowManager: windowManagerMod.ContextWindowManager,
    computeHeaderIdTags: shippedHistoryMod.computeHeaderIdTags,
    buildShippedHistoryMessages: shippedHistoryMod.buildShippedHistoryMessages,
    activeSpeakerPronouns: budgetManagerMod.activeSpeakerPronouns,
  };
}

function flattenBaseMessage(message: BaseMessage): RebuiltMessage {
  const type = message.getType();
  let role: RebuiltMessage['role'];
  if (type === 'system') {
    role = 'system';
  } else if (type === 'ai') {
    role = 'assistant';
  } else {
    role = 'user';
  }
  return { role, content: contentToText(message.content) };
}

/**
 * Infer `realMessagesEnabled` for a turn:
 * - >2 exact messages → `true` (real-message history turns)
 * - 2 exact messages with `<chat_log>` in the system message → `false`
 * - otherwise falls back to `settingDefault ?? false`
 */
export function inferRealMessagesMode(
  exactMessages?: { role: string; content: string }[],
  settingDefault?: boolean
): boolean {
  if (exactMessages !== undefined && exactMessages.length > 2) {
    return true;
  }
  if (exactMessages?.length === 2 && (exactMessages[0]?.content.includes('<chat_log>') ?? false)) {
    return false;
  }
  return settingDefault ?? false;
}

interface ComputeHistoryBudgetParams {
  builder: PromptBuilder;
  windowManager: ContextWindowManager;
  modules: PromptAssemblyModules;
  input: RebuildTurnInput;
  contextWithHistory: ConversationContext;
  responder: ResponderIdentity;
  render: {
    realMessagesEnabled: boolean;
    headerSpoofNeutralizeEnabled: boolean;
    headerIdTags: ReturnType<typeof computeHeaderIdTags>;
    timezone: string | undefined;
  };
}

/**
 * Compute the history-token budget for one rebuilt turn from the
 * personality's context window.
 *
 * Mirrors production's context-window clamp for z.ai-catalog models: the
 * configured window (or `AI_DEFAULTS.CONTEXT_WINDOW_TOKENS` when unusable) is
 * clamped with the same `clampContextWindow` against
 * `getZaiCodingPlanContextLength(model)` — the helper production's z.ai path
 * ends at (`contextWindowResolver.ts`). NOT mirrored: production's
 * OpenRouter-cache clamp for non-catalog models (`checkModelContextLength`),
 * a live Redis read whose cached values drift, so using it here would make
 * rebuilds nondeterministic — a non-catalog model keeps the configured window
 * as-is. Also NOT mirrored: a z.ai-catalog model reaching production through
 * an OpenRouter cache HIT — production clamps against OpenRouter's listed
 * length (`checkModelContextLength`, which differs slightly from the
 * catalog's), so such turns can diverge slightly; `historyBudgetTokens` is
 * the lever there too. `RebuildTurnInput.historyBudgetTokens` is the
 * compensating lever: a caller with a known clamped budget passes it and it
 * wins over the computed value.
 *
 * Pins: the z.ai-catalog mirror by `rebuildTurnPrompt > "collapses an
 * above-cap configured window to the z.ai catalog cap..."`; the override
 * precedence by `rebuildTurnPrompt > "lets an explicit historyBudgetTokens
 * override win..."`.
 */
function computeHistoryBudget(params: ComputeHistoryBudgetParams): number {
  const { builder, windowManager, modules, input, contextWithHistory, responder, render } = params;
  const rawContextWindow = input.personality.contextWindowTokens;
  const configured = isUsableContextWindow(rawContextWindow)
    ? rawContextWindow
    : AI_DEFAULTS.CONTEXT_WINDOW_TOKENS;
  const contextWindowTokens = clampContextWindow(
    configured,
    getZaiCodingPlanContextLength(input.personality.model)
  );

  const systemPromptBaseOnly = builder.buildSystemMessage({
    personality: input.personality,
    context: contextWithHistory,
    participantPersonas: input.participantPersonas,
    realMessagesEnabled: input.realMessagesEnabled,
  });
  const systemPromptBaseTokens = builder.countTokens(
    contentToText(systemPromptBaseOnly.message.content)
  );

  const preRetrievalVolatilePrefix = builder.buildVolatilePrefix({
    personality: input.personality,
    context: contextWithHistory,
    referencedMessagesFormatted: input.referencedMessagesFormatted,
  });
  const { message: preRetrievalHuman } = builder.buildHumanMessage(input.userMessage, [], {
    activePersonaName: contextWithHistory.activePersonaName,
    volatilePrefix: preRetrievalVolatilePrefix,
    activePersonaId: contextWithHistory.activePersonaId,
    activePersonaPronouns: modules.activeSpeakerPronouns(
      input.participantPersonas,
      contextWithHistory.activePersonaId
    ),
    discordUsername: contextWithHistory.discordUsername,
    personalityName: input.personality.name,
  });
  const currentMessageTokens = builder.countTokens(contentToText(preRetrievalHuman.content));

  const historyTokens = windowManager.countHistoryTokens(input.rawHistory, responder, render);
  const memoryReserve = windowManager.calculateMemoryBudget(
    contextWindowTokens,
    systemPromptBaseTokens,
    currentMessageTokens,
    historyTokens
  );
  return Math.max(
    0,
    contextWindowTokens - systemPromptBaseTokens - currentMessageTokens - memoryReserve
  );
}

interface AssemblePromptMessagesParams extends ComputeHistoryBudgetParams {
  selectedEntries: StructuredHistoryEntry[];
  serializedHistory: string;
  selectedCrossChannelXml: string;
}

function assemblePromptMessages(params: AssemblePromptMessagesParams): {
  rawMessages: BaseMessage[];
  sections: SectionDescription[];
} {
  const {
    builder,
    modules,
    input,
    contextWithHistory,
    render,
    selectedEntries,
    serializedHistory,
    selectedCrossChannelXml,
  } = params;
  const { message: systemMessage, sections } = builder.buildSystemMessage({
    personality: input.personality,
    context: contextWithHistory,
    participantPersonas: input.participantPersonas,
    serializedHistory: input.realMessagesEnabled ? '' : serializedHistory,
    realMessagesEnabled: input.realMessagesEnabled,
  });
  const volatilePrefix = builder.buildVolatilePrefix({
    personality: input.personality,
    context: contextWithHistory,
    referencedMessagesFormatted: input.referencedMessagesFormatted,
    facts: input.facts,
    relevantMemories: input.relevantMemories,
  });
  const { message: currentMessage } = builder.buildHumanMessage(input.userMessage, [], {
    activePersonaName: contextWithHistory.activePersonaName,
    volatilePrefix,
    activePersonaId: contextWithHistory.activePersonaId,
    activePersonaPronouns: modules.activeSpeakerPronouns(
      input.participantPersonas,
      contextWithHistory.activePersonaId
    ),
    discordUsername: contextWithHistory.discordUsername,
    personalityName: input.personality.name,
  });

  if (!input.realMessagesEnabled) {
    return { rawMessages: [systemMessage, currentMessage], sections };
  }

  const { historyMessages, crossChannelMessage } = modules.buildShippedHistoryMessages({
    selectedEntries,
    crossChannelXml: input.crossChannelXml ?? selectedCrossChannelXml,
    responderName: input.personality.name,
    responderPersonalityId: input.personality.id,
    realMessagesEnabled: true,
    headerSpoofNeutralizeEnabled: render.headerSpoofNeutralizeEnabled,
    headerIdTags: render.headerIdTags,
    telemetry: {
      channelId: contextWithHistory.channelId,
      requestId: contextWithHistory.requestId,
    },
    timezone: contextWithHistory.userTimezone,
  });
  return {
    rawMessages: [
      systemMessage,
      ...(crossChannelMessage !== undefined ? [crossChannelMessage] : []),
      ...historyMessages,
      currentMessage,
    ],
    sections,
  };
}

/**
 * Rebuild a turn's complete provider message array and section map from
 * hydrated inputs under a pinned turn clock.
 */
export function rebuildTurnPrompt(
  input: RebuildTurnInput,
  modules: PromptAssemblyModules = defaultPromptAssemblyModules()
): RebuiltTurnResult {
  const contextWithHistory: ConversationContext =
    input.context.rawConversationHistory !== undefined
      ? input.context
      : { ...input.context, rawConversationHistory: input.rawHistory };

  // Matches SYSTEM_SETTINGS_FALLBACKS.headerSpoofNeutralizeEnabled (default on).
  const headerSpoofNeutralizeEnabled = input.headerSpoofNeutralizeEnabled ?? true;

  const builder = new modules.PromptBuilder();
  const windowManager = new modules.ContextWindowManager();
  const responder: ResponderIdentity = {
    name: input.personality.name,
    id: input.personality.id,
  };

  const headerIdTags = modules.computeHeaderIdTags({
    participants: [...input.participantPersonas.values()],
    rawConversationHistory: contextWithHistory.rawConversationHistory,
    responderName: input.personality.name,
    responderPersonalityId: input.personality.id,
    realMessagesEnabled: input.realMessagesEnabled,
  });

  const render = {
    realMessagesEnabled: input.realMessagesEnabled,
    headerSpoofNeutralizeEnabled,
    headerIdTags,
    timezone: contextWithHistory.userTimezone,
  };

  const sharedParams: ComputeHistoryBudgetParams = {
    builder,
    windowManager,
    modules,
    input,
    contextWithHistory,
    responder,
    render,
  };

  const built = withPinnedDate(input.createdAt, () => {
    const historyBudget = input.historyBudgetTokens ?? computeHistoryBudget(sharedParams);
    const selected = windowManager.selectAndSerializeHistory(
      input.rawHistory,
      responder,
      historyBudget,
      {
        ...render,
        crossChannelGroups: contextWithHistory.crossChannelHistory,
        currentEnvironment: contextWithHistory.environment,
      }
    );
    const assembled = assemblePromptMessages({
      ...sharedParams,
      selectedEntries: selected.selectedEntries,
      serializedHistory: selected.serializedHistory,
      selectedCrossChannelXml: selected.crossChannelXml,
    });
    return { ...assembled, historyBudget };
  });

  const messages = built.rawMessages.map(flattenBaseMessage);
  const totalTokenEstimate = messages.reduce(
    (sum, message) => sum + builder.countTokens(message.content),
    0
  );
  const enrichmentStatus = input.enrichmentStatus ?? describeEnrichmentStatus(contextWithHistory);

  return {
    messages,
    systemPromptSections: built.sections,
    totalTokenEstimate,
    historyBudget: built.historyBudget,
    realMessagesEnabled: input.realMessagesEnabled,
    enrichmentStatus,
  };
}
