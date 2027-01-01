/**
 * History Browse Handler
 *
 * Router-pattern implementation (no inline collectors) for `/history browse`.
 * State lives in a dashboard session keyed by messageId so concurrent browses
 * from the same user don't collide, and the "back" button from detail view
 * can return to the right page. Server-paged: every page click re-fetches
 * from the gateway (the shared browse builder's `serverPage` mode).
 *
 * Custom ID flow:
 * - Pagination buttons: `history-browse::browse::{page}::all::` (via historyBrowseHelpers.build)
 * - Row select menu: `history-browse::select` (the picked rowId rides the
 *   select VALUE, not the customId)
 * - Detail Back button: `history-browse::back`
 *
 * Character filter lives in the dashboard session, NOT the custom ID,
 * because history routes are slug-addressed and the slug can exceed the
 * customId budget. There are no destructive actions in the browse surface —
 * delete/edit/reroll flows live elsewhere.
 */

import {
  type ButtonInteraction,
  type StringSelectMenuInteraction,
  type EmbedBuilder,
  escapeMarkdown,
} from 'discord.js';
import { historyBrowseOptions } from '@tzurot/common-types/generated/commandOptions';
import {
  type HistoryListResponse,
  type HistoryRow,
  type HistoryRowResponse,
} from '@tzurot/common-types/schemas/api/history';
import { ENTITY_EMOJI } from '@tzurot/common-types/constants/uxVocabulary';
import { formatDateShort, formatDiscordTimestamp } from '@tzurot/common-types/utils/dateFormatting';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { type UserClient } from '@tzurot/clients';
import type { DeferredCommandContext } from '../../utils/commandContext/types.js';
import { clientsFor } from '../../utils/gatewayClients.js';
import { CUSTOM_ID_DELIMITER } from '../../utils/customIds.js';
import {
  createBrowseCustomIdHelpers,
  buildBrowseButtons as buildSharedBrowseButtons,
  buildBackToListButtonRow,
  buildBrowseListEmbed,
  buildBrowseSelectMenu,
  calculatePaginationState,
  pluralize,
  formatSortVerbatim,
  truncateForSelect,
  type BrowseActionRow,
  type BrowseSelectOption,
} from '../../utils/browse/index.js';
import { buildEntityDetailCard } from '../../utils/detailCard.js';
import { EMBED_CAPS } from '../../utils/embedLimits.js';
import {
  saveHistoryBrowseSession,
  findHistoryBrowseSessionByMessage,
  updateHistoryBrowseSessionPage,
  HISTORY_BROWSE_ENTITY_TYPE,
} from './browseSession.js';
import { CATALOG } from '../../ux/catalog/catalog.js';
import { classifyGatewayFailure } from '../../ux/catalog/classify.js';
import { renderSpec } from '../../ux/render/render.js';
import { followUpSpec, ackUpdate } from '../../ux/render/reply.js';
import { followUpBrowsePageFailure } from '../../utils/browse/pageLoadFailure.js';

const logger = createLogger('history-browse');

/** This command's wire name — the session-expired copy names the re-run. */
const BROWSE_COMMAND = '/history browse';

/** Rows per page — matches MEMORIES_PER_PAGE. */
export const HISTORY_ROWS_PER_PAGE = 10;

/** Browse customId helpers — filter is always 'all' (no v1 filters). */
export const historyBrowseHelpers = createBrowseCustomIdHelpers<'all'>({
  prefix: HISTORY_BROWSE_ENTITY_TYPE,
  validFilters: ['all'],
  includeSort: false,
});

/** Prefix exported for componentPrefixes registration in index.ts */
export const HISTORY_BROWSE_PREFIX = HISTORY_BROWSE_ENTITY_TYPE;

/** Select menu customId: the picked rowId rides the select VALUE. */
export const HISTORY_BROWSE_SELECT_ID = `${HISTORY_BROWSE_ENTITY_TYPE}${CUSTOM_ID_DELIMITER}select`;

