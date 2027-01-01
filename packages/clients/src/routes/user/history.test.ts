/**
 * Tests for the user history-browse sub-manifest.
 *
 * Asserts file-local invariants — every entry is a user-audience GET on a
 * `/history/*` URL with provisioning required, a safeRead meta, and a
 * string-typed pagination wire (limit/offset are query STRINGS, parsed and
 * clamped in the handler).
 */

import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { userHistoryBrowseRoutes } from './history.js';
import type { AnyRouteDef } from '../types.js';

const entries = Object.entries(userHistoryBrowseRoutes) as [string, AnyRouteDef][];

describe('user history browse routes', () => {
  it('has both browse entries', () => {
    expect(entries.map(([key]) => key).sort()).toEqual(['getHistoryRow', 'listHistory']);
  });

  it('every entry is a user-audience GET on a /history/* URL', () => {
    for (const [key, route] of entries) {
      expect(route.audience, `${key} audience`).toBe('user');
      expect(route.method, `${key} method`).toBe('get');
      expect(route.path.startsWith('/history'), `${key} path ${route.path}`).toBe(true);
    }
  });

  it('every entry requires provisioning and is a safe read', () => {
    for (const [key, route] of entries) {
      expect(route.requiresProvisionedUser, `${key} requiresProvisionedUser`).toBe(true);
      expect(route.meta?.safeRead, `${key} meta.safeRead`).toBe(true);
    }
  });

  it('every entry declares an output schema', () => {
    for (const [key, route] of entries) {
      expect(route.output, `${key} output`).toBeDefined();
    }
  });

  it('listHistory limit/offset are STRING query params (parsed/clamped in the handler)', () => {
    const schema = z.object(userHistoryBrowseRoutes.listHistory.query);
    // Optional wrap over a string — unwrap to see the base type.
    expect(schema.shape.limit.unwrap()).toBeInstanceOf(z.ZodString);
    expect(schema.shape.offset.unwrap()).toBeInstanceOf(z.ZodString);
    expect(
      schema.safeParse({ personalitySlug: 'lilith', channelId: '1', limit: '10' }).success
    ).toBe(true);
    expect(schema.safeParse({ personalitySlug: 'lilith', channelId: '1', limit: 10 }).success).toBe(
      false
    );
  });

  it('getHistoryRow carries the rowId as a path param', () => {
    expect(userHistoryBrowseRoutes.getHistoryRow.params?.rowId).toBeDefined();
  });
});
