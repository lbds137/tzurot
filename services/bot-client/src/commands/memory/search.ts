/**
 * Memory Search Handler
 *
 * Router-pattern implementation (no inline collectors) for /memory search.
 * State (query, personality filter, searchType, current page) lives in a
 * dashboard session keyed by messageId so pagination and detail "back"
 * buttons survive bot restarts.
 *
 * Uses rolling-window pagination (no total count from API):
 * - If hasMore is true: show "Page X of X+1+"
 * - If hasMore is false: current page is the last page
 */

import {
  type ActionRowBuilder,
  type ButtonBuilder,
  type ButtonInteraction,
  type StringSelectMenuBuilder,
  type StringSelectMenuInteraction,
  escapeMarkdown,
  type EmbedBuilder,
  MessageFlags,
} from 'discord.js';
import { memorySearchOptions } from '@tzurot/common-types/generated/commandOptions';
import { type MemoryItem } from '@tzurot/common-types/schemas/api/memory';
import { ENTITY_EMOJI, buildBadgeLegend } from '@tzurot/common-types/constants/uxVocabulary';
import { AUTOCOMPLETE_BADGES } from '@tzurot/common-types/utils/autocompleteFormat';
import { formatDiscordTimestamp } from '@tzurot/common-types/utils/dateFormatting';
import { contentPreview } from '@tzurot/common-types/utils/logContentPreview';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { type UserClient } from '@tzurot/clients';
import type { DeferredCommandContext } from '../../utils/commandContext/types.js';
import { clientsFor } from '../../utils/gatewayClients.js';
import {
  createBrowseCustomIdHelpers,
  buildBrowseButtons as buildSharedBrowseButtons,
  buildBrowseListEmbed,
  buildBrowseSelectMenu,
  formatPageIndicator,
} from '../../utils/browse/index.js';
import { buildSelectSeveralToggleRow } from '../../utils/browse/multiSelectBatch.js';
import { followUpBrowsePageFailure } from '../../utils/browse/pageLoadFailure.js';
import { resolveOptionalPersonality } from './resolveHelpers.js';
import { buildMemoryActionId, handleMemorySelect } from './detail.js';
import { formatMemorySelectOption } from './browse.js';

import { handleMemoryDetailAction } from './detailActionRouter.js';
import { formatSimilarity, truncateContent } from './formatters.js';
import { CATALOG } from '../../ux/catalog/catalog.js';
import { classifyGatewayFailure } from '../../ux/catalog/classify.js';
import { renderSpec } from '../../ux/render/render.js';
import {
  saveMemoryListSession,
  findMemoryListSessionByMessage,
  updateMemoryListSessionPage,
  fetchPageWithEmptyFallback,
  MEMORY_SEARCH_ENTITY_TYPE,
} from './browseSession.js';
import { ackUpdate } from '../../ux/render/reply.js';

/** Union type for action rows containing buttons or select menus */
type SearchActionRow = ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder>;

const logger = createLogger('memory-search');

/**
 * Default page size when the user doesn't pass `limit`. The slash
 * command bounds limit to 1–10, so the actual session pageSize is
 * always within that range.
 */
const DEFAULT_RESULTS_PER_PAGE = 5;

/** Search customId helpers — filter is always 'all', query stored in session */
export const searchHelpers = createBrowseCustomIdHelpers<'all'>({
  prefix: MEMORY_SEARCH_ENTITY_TYPE,
  validFilters: ['all'],
  includeSort: false,
});

/** Prefix exported for componentPrefixes registration */
export const MEMORY_SEARCH_PREFIX = MEMORY_SEARCH_ENTITY_TYPE;

/**
 * Check if a customId belongs to a memory search pagination BUTTON.
 *
 * Same scoping as {@link isMemoryBrowsePagination}: called only from
 * `handleButton`, so it intentionally does NOT match select customIds.
 * Select routing lives in `handleSelectMenu` via
 * `searchHelpers.isBrowseSelect`.
 */
export function isMemorySearchPagination(customId: string): boolean {
  return searchHelpers.isBrowse(customId);
}

interface SearchResult extends MemoryItem {
  similarity: number | null; // null for text search results
}

export interface SearchResponse {
  results: SearchResult[];
  count: number;
  hasMore: boolean;
  searchType?: 'semantic' | 'text'; // undefined for backwards compatibility
}

interface BuildSearchEmbedOptions {
  results: SearchResult[];
  query: string;
  page: number;
  pageSize: number;
  totalPages: number;
  hasMore: boolean;
  searchType?: 'semantic' | 'text';
  personalityId?: string;
}

/**
 * Build the search results embed
 */
