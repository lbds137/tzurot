/**
 * The "may this row leave a trace outside its own channel history?" rule of
 * `resolveStoredTurnMode`, stated as database predicates. A row is INCLUDED iff
 * the resolver gives null or `leavesTrace: true`;
 * `storedTurnModeSql.component.test.ts` pins that parity for the raw fragment
 * and the where input against one fixture list.
 */

import { Prisma } from '../generated/prisma/client.js';

type MetadataColumn = 'message_metadata' | 'ch.message_metadata';

// One whole literal per column reference: no column text is ever spliced in.
const LEAVES_TRACE_SQL: Record<MetadataColumn, Prisma.Sql> = {
  message_metadata: Prisma.sql`((message_metadata->>'incognito') IS DISTINCT FROM 'true'
    AND COALESCE(
      message_metadata->'turnMode' IS NULL
      OR (
        message_metadata->'turnMode'->'leavesTrace' = 'true'::jsonb
        AND jsonb_typeof(message_metadata->'turnMode'->'usesPast') = 'boolean'
        AND jsonb_typeof(message_metadata->'turnMode'->'knowsYou') = 'boolean'
      ),
      FALSE
    ))`,
  'ch.message_metadata': Prisma.sql`((ch.message_metadata->>'incognito') IS DISTINCT FROM 'true'
    AND COALESCE(
      ch.message_metadata->'turnMode' IS NULL
      OR (
        ch.message_metadata->'turnMode'->'leavesTrace' = 'true'::jsonb
        AND jsonb_typeof(ch.message_metadata->'turnMode'->'usesPast') = 'boolean'
        AND jsonb_typeof(ch.message_metadata->'turnMode'->'knowsYou') = 'boolean'
      ),
      FALSE
    ))`,
};

/** Raw-SQL condition over a `conversation_history` metadata column. */
export function leavesTraceSql(column: MetadataColumn): Prisma.Sql {
  return LEAVES_TRACE_SQL[column];
}

/**
 * The same rule as a Prisma filter, to be SPREAD into a
 * `conversationHistory` where input. It is one top-level `AND`, so it owns that
 * input's `AND` only: a caller's own `OR` sits beside it.
 */
export const LEAVES_TRACE_WHERE = {
  AND: [
    // `not: true` alone never matches a missing key, hence the `AnyNull` branch.
    {
      OR: [
        { messageMetadata: { path: ['incognito'], equals: Prisma.AnyNull } },
        { messageMetadata: { path: ['incognito'], not: true } },
      ],
    },
    // The string "true" counts as true, as it does for the SQL `->>` form.
    {
      OR: [
        { messageMetadata: { path: ['incognito'], equals: Prisma.AnyNull } },
        { messageMetadata: { path: ['incognito'], not: 'true' } },
      ],
    },
    // `DbNull` matches a missing key only, so a stored JSON null is excluded.
    {
      OR: [
        { messageMetadata: { path: ['turnMode'], equals: Prisma.DbNull } },
        {
          AND: [
            { messageMetadata: { path: ['turnMode', 'leavesTrace'], equals: true } },
            {
              OR: [
                { messageMetadata: { path: ['turnMode', 'usesPast'], equals: true } },
                { messageMetadata: { path: ['turnMode', 'usesPast'], equals: false } },
              ],
            },
            {
              OR: [
                { messageMetadata: { path: ['turnMode', 'knowsYou'], equals: true } },
                { messageMetadata: { path: ['turnMode', 'knowsYou'], equals: false } },
              ],
            },
          ],
        },
      ],
    },
  ],
} satisfies Prisma.ConversationHistoryWhereInput;
