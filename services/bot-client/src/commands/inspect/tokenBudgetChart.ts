/**
 * Token-budget chart builder for the /inspect Token Budget view.
 *
 * Shares the tier-restructured and legacy row arithmetic between known-window
 * (bars, percentages, and Free row) and unknown-window (labels and counts only)
 * renders.
 */

import type { DiagnosticTokenBudget } from '@tzurot/common-types/types/diagnostic';

interface BudgetRow {
  label: string;
  tokens: number;
}

/**
 * Format the fenced token-budget chart for the Token Budget embed.
 *
 * When `windowSize` is known, renders 15-cell bars, percentages, right-aligned
 * token counts, and a `Free` row. When `windowSize` is undefined, keeps the
 * same allocation rows in the same order as label plus right-aligned token
 * count, omitting bars, percentages, and the `Free` row.
 */
export function buildTokenBudgetChart(
  tokenBudget: DiagnosticTokenBudget,
  windowSize: number | undefined
): string {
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

  const rows: BudgetRow[] = [
    { label: 'System', tokens: systemTokens },
    ...(messageTokens !== undefined ? [{ label: 'Message', tokens: messageTokens }] : []),
    ...(factTokens !== undefined ? [{ label: 'Facts', tokens: factTokens }] : []),
    { label: 'Memory', tokens: tokenBudget.memoryTokensUsed },
    { label: 'History', tokens: tokenBudget.historyTokensUsed },
  ];

  if (windowSize === undefined) {
    const formatRow = ({ label, tokens }: BudgetRow): string =>
      `${label.padEnd(8)}${tokens.toLocaleString().padStart(8)}`;
    return ['```', ...rows.map(formatRow), '```'].join('\n');
  }

  const usedTokens = isTierRestructured
    ? tokenBudget.systemPromptTokens + currentTokens + tokenBudget.historyTokensUsed
    : tokenBudget.systemPromptTokens + tokenBudget.memoryTokensUsed + tokenBudget.historyTokensUsed;
  const remaining = Math.max(0, windowSize - usedTokens);

  // 15-cell bars: embeds render a narrower monospace column on mobile than
  // plain messages — the full row must fit ~38 chars.
  const bar = (pct: number): string => '█'.repeat(Math.round(pct / (100 / 15))).padEnd(15, '░');
  const formatRow = ({ label, tokens }: BudgetRow): string => {
    const pct = (tokens / windowSize) * 100;
    return `${label.padEnd(8)}${bar(pct)} ${pct.toFixed(0).padStart(3)}% ${tokens.toLocaleString().padStart(8)}`;
  };

  return [
    '```',
    ...rows.map(formatRow),
    formatRow({ label: 'Free', tokens: remaining }),
    '```',
  ].join('\n');
}
