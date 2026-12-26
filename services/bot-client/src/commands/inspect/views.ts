/**
 * View builders for each diagnostic output format
 *
 * Each view returns either an ephemeral message payload or a file attachment.
 *
 * View builders take a {@link ViewContext} so they can redact character
 * internals (system prompt, memory previews) when the inspecting user does
 * not own the personality the diagnostic log was generated against. See
 * `viewContext.ts` for the ownership-resolution logic.
 *
 * The payload each builder receives has already been masked for the viewer
 * at the dispatch site (`maskHeaderIdTags.ts`'s `payloadForViewer`), so the
 * builders here don't need their own header-id-tag handling.
 */

import {
  type ActionRowBuilder,
  AttachmentBuilder,
  EmbedBuilder,
  MessageFlags,
  type MessageActionRowComponentBuilder,
} from 'discord.js';
import { DISCORD_COLORS } from '@tzurot/common-types/constants/discord';
import { ENTITY_EMOJI, UX_SENTINELS } from '@tzurot/common-types/constants/uxVocabulary';
import type {
  DiagnosticPayload,
  DiagnosticMemoryEntry,
} from '@tzurot/common-types/types/diagnostic';
import type { ViewContext } from './viewContext.js';
import { formatTurnModeLine, memoriesSkipped } from './turnModeLine.js';
import { escapeFenceBreaks } from '../../utils/fenceEscape.js';
import {
  DEFAULT_MEMORY_STATE,
  applyMemoryFilter,
  applySort,
  applyTopN,
  buildMemoryFilterButtons,
  type MemoryInspectorState,
} from './memoryInspectorState.js';

/** Return type for view builders — content string, file attachments, and optional component rows. */
export interface DebugViewResult {
  content?: string;
  /** Long-form TEXT rendered inline via chunked ephemeral replies (owner
   * decision: no file-download dance for readable content — files are for
   * structured data like JSON/XML only). The dispatcher hands this to
   * `sendChunkedReply`; `components` ride the first chunk. `maxChunks`
   * bounds the inline flood — past it the COMPLETE text arrives as a
   * text-file attachment tail instead of dozens of follow-ups. */
  chunkedText?: {
    text: string;
    continuedHeader: string;
    maxChunks?: number;
    overflowFilename?: string;
  };
  embeds?: EmbedBuilder[];
  files?: AttachmentBuilder[];
  flags?: MessageFlags;
  components?: ActionRowBuilder<MessageActionRowComponentBuilder>[];
}

/** Sentinel string used in JSON views to redact a system-prompt message body */
const REDACTED_SYSTEM_PROMPT = '[REDACTED — character card hidden for non-owner]';
/** Sentinel string used in JSON / Memory Inspector views to redact a memory preview */
const REDACTED_MEMORY_PREVIEW = '[REDACTED]';

// ---------------------------------------------------------------------------
// Full JSON
// ---------------------------------------------------------------------------

/**
 * Apply the Full JSON view's own non-owner redactions (whole system message,
 * section map, memory previews). Owner-only sections in the other messages are
 * already redacted upstream by `payloadForViewer`.
 */
function redactPayloadForNonOwner(payload: DiagnosticPayload): DiagnosticPayload {
  return {
    ...payload,
    assembledPrompt: {
      ...payload.assembledPrompt,
      // Per-section ids/sizes are a structural fingerprint of the character's
      // system prompt — stripped for the same reason the Cache view gates its
      // prefix map. `undefined` drops the key from the serialized JSON.
      systemPromptSections: undefined,
      messages: payload.assembledPrompt.messages.map(msg =>
        msg.role === 'system' ? { ...msg, content: REDACTED_SYSTEM_PROMPT } : msg
      ),
    },
    memoryRetrieval: {
      ...payload.memoryRetrieval,
      memoriesFound: payload.memoryRetrieval.memoriesFound.map(m => ({
        ...m,
        preview: REDACTED_MEMORY_PREVIEW,
      })),
    },
  };
}