export function buildSearchEmbed(options: BuildSearchEmbedOptions): EmbedBuilder {
  const { results, query, page, pageSize, totalPages, hasMore, searchType, personalityId } =
    options;
  const isTextFallback = searchType === 'text';
  const escapedQuery = escapeMarkdown(truncateContent(query, 50));

  // Rolling-window pagination has no server total — synthesize one that
  // reproduces computeTotalPages under the builder's ceil-division, and
  // keep the hasMore-aware page indicator in the footer (the button row's
  // info label can't express the open-ended "of N+" state).
  const { embed } = buildBrowseListEmbed<SearchResult>({
    // §2.1: the glyph is the ENTITY's identity — search is a view kind,
    // expressed by the title words, never by swapping the glyph.
    entityEmoji: ENTITY_EMOJI.memory,
    titleNoun: 'Search Results',
    items: results,
    page,
    itemsPerPage: pageSize,
    serverPage: { totalItems: hasMore ? (page + 2) * pageSize : page * pageSize + results.length },
    formatRow: memory => ({
      // 🔐 LOCKED (protection) — 🔒 is the private-visibility badge.
      badges: memory.isLocked ? AUTOCOMPLETE_BADGES.LOCKED : undefined,
      name: '', // unused — nameMarkup below overrides it
      // Memory content is prose, not an entity name — skip the bold-name
      // default so rows read as text, not headings.
      nameMarkup: truncateContent(escapeMarkdown(memory.content)),
      metadata: [
        escapeMarkdown(memory.personalityName),
        formatSimilarity(memory.similarity),
        formatDiscordTimestamp(memory.createdAt, 'D'),
      ],
    }),
    // The empty state already names the query — the preamble would repeat it.
    preamble: results.length > 0 ? [`Results for: **${escapedQuery}**`, ''] : undefined,
    empty: {
      noItems:
        `No memories found matching: **${escapedQuery}** — try a different ` +
        'search query or check if you have memories with this character.',
    },
    footerSegments: [
      isTextFallback ? 'Text search' : 'Semantic search',
      personalityId !== undefined && 'Filtered',
      formatPageIndicator(page + 1, totalPages, { hasMore }),
    ],
    badgeLegend: buildBadgeLegend(['LOCKED']),
  });

  return embed;
}

/**
 * Compute total pages using rolling-window approach (API doesn't return total count).
 *
 * - `hasMore`: at least one more page exists, show "Page X of X+1+"
 * - otherwise: current page is the last (or only) page
 *
 * The `Math.max(1, ...)` floor ensures the zero-results empty state displays
 * "Page 1 of 1" rather than "Page 1 of 0", which would be confusing. The empty
 * state embed handles the "no results" messaging separately.
 */
export function computeTotalPages(page: number, hasMore: boolean, resultCount: number): number {
  return hasMore ? page + 2 : Math.max(1, page + (resultCount > 0 ? 1 : 0));
}

/**
 * Build the embed and components for a search results view
 */
function buildSearchView(opts: {
  data: SearchResponse;
  query: string;
  page: number;
  pageSize: number;
  personalityId: string | undefined;
  searchType: 'semantic' | 'text' | undefined;
}): {
  embed: EmbedBuilder;
  components: SearchActionRow[];
} {
  const { data, query, page, pageSize, personalityId, searchType } = opts;
  const totalPages = computeTotalPages(page, data.hasMore, data.results.length);

  const embed = buildSearchEmbed({
    results: data.results,
    query,
    page,
    pageSize,
    totalPages,
    hasMore: data.hasMore,
    searchType: data.searchType ?? searchType,
    personalityId,
  });

  // Empty case is handled by the factory's null return.
  const selectRow = buildBrowseSelectMenu<SearchResult>({
    items: data.results,
    customId: buildMemoryActionId('select'),
    placeholder: 'Select a memory to manage...',
    startIndex: page * pageSize,
    formatItem: formatMemorySelectOption,
  });

  const components: SearchActionRow[] =
    selectRow !== null
      ? [
          selectRow,
          // "Select several" opens the batch flow (memoriesBatch.ts) for this page.
          buildSelectSeveralToggleRow(buildMemoryActionId('batch-select')),
          buildSharedBrowseButtons({
            currentPage: page,
            totalPages,
            filter: 'all',
            currentSort: 'date',
            query: null,
            buildCustomId: searchHelpers.build,
            buildInfoId: searchHelpers.buildInfo,
          }),
        ]
      : [];

  return { embed, components };
}

interface FetchSearchOptions {
  userClient: UserClient;
  query: string;
  personalityId?: string;
  offset: number;
  limit: number;
  /** Skip semantic search attempt (e.g., when first page fell back to text) */
  preferTextSearch?: boolean;
}