/** Detail view Back button customId. */
export const HISTORY_BROWSE_BACK_ID = `${HISTORY_BROWSE_ENTITY_TYPE}${CUSTOM_ID_DELIMITER}back`;

/**
 * Check if a customId belongs to a history browse pagination BUTTON.
 * Mirrors memory's `isMemoryBrowsePagination`: the browse-select customId is
 * deliberately NOT matched here — select routing lives in handleSelectMenu.
 */
export function isHistoryBrowsePagination(customId: string): boolean {
  return historyBrowseHelpers.isBrowse(customId);
}

/** Check if a customId is the browse row select menu. */
export function isHistoryBrowseSelect(customId: string): boolean {
  return customId === HISTORY_BROWSE_SELECT_ID;
}

/** Check if a customId is the detail view's Back button. */
export function isHistoryBrowseBack(customId: string): boolean {
  return customId === HISTORY_BROWSE_BACK_ID;
}

/** Schema-derived response types; mirror the api schemas. */
type BrowseResponse = HistoryListResponse;

/** One line of row content on the list embed. */
const MAX_ROW_CONTENT_LENGTH = 100;

/** Collapse a row's content to a single embed line. */
function truncateRowContent(content: string): string {
  return truncateForSelect(content, { maxLength: MAX_ROW_CONTENT_LENGTH, stripNewlines: true });
}

interface BuildBrowseViewOptions {
  rows: HistoryRow[];
  total: number;
  page: number;
  /** The character's display name — titles the embed ("History with X"). */
  personalityName: string;
}

/**
 * Build the history list embed (server-paged: `rows` is the fetched page).
 */
export function buildHistoryBrowseEmbed(options: BuildBrowseViewOptions): EmbedBuilder {
  const { rows, total, page, personalityName } = options;
  const escapedName = escapeMarkdown(personalityName);

  const { embed } = buildBrowseListEmbed<HistoryRow>({
    entityEmoji: ENTITY_EMOJI.history,
    titleNoun: `History with ${escapedName}`,
    items: rows,
    page,
    itemsPerPage: HISTORY_ROWS_PER_PAGE,
    serverPage: { totalItems: total },
    formatRow: row => ({
      name: '', // unused — nameMarkup below overrides it
      // Message content is prose, not an entity name — skip the bold-name
      // default so rows read as text, not headings.
      nameMarkup: truncateRowContent(escapeMarkdown(row.content)),
      metadata: [
        escapeMarkdown(row.speakerName),
        // Word-marked, never colour-only: the caller's own incognito turns
        // are visible in their browse and labeled as such.
        ...(row.incognito ? ['Incognito'] : []),
        // Dynamic form: Discord renders the full date + time in each viewer's
        // own timezone ('f' style).
        formatDiscordTimestamp(row.createdAt, 'f'),
      ],
    }),
    empty: {
      noItems:
        'No history with this character in this channel yet — chat a little, then run ' +
        '`/history browse` again.',
    },
    footerSegments: [
      pluralize(total, { singular: 'message', plural: 'messages' }),
      `between you and ${escapedName}`,
      formatSortVerbatim('Newest first'),
    ],
  });

  return embed;
}

/**
 * Option fields for one row in the select menu.
 */
export function formatHistorySelectOption(row: HistoryRow): BrowseSelectOption {
  return {
    label: truncateRowContent(row.content),
    value: row.id,
    // Select descriptions render no markdown — the date stays static text
    // (short date; the list rows carry the full date + time).
    description: `${row.speakerName} · ${formatDateShort(row.createdAt)}${
      row.incognito ? ' · incognito' : ''
    }`,
  };
}

/**
 * Build select menu + pagination components for a page of rows.
 * Returns an empty array if there are no rows (empty state).
 */