/** Complete DiagnosticPayload as a .json file */
export function buildFullJsonView(
  payload: DiagnosticPayload,
  requestId: string,
  ctx: ViewContext
): DebugViewResult {
  const effectivePayload = ctx.canViewCharacter ? payload : redactPayloadForNonOwner(payload);
  const jsonContent = JSON.stringify(effectivePayload, null, 2);
  return {
    files: [
      new AttachmentBuilder(Buffer.from(jsonContent), {
        name: `debug-${requestId}.json`,
        description: 'Full LLM debug data for prompt analysis',
      }),
    ],
    flags: MessageFlags.Ephemeral,
  };
}

// ---------------------------------------------------------------------------
// Compact JSON
// ---------------------------------------------------------------------------

/**
 * JSON with system prompt content replaced by a length summary,
 * memory previews truncated, embeddings stripped. User/assistant messages intact.
 *
 * For non-owners, memory previews are also redacted (the system-prompt summary
 * is non-leaking so it stays as-is).
 */
export function buildCompactJsonView(
  payload: DiagnosticPayload,
  requestId: string,
  ctx: ViewContext
): DebugViewResult {
  const { assembledPrompt, ...rest } = payload;

  const compactMessages = assembledPrompt.messages.map(msg => {
    if (msg.role === 'system') {
      return {
        role: msg.role,
        content: `[system prompt: ${msg.content.length} chars]`,
      };
    }
    return { role: msg.role, content: msg.content };
  });

  const compactMemories = payload.memoryRetrieval.memoriesFound.map(m => ({
    ...m,
    preview: ctx.canViewCharacter
      ? m.preview.length > 100
        ? m.preview.substring(0, 100) + '...'
        : m.preview
      : REDACTED_MEMORY_PREVIEW,
  }));

  const compactPayload = {
    ...rest,
    memoryRetrieval: {
      ...payload.memoryRetrieval,
      memoriesFound: compactMemories,
    },
    assembledPrompt: {
      messages: compactMessages,
      totalTokenEstimate: assembledPrompt.totalTokenEstimate,
    },
  };

  const jsonContent = JSON.stringify(compactPayload, null, 2);
  return {
    files: [
      new AttachmentBuilder(Buffer.from(jsonContent), {
        name: `debug-compact-${requestId}.json`,
        description: 'Compact LLM debug data (system prompt summarized)',
      }),
    ],
    flags: MessageFlags.Ephemeral,
  };
}

// ---------------------------------------------------------------------------
// System Prompt (XML)
// ---------------------------------------------------------------------------

/** Extract and format the system prompt as XML */
export function buildSystemPromptView(
  payload: DiagnosticPayload,
  requestId: string,
  ctx: ViewContext
): DebugViewResult {
  if (!ctx.canViewCharacter) {
    // No `flags` field: editReply cannot change ephemeral state set on the
    // initial defer. The /inspect command defers ephemeral, so all view
    // results inherit that automatically.
    return {
      content:
        '🔒 **Character card hidden** — this character is owned by another user.\n\n' +
        'Numeric and timing diagnostics remain visible above.',
    };
  }

  const systemMessage = payload.assembledPrompt.messages.find(m => m.role === 'system');
  const xmlContent =
    systemMessage !== undefined
      ? `<SystemPrompt>\n${systemMessage.content}\n</SystemPrompt>`
      : '<SystemPrompt>\n  <!-- No system message found -->\n</SystemPrompt>';

  return {
    files: [
      new AttachmentBuilder(Buffer.from(xmlContent), {
        name: `system-prompt-${requestId}.xml`,
        description: 'Formatted system prompt for analysis',
      }),
    ],
    flags: MessageFlags.Ephemeral,
  };
}

// ---------------------------------------------------------------------------
// Reasoning
// ---------------------------------------------------------------------------

/**
 * Reasoning content, rendered inline and chunked across ephemeral messages.
 *
 * The standing owner decision is that reading text must never require a file
 * download. The `maxChunks` cap of 10 (~19k chars) covers every realistic
 * reasoning size, so the attachment overflow tail only fires on pathological
 * dumps — a 50k-char reasoning flood that would otherwise arrive as ~26
 * ephemeral messages.
 *
 * Reasoning content is shown to non-owners by design (per project decision —
 * model thinking is genuinely interesting and the user already saw the
 * response anyway; redacting reasoning would not actually close the system-
 * prompt leak path because prompt-injection attacks bypass it). The
 * `_ctx` parameter is kept on the signature for uniformity with the
 * other view builders.
 */