function searchMemories(options: FetchSearchOptions): ReturnType<UserClient['search']> {
  const { userClient, query, personalityId, offset, limit, preferTextSearch } = options;

  return userClient.search({
    query,
    limit,
    offset,
    ...(personalityId !== undefined && { personalityId }),
    // Optimization: skip semantic search attempt if we know first page fell back to text
    ...(preferTextSearch === true && { preferTextSearch: true }),
  });
}

/**
 * Fetch search results from API
 */
export async function fetchSearchResults(
  options: FetchSearchOptions
): Promise<SearchResponse | null> {
  const result = await searchMemories(options);
  return result.ok ? result.data : null;
}

/**
 * Handle /memory search command
 */
export async function handleSearch(context: DeferredCommandContext): Promise<void> {
  const userId = context.user.id;
  const { userClient } = clientsFor(context.interaction);
  const options = memorySearchOptions(context.interaction);
  const query = options.query();
  const personalityInput = options.character();
  // The slash command bounds limit to 1–10; default to 5 when omitted.
  // Persisted in the session so pagination uses the same size as the
  // original search rather than reverting to the default.
  const pageSize = options.limit() ?? DEFAULT_RESULTS_PER_PAGE;

  try {
    // Resolve personality if provided. Contract: null means the helper
    // already sent an error reply via editReply, so we must return early
    // without sending another reply (Discord would reject the double-reply).
    const personalityId = await resolveOptionalPersonality(context, userClient, personalityInput);
    if (personalityId === null) {
      return;
    }

    // Fetch first page
    const data = await fetchSearchResults({
      userClient,
      query,
      personalityId,
      offset: 0,
      limit: pageSize,
    });

    if (data === null) {
      logger.warn(
        { userId, queryPreview: contentPreview(query, 50), queryLength: query.length },
        'Search failed'
      );
      await context.editReply({
        content: renderSpec(CATALOG.error.transient("Couldn't search your memories right now.")),
      });
      return;
    }

    const { searchType } = data;

    // Build initial view
    const { embed, components } = buildSearchView({
      data,
      query,
      page: 0,
      pageSize,
      personalityId,
      searchType,
    });

    const response = await context.editReply({ embeds: [embed], components });

    // Persist session for pagination + detail view "back" button.
    // searchType is captured from the first response so subsequent pages
    // can skip the semantic attempt if the first page already fell back
    // to text — avoids an extra embedding round-trip per pagination click.
    await saveMemoryListSession({
      userId,
      messageId: response.id,
      channelId: response.channelId,
      data: {
        kind: 'search',
        personalityId,
        currentPage: 0,
        searchQuery: query,
        pageSize,
        searchType,
      },
    });

    logger.info(
      {
        userId,
        queryLength: query.length,
        personalityId,
        pageSize,
        resultCount: data.results.length,
        hasMore: data.hasMore,
        searchType: searchType ?? 'semantic',
      },
      'Search displayed'
    );
  } catch (error) {
    logger.error({ err: error, userId }, 'Unexpected error');
    await context.editReply({
      content: renderSpec(
        classifyGatewayFailure(error, 'memories', {
          operation: 'read',
          failedAction: 'search memories',
        })
      ),
    });
  }
}

/**
 * Handle pagination button clicks for /memory search.
 * Parses the new page from the custom ID, looks up query/personality from
 * the session, re-fetches, and updates the message.
 */