function buildBrowseComponents(
  rows: HistoryRow[],
  page: number,
  totalPages: number
): BrowseActionRow[] {
  const selectRow = buildBrowseSelectMenu<HistoryRow>({
    items: rows,
    customId: HISTORY_BROWSE_SELECT_ID,
    placeholder: 'Select a message to view...',
    startIndex: page * HISTORY_ROWS_PER_PAGE,
    formatItem: formatHistorySelectOption,
  });
  if (selectRow === null) {
    return [];
  }

  return [
    selectRow,
    buildSharedBrowseButtons({
      currentPage: page,
      totalPages,
      filter: 'all',
      currentSort: 'date',
      query: null,
      buildCustomId: historyBrowseHelpers.build,
      buildInfoId: historyBrowseHelpers.buildInfo,
      showSortToggle: false,
    }),
  ];
}

/**
 * Fetch one page of history rows from the API. Null on failure.
 */
export async function fetchHistoryRows(
  userClient: UserClient,
  personalitySlug: string,
  channelId: string,
  offset: number,
  limit: number
): Promise<BrowseResponse | null> {
  const result = await userClient.listHistory({
    personalitySlug,
    channelId,
    limit: limit.toString(),
    offset: offset.toString(),
  });

  if (!result.ok) {
    return null;
  }

  return result.data;
}

/**
 * Outcome of a detail-row fetch. 404 is the gateway's existence-hiding
 * "gone or not visible" answer; every other non-OK status is an infra
 * failure the user must NOT read as "not found" — the row was on their
 * screen seconds ago.
 */
type HistoryRowFetchResult =
  { kind: 'ok'; row: HistoryRowResponse } | { kind: 'gone' } | { kind: 'failed' };

async function fetchHistoryRow(
  userClient: UserClient,
  rowId: string,
  personalitySlug: string,
  channelId: string
): Promise<HistoryRowFetchResult> {
  const result = await userClient.getHistoryRow(rowId, { personalitySlug, channelId });
  if (result.ok) {
    return { kind: 'ok', row: result.data };
  }
  return result.status === 404 ? { kind: 'gone' } : { kind: 'failed' };
}

/**
 * Handle /history browse command
 */
export async function handleBrowse(context: DeferredCommandContext): Promise<void> {
  const userId = context.user.id;
  const { userClient } = clientsFor(context.interaction);
  const options = historyBrowseOptions(context.interaction);
  const personalitySlug = options.character();
  const channelId = context.channelId;

  try {
    // Fetch first page
    const data = await fetchHistoryRows(
      userClient,
      personalitySlug,
      channelId,
      0,
      HISTORY_ROWS_PER_PAGE
    );

    if (data === null) {
      logger.warn({ userId, personalitySlug }, 'Browse failed');
      await context.editReply({
        content: renderSpec(CATALOG.error.transient("Couldn't load the history right now.")),
      });
      return;
    }

    const { messages: rows, total } = data;
    const { totalPages } = calculatePaginationState(total, HISTORY_ROWS_PER_PAGE, 0);

    // Build initial embed + components
    const embed = buildHistoryBrowseEmbed({
      rows,
      total,
      page: 0,
      personalityName: data.personalityName,
    });
    const components = buildBrowseComponents(rows, 0, totalPages);

    // Send the message first so we have a messageId to key the session on
    const response = await context.editReply({ embeds: [embed], components });

    // Persist session so pagination, the row select and detail's back button
    // can recover state (personalityName included: it titles the pages and
    // the detail card without a re-resolve)
    await saveHistoryBrowseSession({
      userId,
      messageId: response.id,
      channelId: response.channelId,
      data: {
        kind: 'browse',
        personalitySlug,
        personalityName: data.personalityName,
        channelId,
        currentPage: 0,
      },
    });

    logger.info({ userId, total, personalitySlug, hasMore: data.hasMore }, 'Browse displayed');
  } catch (error) {
    logger.error({ err: error, userId }, 'Browse error');
    await context.editReply({
      content: renderSpec(classifyGatewayFailure(error, 'history', { operation: 'read' })),
    });
  }
}

