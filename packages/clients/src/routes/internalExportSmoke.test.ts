/**
 * Tests for the export-smoke route manifest split out of internal.ts.
 */

import { describe, it, expect } from 'vitest';
import { internalExportSmokeRoutes } from './internalExportSmoke.js';
import { internalRoutes } from './internal.js';

const entries = Object.entries(internalExportSmokeRoutes);

describe('internalExportSmokeRoutes', () => {
  it('every entry has audience "internal" and serviceOnly true', () => {
    for (const [key, route] of entries) {
      expect(route.audience, `${key} audience`).toBe('internal');
      expect(route.serviceOnly, `${key} serviceOnly`).toBe(true);
    }
  });

  it('every key is merged into internalRoutes as the SAME object', () => {
    for (const [key, route] of entries) {
      expect(internalRoutes, `${key} present in internalRoutes`).toHaveProperty(key);
      expect((internalRoutes as Record<string, unknown>)[key], `${key} merged by reference`).toBe(
        route
      );
    }
  });

  it("every entry's id matches its object key", () => {
    for (const [key, route] of entries) {
      expect(route.id, `${key} id`).toBe(key);
    }
  });

  it('declares expected methods and paths', () => {
    expect(internalExportSmokeRoutes.startExportSmoke.method).toBe('post');
    expect(internalExportSmokeRoutes.startExportSmoke.path).toBe('/export-smoke/start');
    expect(internalExportSmokeRoutes.getExportSmokeStatus.method).toBe('get');
    expect(internalExportSmokeRoutes.getExportSmokeStatus.path).toBe('/export-smoke/status');
  });
});