export function buildReasoningView(
  payload: DiagnosticPayload,
  _requestId: string,
  // intentionally unused — uniform VIEW_BUILDERS signature
  _ctx: ViewContext
): DebugViewResult {
  return buildReasoningTextView(payload.postProcessing.thinkingContent);
}

/**
 * Render a reasoning trace, whatever its source. Shared by the diagnostic-log
 * view above and the persisted-history fallback in `viewReasoning.ts` so both
 * tiers produce byte-identical output — the trace is the same text either way,
 * and a reader should not be able to tell which store answered.
 *
 * @param thinking The trace, or null/empty when none was captured.
 * @param emptyMessage Copy for the no-trace case; callers differ because
 *   "this request" (a diagnostic log) and "this message" (a history row) are
 *   not the same thing to a reader.
 *
 * The one transform applied is `escapeFenceBreaks` (zero-width spaces inside
 * ``` runs — visually intact), so an unbalanced fence in the trace can't leak
 * into the surrounding chunked-message formatting.
 */
export function buildReasoningTextView(
  thinking: string | null | undefined,
  emptyMessage = 'No reasoning content captured for this request.'
): DebugViewResult {
  if (thinking === null || thinking === undefined || thinking.length === 0) {
    return {
      content: emptyMessage,
      flags: MessageFlags.Ephemeral,
    };
  }

  return {
    chunkedText: {
      text: `## Reasoning\n\n${escapeFenceBreaks(thinking)}`,
      continuedHeader: '_(reasoning continued)_\n',
      // Outlier guard, not the normal reading path: realistic reasoning fits
      // inline well under this, and only a pathological dump trips the tail
      // (which then carries the COMPLETE text, self-contained).
      maxChunks: 10,
      overflowFilename: 'reasoning-full.txt',
    },
    flags: MessageFlags.Ephemeral,
  };
}

// ---------------------------------------------------------------------------
// Memory Inspector
// ---------------------------------------------------------------------------

/** Preview budget per row — sized for the narrower monospace width embeds get
 * on mobile (~38 chars/row incl. the index/score/status prefix). Full
 * previews live in the JSON views. */
const MEMORY_PREVIEW_MAX = 26;

function formatMemoryRow(
  m: DiagnosticMemoryEntry,
  index: number,
  canViewCharacter: boolean
): string {
  const status = m.includedInPrompt ? '✓' : '✗';
  let preview = canViewCharacter ? m.preview.replace(/\s+/g, ' ').trim() : REDACTED_MEMORY_PREVIEW;
  if (preview.length > MEMORY_PREVIEW_MAX) {
    preview = `${preview.slice(0, MEMORY_PREVIEW_MAX - 1)}…`;
  }
  // Escape AFTER truncation: a cut can split ``` into a harmless ``, and any
  // surviving run still gets neutralized before entering the fence.
  preview = escapeFenceBreaks(preview);
  // Score pads to 5 to align under the 'Score' header label
  return `${String(index + 1).padStart(2)} ${m.score.toFixed(2).padEnd(5)} ${status} ${preview}`;
}

/** The fenced score table — fence keeps columns aligned; ✓/✗ marks inclusion. */
function renderMemoryTable(
  memories: readonly DiagnosticMemoryEntry[],
  canViewCharacter: boolean
): string[] {
  const lines = ['```', ' # Score ✓ Preview'];
  for (let i = 0; i < memories.length; i++) {
    lines.push(formatMemoryRow(memories[i], i, canViewCharacter));
  }
  lines.push('```');
  return lines;
}

/** Trim table rows from the tail until the description fits the embed cap,
 * keeping the closing fence and appending a notice pointing at Top-N (the
 * existing knob). The view must stay a single in-place message — the filter
 * buttons re-edit it, so spilling into follow-ups would go stale. */