/**
 * Render one browse page onto the interaction's message: guard the fetch
 * result (null → the shared ephemeral page-load failure follow-up), compute
 * the safe page, build the embed + components, and editReply. Resolves the
 * rendered safe page, or null when the fetch failed and only the failure
 * follow-up was sent — callers decide their own post-render session writes.
 */
async function renderBrowsePageView(
  interaction: ButtonInteraction,
  data: BrowseResponse | null,
  requestedPage: number
): Promise<number | null> {
  if (data === null) {
    await followUpBrowsePageFailure(interaction, null, 'page');
    return null;
  }

  const { totalPages, safePage } = calculatePaginationState(
    data.total,
    HISTORY_ROWS_PER_PAGE,
    requestedPage
  );
  const embed = buildHistoryBrowseEmbed({
    rows: data.messages,
    total: data.total,
    page: safePage,
    personalityName: data.personalityName,
  });
  const components = buildBrowseComponents(data.messages, safePage, totalPages);

  await interaction.editReply({ embeds: [embed], components });
  return safePage;
}

/**
 * Handle pagination button clicks for /history browse.
 * Parses the custom ID for the new page, looks up the session for the browse
 * context, re-fetches the page, and updates the message.
 */
export async function handleHistoryBrowsePagination(interaction: ButtonInteraction): Promise<void> {
  const parsed = historyBrowseHelpers.parse(interaction.customId);
  if (parsed === null) {
    return;
  }

  // No explicit `interaction.user.id === session.userId` check here — the
  // history command uses `deferralMode: 'ephemeral'` (see history/index.ts),
  // so only the command invoker can see the message, and therefore only
  // they can click the pagination buttons. If this command ever switches to
  // a public deferral mode, a user check MUST be added here.
  //
  // Acknowledge immediately so all downstream async work (session lookup,
  // API fetch) happens inside the 15-minute followup window rather than
  // the 3-second interaction window. After ackUpdate, error paths use
  // followUp instead of reply (the interaction is already acknowledged).
  await ackUpdate(interaction);

  const messageId = interaction.message.id;
  const session = await findHistoryBrowseSessionByMessage(messageId);
  if (session?.data.kind !== 'browse') {
    // Session expired or never existed — surface an expired message via followUp
    await followUpSpec(interaction, CATALOG.progress.sessionExpired(BROWSE_COMMAND));
    return;
  }

  const userId = interaction.user.id;
  const { personalitySlug, channelId } = session.data;
  const newPage = parsed.page;
  const { userClient } = clientsFor(interaction);

  const data = await fetchHistoryRows(
    userClient,
    personalitySlug,
    channelId,
    newPage * HISTORY_ROWS_PER_PAGE,
    HISTORY_ROWS_PER_PAGE
  );

  const safePage = await renderBrowsePageView(interaction, data, newPage);
  if (safePage === null) {
    return;
  }
  // Update session so the detail view's back button knows the current page
  await updateHistoryBrowseSessionPage({
    userId,
    messageId,
    newPage: safePage,
  });
}

/**
 * Build the detail card embed for one history row: whose history it belongs
 * to, role label, speaker, timestamp, full content (escaped, cut with a
 * disclosure notice when over the embed floor), and an incognito word-mark
 * when the turn leaves no trace.
 *
 * The cut is the COMMON case for long character replies, not an edge: every
 * assistant reply stores its FULL content in one history row (the delivered
 * Discord chunks' ids ride `discordMessageId` for dedup only), so any reply
 * longer than the embed description budget is cut here. The card says so
 * once — the truncation notice in the description; the footer stays the
 * message id.
 */