export async function handleSearchPagination(interaction: ButtonInteraction): Promise<void> {
  const parsed = searchHelpers.parse(interaction.customId);
  if (parsed === null) {
    return;
  }

  // No explicit `interaction.user.id === session.userId` check here — the
  // memory command uses `deferralMode: 'ephemeral'` (see memory/index.ts),
  // so only the command invoker can see the message, and therefore only
  // they can click the pagination buttons. A non-invoker physically
  // cannot produce this interaction. If this command ever switches to a
  // public deferral mode, a user check MUST be added here to prevent
  // overwriting someone else's memory search results via editReply.
  //
  // Acknowledge immediately so all downstream async work (session lookup,
  // API fetch, embedding round-trip) happens inside the 15-minute followup
  // window rather than the 3-second interaction window. Matches the
  // pattern in character/browse.ts. After deferUpdate, error paths must
  // use followUp instead of reply (the interaction is already acknowledged).
  await ackUpdate(interaction);

  const messageId = interaction.message.id;
  const session = await findMemoryListSessionByMessage(messageId);
  if (session?.data.kind !== 'search') {
    await interaction.followUp({
      content: '⏰ This interaction has expired. Please run `/memory search` again.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  // Discriminated union narrowing: searchQuery is required on the search
  // variant, so it's guaranteed to be a string here. searchType is optional
  // and only set when the first page returned 'text' (or backwards-compat undefined).
  const { personalityId, searchQuery, pageSize, searchType } = session.data;

  const userId = interaction.user.id;
  const newPage = parsed.page;
  const { userClient } = clientsFor(interaction);

  try {
    const result = await searchMemories({
      userClient,
      query: searchQuery,
      personalityId,
      offset: newPage * pageSize,
      limit: pageSize,
      preferTextSearch: searchType === 'text',
    });
    if (!result.ok) {
      logger.warn(
        { userId, status: result.status, error: result.error, page: newPage },
        'Failed to fetch memory search page'
      );
      await followUpBrowsePageFailure(interaction, result, 'memories');
      return;
    }

    const { embed, components } = buildSearchView({
      data: result.data,
      query: searchQuery,
      page: newPage,
      pageSize,
      personalityId,
      searchType: result.data.searchType,
    });

    await interaction.editReply({ embeds: [embed], components });

    // Intentionally updating only the page, not searchType. The first-page
    // searchType is authoritative — it's how we decide whether to skip the
    // semantic attempt on every subsequent fetch (preferTextSearch). If a
    // later page happens to return a different searchType (e.g., server
    // mid-page switched fallback strategy), the embed shows the correct
    // current type via `data.searchType`, but the session keeps the
    // original so future pagination stays consistent with the optimization.
    await updateMemoryListSessionPage({
      userId,
      messageId,
      kind: 'search',
      newPage,
    });
  } catch (error) {
    logger.error({ err: error, userId, page: newPage }, 'Failed to load memory search page');
    await followUpBrowsePageFailure(interaction, error, 'memories');
  }
}

/**
 * Handle select menu interaction — user picked a memory from search results.
 *
 * Thin wrapper around handleMemorySelect. Back navigation from the detail
 * view uses refreshSearchList, which re-reads the session via messageId —
 * no context needs to be threaded through this handler. Calling
 * handleMemorySelect directly (without awaiting any other async work
 * first) preserves 3-second rule compliance: the deferUpdate inside
 * handleMemorySelect is the first await in the call chain.
 */
export async function handleSearchSelect(interaction: StringSelectMenuInteraction): Promise<void> {
  await handleMemorySelect(interaction);
}

/**
 * Build the refreshed search view (embed + components) for the message an
 * interaction came from, stepping back a page when the current one emptied.
 * Null when the session is gone, is not a search session, or the fetch
 * failed — the caller keeps the message untouched in that case.
 */
export async function buildRefreshedSearchView(
  interaction: ButtonInteraction
): Promise<{ embed: EmbedBuilder; components: SearchActionRow[] } | null> {
  const messageId = interaction.message.id;
  const session = await findMemoryListSessionByMessage(messageId);
  if (session?.data.kind !== 'search') {
    return null;
  }

  // Discriminated union narrowing: searchQuery is required on the search variant.
  // searchType is captured from the first page's response and threaded through
  // so we don't waste an embedding round-trip if the first page fell back to text.
  const { personalityId, searchQuery, pageSize, searchType } = session.data;

  const { userClient } = clientsFor(interaction);

  const result = await fetchPageWithEmptyFallback({
    currentPage: session.data.currentPage,
    fetchPage: page =>
      fetchSearchResults({
        userClient,
        query: searchQuery,
        personalityId,
        offset: page * pageSize,
        limit: pageSize,
        preferTextSearch: searchType === 'text',
      }),
    isEmpty: d => d.results.length === 0,
  });
  if (result === null) {
    return null;
  }

  if (result.steppedBack) {
    await updateMemoryListSessionPage({
      userId: interaction.user.id,
      messageId,
      kind: 'search',
      newPage: result.page,
    });
  }

  const data = result.data;
  const pageToFetch = result.page;

  return buildSearchView({
    data,
    query: searchQuery,
    page: pageToFetch,
    pageSize,
    personalityId,
    searchType: data.searchType,
  });
}

/**
 * Refresh the search view — called from the detail action router when the
 * user clicks "back" or after a successful delete.
 */
export async function refreshSearchList(interaction: ButtonInteraction): Promise<void> {
  const view = await buildRefreshedSearchView(interaction);
  if (view === null) {
    return;
  }
  await interaction.editReply({ embeds: [view.embed], components: view.components });
}

/**
 * Handle detail action buttons with search-list refresh callback.
 */
export async function handleSearchDetailAction(interaction: ButtonInteraction): Promise<boolean> {
  return handleMemoryDetailAction(interaction, () => refreshSearchList(interaction));
}
