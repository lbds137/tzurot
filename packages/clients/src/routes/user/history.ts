/**
 * User-audience history-browse routes.
 *
 * The two read-only browse endpoints (server-paged listing + single-row
 * detail) behind `/history browse`. The write-side history routes (clear,
 * undo, stats, hard-delete, edit/reroll/reasoning) stay in resources.ts and
 * its siblings — this split is a max-lines concern, not a boundary.
 */

import { z } from 'zod';
import {
  HistoryListQuerySchema,
  HistoryListResponseSchema,
  HistoryRowQuerySchema,
  HistoryRowResponseSchema,
} from '@tzurot/common-types/schemas/api/history';
import type { RouteDef } from '../types.js';

export const userHistoryBrowseRoutes = {
  // One server-paged page of the CALLER's visible history with the character
  // (newest first): persona-scoped to the caller's own turns plus the replies
  // to them — never another user's stored text. limit/offset arrive as
  // strings on the wire; the handler parses and clamps them.
  listHistory: {
    audience: 'user',
    method: 'get',
    path: '/history/list',
    id: 'listHistory',
    query: HistoryListQuerySchema.shape,
    output: HistoryListResponseSchema,
    requiresProvisionedUser: true,
    meta: { safeRead: true },
  },

  // One history row for the browse detail card, scoped to the caller's
  // persona. The 404 hides existence: "not found" and "not visible to this
  // caller" (another user's row included) collapse.
  getHistoryRow: {
    audience: 'user',
    method: 'get',
    path: '/history/rows/:rowId',
    id: 'getHistoryRow',
    params: { rowId: z.string() },
    query: HistoryRowQuerySchema.shape,
    output: HistoryRowResponseSchema,
    requiresProvisionedUser: true,
    meta: { safeRead: true },
  },
} as const satisfies Record<string, RouteDef>;