function buildDetailEmbed(row: HistoryRowResponse, personalityName: string): EmbedBuilder {
  const baseFooter = `Message ID: ${row.id.substring(0, 8)}...`;
  const card = buildEntityDetailCard({
    title: `${ENTITY_EMOJI.history} History Message — ${escapeMarkdown(personalityName)}`,
    description: escapeMarkdown(row.content),
    // Disclose the cut: the cap truncation appends the notice in the
    // description, once — the footer stays the message id.
    descriptionCap: EMBED_CAPS.description,
    truncationNotice: '(Cut here: the full message is too long for this card.)',
    fields: [
      { name: 'Speaker', value: escapeMarkdown(row.speakerName), inline: true },
      // Role as words, not a glyph — no user/AI badge exists in the badge
      // register, and colour never carries the signal.
      { name: 'Role', value: row.role === 'user' ? 'You' : 'AI', inline: true },
      // Word-marked, never colour-only; absent when the turn is ordinary.
      row.incognito && { name: 'Mode', value: 'Incognito', inline: true },
      // Dynamic form: rendered per viewer's timezone ('f' style).
      { name: 'Sent', value: formatDiscordTimestamp(row.createdAt, 'f'), inline: true },
    ],
    footer: baseFooter,
  });
  return card.embed;
}

/** Action row holding only the detail view's Back button (shared builder). */
function buildDetailButtons(): BrowseActionRow[] {
  return [buildBackToListButtonRow(HISTORY_BROWSE_BACK_ID)];
}

/**
 * Handle the row select menu — user picked a message to view details.
 * Caller (handleSelectMenu in index.ts) acks first; this handler runs inside
 * the followup window and uses followUpSpec for the error paths.
 */
export async function handleHistoryBrowseSelect(
  interaction: StringSelectMenuInteraction
): Promise<void> {
  const rowId = interaction.values[0];

  const messageId = interaction.message.id;
  const session = await findHistoryBrowseSessionByMessage(messageId);
  if (session?.data.kind !== 'browse') {
    await followUpSpec(interaction, CATALOG.progress.sessionExpired(BROWSE_COMMAND));
    return;
  }

  const { personalitySlug, channelId, personalityName } = session.data;
  const { userClient } = clientsFor(interaction);

  let fetched: HistoryRowFetchResult;
  try {
    fetched = await fetchHistoryRow(userClient, rowId, personalitySlug, channelId);
  } catch (error) {
    await followUpSpec(
      interaction,
      classifyGatewayFailure(error, 'history', { operation: 'read' })
    );
    return;
  }
  if (fetched.kind === 'failed') {
    // NOT not-found: the row was on screen seconds ago — a 500/429/timeout
    // here is transient, so the honest shape is "try again", not "gone".
    await followUpSpec(
      interaction,
      CATALOG.error.transient("Couldn't load that message right now.")
    );
    return;
  }
  if (fetched.kind === 'gone') {
    // 404 — the row is gone or not visible in this persona view (the
    // existence-hiding collapse the gateway deliberately returns).
    await followUpSpec(interaction, CATALOG.error.notFound('History message'));
    return;
  }

  await interaction.editReply({
    embeds: [buildDetailEmbed(fetched.row, personalityName)],
    components: buildDetailButtons(),
  });
}

/**
 * Handle the detail view's Back button — rebuild the list view from the
 * session with a plain current-page refetch (browse rows don't disappear the
 * way deleted memories do, so no page step-back is needed).
 */
export async function handleHistoryBrowseBack(interaction: ButtonInteraction): Promise<void> {
  await ackUpdate(interaction);

  const messageId = interaction.message.id;
  const session = await findHistoryBrowseSessionByMessage(messageId);
  if (session?.data.kind !== 'browse') {
    await followUpSpec(interaction, CATALOG.progress.sessionExpired(BROWSE_COMMAND));
    return;
  }

  const { personalitySlug, channelId, currentPage } = session.data;
  const { userClient } = clientsFor(interaction);

  const data = await fetchHistoryRows(
    userClient,
    personalitySlug,
    channelId,
    currentPage * HISTORY_ROWS_PER_PAGE,
    HISTORY_ROWS_PER_PAGE
  );
  await renderBrowsePageView(interaction, data, currentPage);
}