function trimToEmbedDescription(content: string): string {
  const limit = 3900; // headroom under Discord's 4096 embed-description cap
  if (content.length <= limit) {
    return content;
  }
  const trimNotice = '_…rows trimmed to fit — lower Top-N or filter to narrow._';
  const fenceEnd = content.lastIndexOf('\n```');
  const tail = fenceEnd > 0 ? content.slice(fenceEnd) : '';
  let head = fenceEnd > 0 ? content.slice(0, fenceEnd) : content;
  while (head.length + tail.length + trimNotice.length + 1 > limit && head.includes('\n')) {
    head = head.slice(0, head.lastIndexOf('\n'));
  }
  return `${head}${tail}\n${trimNotice}`;
}

/** Scored memories table with inclusion status. Applies filter → sort → Top-N. */
export function buildMemoryInspectorView(
  payload: DiagnosticPayload,
  requestId: string,
  ctx: ViewContext,
  state: MemoryInspectorState = DEFAULT_MEMORY_STATE
): DebugViewResult {
  const { memoryRetrieval, inputProcessing, tokenBudget } = payload;
  const allMemories = memoryRetrieval.memoriesFound;
  const filtered = applyMemoryFilter(allMemories, state.filter);
  const sorted = applySort(filtered, state.sort);
  const memories = applyTopN(sorted, state.topN);

  const includedTotal = allMemories.filter(m => m.includedInPrompt).length;
  // `memoriesDropped` is the budget manager's count over the ALREADY-DEDUPED
  // candidate list (ContentBudgetManager.selectMemories takes dedupedMemories),
  // so the remaining gap between found and included is the STM/LTM dedup —
  // memories already shipped as conversation history. Both counts are taken
  // over the full unfiltered retrieval, not the filtered view. The clamp
  // guards a payload whose two counts disagree; it is not expected to fire.
  const budgetDropped = tokenBudget.memoriesDropped;
  const dedupDropped = Math.max(0, allMemories.length - includedTotal - budgetDropped);

  const turnModeLine = formatTurnModeLine(payload.meta.turnMode);
  const lines: string[] = [
    `**Search Query:** ${inputProcessing.searchQuery !== null ? `"${inputProcessing.searchQuery}"` : UX_SENTINELS.NOT_SET} · **Memories skipped:** ${memoriesSkipped(memoryRetrieval.freshModeEnabled, payload.meta.turnMode) ? 'Yes' : 'No'}`,
    ...(turnModeLine !== undefined ? [turnModeLine] : []),
  ];

  // State annotation and filter buttons only make sense when there's something
  // to filter — omit both when the underlying retrieval was empty.
  if (allMemories.length === 0) {
    lines.push('', '_No memories retrieved for this request._');
  } else {
    lines.push(
      `**Filter:** ${state.filter} · **Sort:** ${state.sort} · **Top-N:** ${state.topN === 0 ? 'all' : state.topN}`
    );
    if (!ctx.canViewCharacter) {
      lines.push('🔒 _Previews redacted — this character is owned by another user._');
    }
    if (memories.length === 0) {
      lines.push('', `_No memories match filter "${state.filter}"._`);
    } else {
      lines.push('', ...renderMemoryTable(memories, ctx.canViewCharacter));
    }
  }

  // Informational surface: BLURPLE always (design system — color encodes
  // surface kind, never state).
  const embed = new EmbedBuilder()
    .setTitle('🧠 Memory Inspector')
    .setColor(DISCORD_COLORS.BLURPLE)
    .setDescription(trimToEmbedDescription(lines.join('\n')));

  if (allMemories.length > 0) {
    embed.addFields({
      name: 'Retrieved',
      value: `${allMemories.length} total · ${includedTotal} included · showing ${memories.length}\n${tokenBudget.memoryTokensUsed} tokens allocated · ${budgetDropped} dropped for budget · ${dedupDropped} already in history`,
      inline: false,
    });
  }

  // Single in-place message (owner decision: inline, no file download).
  return {
    embeds: [embed],
    components: allMemories.length > 0 ? [buildMemoryFilterButtons(requestId, state)] : [],
    flags: MessageFlags.Ephemeral,
  };
}

// ---------------------------------------------------------------------------
// Token Budget
// ---------------------------------------------------------------------------

/**
 * Context-window allocation as an embed — bars in a code fence for mobile
 * alignment, numbers as fields (owner decision: a text view, not a .txt
 * download). Voice attribution moved to its own view (it was buried here
 * and is about pipeline routing, not token consumption).
 *
 * Token-budget data is purely numeric and contains no character-internal
 * information; the `_ctx` parameter is kept on the signature for uniformity
 * with the other view builders.
 */
export function buildTokenBudgetView(
  payload: DiagnosticPayload,
  _requestId: string,
  // intentionally unused — uniform VIEW_BUILDERS signature
  _ctx: ViewContext
): DebugViewResult {
  const { tokenBudget } = payload;
  const total = tokenBudget.contextWindowSize || 1;

  // Container semantics changed with the S0/S1/V restructure; the field's
  // presence is the version marker.
  // - NEW logs (currentMessageTokens present): facts/memories render inside
  //   the current message's volatile prefix. System is pure S0/S1/history-
  //   free base; "Message" is the current message MINUS the facts/memory
  //   share (they keep their own rows).
  // - OLD logs: facts rendered inside the system prompt — subtract them out
  //   of the System row, and no Message row exists.
  const factTokens = tokenBudget.factTokensUsed;
  const currentTokens = tokenBudget.currentMessageTokens;
  const isTierRestructured = currentTokens !== undefined;
  const systemTokens =
    !isTierRestructured && factTokens !== undefined
      ? Math.max(0, tokenBudget.systemPromptTokens - factTokens)
      : tokenBudget.systemPromptTokens;
  const messageTokens = isTierRestructured
    ? Math.max(0, currentTokens - tokenBudget.memoryTokensUsed - (factTokens ?? 0))
    : undefined;

  const systemPct = (systemTokens / total) * 100;
  const factsPct = ((factTokens ?? 0) / total) * 100;
  const memoryPct = (tokenBudget.memoryTokensUsed / total) * 100;
  const historyPct = (tokenBudget.historyTokensUsed / total) * 100;
  const messagePct = ((messageTokens ?? 0) / total) * 100;
  const usedTokens = isTierRestructured
    ? tokenBudget.systemPromptTokens + currentTokens + tokenBudget.historyTokensUsed
    : tokenBudget.systemPromptTokens + tokenBudget.memoryTokensUsed + tokenBudget.historyTokensUsed;
  const remaining = Math.max(0, total - usedTokens);
  const remainingPct = (remaining / total) * 100;

  // 15-cell bars: embeds render a narrower monospace column on mobile than
  // plain messages — the full row must fit ~38 chars.
  const bar = (pct: number): string => '█'.repeat(Math.round(pct / (100 / 15))).padEnd(15, '░');
  const row = (label: string, tokens: number, pct: number): string =>
    `${label.padEnd(8)}${bar(pct)} ${pct.toFixed(0).padStart(3)}% ${tokens.toLocaleString().padStart(8)}`;

  const chart = [
    '```',
    row('System', systemTokens, systemPct),
    ...(messageTokens !== undefined ? [row('Message', messageTokens, messagePct)] : []),
    ...(factTokens !== undefined ? [row('Facts', factTokens, factsPct)] : []),
    row('Memory', tokenBudget.memoryTokensUsed, memoryPct),
    row('History', tokenBudget.historyTokensUsed, historyPct),
    row('Free', remaining, remainingPct),
    '```',
  ].join('\n');

  // Informational surface: BLURPLE always (design system — color encodes
  // surface kind, never state; the >70% condition speaks via the ⚠️ note).
  const embed = new EmbedBuilder()
    .setTitle('📊 Token Budget')
    .setColor(DISCORD_COLORS.BLURPLE)
    .setDescription(`**Context window:** ${total.toLocaleString()} tokens\n${chart}`);

  const notes: string[] = [];
  if (historyPct > 70) {
    notes.push('⚠️ History is using over 70% of the window.');
  }
  // Cross-channel disclosure: surfaces "0 cross-channel msgs" when the user
  // has crossChannelHistory enabled but the time-filter / personality-history
  // combination produced nothing. Without this line, the silent-skip case is
  // indistinguishable from "feature disabled".
  if (tokenBudget.crossChannelMessagesIncluded !== undefined) {
    notes.push(
      `Cross-channel: ${tokenBudget.crossChannelMessagesIncluded} msgs included from other channels`
    );
  }
  if (tokenBudget.factsIncluded !== undefined) {
    notes.push(`Facts: ${tokenBudget.factsIncluded} included in the prompt`);
  }
  const dropped: string[] = [];
  if (tokenBudget.memoriesDropped > 0) {
    dropped.push(`${tokenBudget.memoriesDropped} memories`);
  }
  if ((tokenBudget.factsDropped ?? 0) > 0) {
    dropped.push(`${tokenBudget.factsDropped} facts`);
  }
  if (tokenBudget.historyMessagesDropped > 0) {
    dropped.push(`${tokenBudget.historyMessagesDropped} history messages`);
  }
  if (dropped.length > 0) {
    notes.push(`Dropped for budget: ${dropped.join(', ')}`);
  }
  if (notes.length > 0) {
    embed.addFields({ name: 'Notes', value: notes.join('\n'), inline: false });
  }

  return { embeds: [embed], flags: MessageFlags.Ephemeral };
}

// ---------------------------------------------------------------------------
// Voice Attribution
// ---------------------------------------------------------------------------

/**
 * Voice-pipeline routing for this request — extracted from the Token Budget
 * view where it was buried ("that's very unintuitive"). Renders what the
 * payload carries today: the TTS provider that ACTUALLY produced audio (with
 * the silent-fallback annotation) and the voice-message transcript. STT
 * provider attribution isn't in the payload yet — that gap stays tracked in
 * the voice-inspect-ux-polish theme.
 */
export function buildVoiceAttributionView(
  payload: DiagnosticPayload,
  _requestId: string,
  // intentionally unused — uniform VIEW_BUILDERS signature
  _ctx: ViewContext
): DebugViewResult {
  const { tokenBudget, inputProcessing } = payload;

  const hasTts = tokenBudget.ttsProviderUsed !== undefined;
  const hasTranscript =
    inputProcessing.voiceTranscript !== null && inputProcessing.voiceTranscript.length > 0;

  // Informational surface: BLURPLE always (design system). Title carries the
  // single voice-entity glyph (§2.1 — 🎙️ collapses onto 🎤).
  const embed = new EmbedBuilder()
    .setTitle(`${ENTITY_EMOJI.voice} Voice Attribution`)
    .setColor(DISCORD_COLORS.BLURPLE);

  if (!hasTts && !hasTranscript) {
    embed.setDescription('_No voice activity (TTS or voice-message input) on this request._');
    return { embeds: [embed], flags: MessageFlags.Ephemeral };
  }

  if (hasTts) {
    // The "(via fallback)" suffix surfaces silent dispatcher fall-throughs
    // where the configured provider failed and a backup produced the audio —
    // the exact diagnostic gap that hid the Mistral STT misattribution.
    const fallbackSuffix = tokenBudget.ttsUsedFallback === true ? ' _(via fallback)_' : '';
    embed.addFields({
      name: 'TTS provider',
      value: `${tokenBudget.ttsProviderUsed}${fallbackSuffix}`,
      inline: true,
    });
  }
  if (hasTranscript) {
    // Discord blockquotes need '> ' on EVERY line — a bare continuation line
    // drops out of the quote (unlike GitHub markdown). ASR output is
    // content-derived text: neutralize ``` runs (they'd open a code block
    // mid-description). The cap measures the QUOTED text — per-line '> '
    // overhead can outgrow the raw length on many-short-line transcripts —
    // and the full text lives in Full JSON.
    const quoted = escapeFenceBreaks(inputProcessing.voiceTranscript ?? '')
      .split('\n')
      .map(line => `> ${line}`)
      .join('\n');
    const body = `**Voice transcript:**\n${quoted}`;
    embed.setDescription(
      body.length > 3900
        ? `${body.slice(0, 3800)}…\n_(truncated — full transcript in Full JSON)_`
        : body
    );
  }

  return { embeds: [embed], flags: MessageFlags.Ephemeral };
}
