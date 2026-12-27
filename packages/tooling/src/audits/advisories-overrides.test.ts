/**
 * Unit tests for root `pnpm.overrides` parsing and ceiling-crossing detection.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validRange } from 'semver';
import { describe, it, expect } from 'vitest';
import {
  parseOverrideKey,
  parsePnpmOverrides,
  findBlockingOverrides,
  type OverrideEntry,
} from './advisories-overrides.js';

describe('parseOverrideKey', () => {
  it('parses plain, scoped, version-selected, and parent-scoped keys', () => {
    expect(parseOverrideKey('lodash')).toEqual({ packageName: 'lodash' });
    expect(parseOverrideKey('@scope/pkg')).toEqual({ packageName: '@scope/pkg' });
    expect(parseOverrideKey('sharp@<0.35.5')).toEqual({
      packageName: 'sharp',
      selectorRange: '<0.35.5',
    });
    expect(parseOverrideKey('@hono/node-server@<2.0.10')).toEqual({
      packageName: '@hono/node-server',
      selectorRange: '<2.0.10',
    });
    expect(parseOverrideKey('parent>pkg@<2.0.0')).toEqual({
      packageName: 'pkg',
      selectorRange: '<2.0.0',
    });
    expect(parseOverrideKey('@scope/parent>@scope/pkg@<1.0.0')).toEqual({
      packageName: '@scope/pkg',
      selectorRange: '<1.0.0',
    });
    expect(parseOverrideKey('pkg@>=1.0.0 <2.0.0')).toEqual({
      packageName: 'pkg',
      selectorRange: '>=1.0.0 <2.0.0',
    });
    expect(parseOverrideKey('@scope/pkg@>=1.0.0 <2.0.0')).toEqual({
      packageName: '@scope/pkg',
      selectorRange: '>=1.0.0 <2.0.0',
    });
    expect(parseOverrideKey('parent>pkg@>=1.0.0 <2.0.0')).toEqual({
      packageName: 'pkg',
      selectorRange: '>=1.0.0 <2.0.0',
    });
    expect(parseOverrideKey('@scope/parent>@scope/pkg@>=1.0.0 <2.0.0')).toEqual({
      packageName: '@scope/pkg',
      selectorRange: '>=1.0.0 <2.0.0',
    });
    expect(parseOverrideKey('parent@>=1.0.0 <2.0.0>pkg@>=2.0.0 <3.0.0')).toEqual({
      packageName: 'pkg',
      selectorRange: '>=2.0.0 <3.0.0',
    });
    expect(parseOverrideKey('parent > pkg@>=1.0.0 <2.0.0')).toEqual({
      packageName: 'pkg',
      selectorRange: '>=1.0.0 <2.0.0',
    });
    expect(parseOverrideKey('pkg@>1.0.0')).toEqual({
      packageName: 'pkg',
      selectorRange: '>1.0.0',
    });
    expect(parseOverrideKey('pkg@>=1.0.0 || >2.0.0')).toEqual({
      packageName: 'pkg',
      selectorRange: '>=1.0.0 || >2.0.0',
    });
    expect(parseOverrideKey('pkg@<2.0.0 >1.0.0')).toEqual({
      packageName: 'pkg',
      selectorRange: '<2.0.0 >1.0.0',
    });
    expect(parseOverrideKey('pkg@ > 1.0.0')).toEqual({
      packageName: 'pkg',
      selectorRange: '> 1.0.0',
    });
  });

  it('returns null for empty or malformed keys', () => {
    expect(parseOverrideKey('')).toBeNull();
    expect(parseOverrideKey('@scope')).toBeNull();
    expect(parseOverrideKey('@scope/')).toBeNull();
    expect(parseOverrideKey('@scope/@1.0.0')).toBeNull();
    expect(parseOverrideKey('pkg@')).toBeNull();
    expect(parseOverrideKey('@> ')).toBeNull();
    expect(parseOverrideKey('=1.1.0 <2.0.8')).toBeNull();
    expect(parseOverrideKey('bad pkg@>=1.0.0')).toBeNull();
  });
});

describe('parsePnpmOverrides', () => {
  it('parses valid overrides and skips $refs, invalid ranges, non-strings, and malformed keys', () => {
    const raw = JSON.stringify({
      pnpm: {
        overrides: {
          'protobufjs@<7.6.5': '>=7.6.5 <8.0.0',
          undici: '^6.29.1',
          '@hono/node-server@<2.0.10': ' >=2.0.10 <3.0.0 ',
          'ref-pkg': '$ref-pkg',
          'bad-range': 'not-a-semver-range',
          'empty-range': '   ',
          'non-string': 123,
          '@broken': '>=1.0.0 <2.0.0',
          'missing-selector@': '>=1.0.0 <2.0.0',
        },
      },
    });

    expect(parsePnpmOverrides(raw)).toEqual([
      {
        key: 'protobufjs@<7.6.5',
        packageName: 'protobufjs',
        selectorRange: '<7.6.5',
        targetRange: '>=7.6.5 <8.0.0',
      },
      {
        key: 'undici',
        packageName: 'undici',
        targetRange: '^6.29.1',
      },
      {
        key: '@hono/node-server@<2.0.10',
        packageName: '@hono/node-server',
        selectorRange: '<2.0.10',
        targetRange: '>=2.0.10 <3.0.0',
      },
    ]);
  });

  it('fails soft to an empty list on invalid JSON or missing pnpm.overrides sections', () => {
    expect(parsePnpmOverrides('{ invalid json')).toEqual([]);
    expect(parsePnpmOverrides(JSON.stringify({}))).toEqual([]);
    expect(parsePnpmOverrides(JSON.stringify({ pnpm: {} }))).toEqual([]);
    expect(parsePnpmOverrides(JSON.stringify({ pnpm: { overrides: null } }))).toEqual([]);
    expect(parsePnpmOverrides(JSON.stringify({ pnpm: { overrides: [] } }))).toEqual([]);
  });

  it('parses real root package.json >= selector entries with exact package names and ranges', () => {
    const raw = JSON.stringify({
      pnpm: {
        overrides: {
          'proxy-addr@>=1.1.0 <2.0.8': '>=2.0.8 <3.0.0',
          'minimatch@>=7.0.0 <11.0.10': '>=11.0.10 <12.0.0',
          'protobufjs@>=8.0.0 <8.0.1': '>=8.0.1 <9.0.0',
        },
      },
    });

    expect(parsePnpmOverrides(raw)).toEqual([
      {
        key: 'proxy-addr@>=1.1.0 <2.0.8',
        packageName: 'proxy-addr',
        selectorRange: '>=1.1.0 <2.0.8',
        targetRange: '>=2.0.8 <3.0.0',
      },
      {
        key: 'minimatch@>=7.0.0 <11.0.10',
        packageName: 'minimatch',
        selectorRange: '>=7.0.0 <11.0.10',
        targetRange: '>=11.0.10 <12.0.0',
      },
      {
        key: 'protobufjs@>=8.0.0 <8.0.1',
        packageName: 'protobufjs',
        selectorRange: '>=8.0.0 <8.0.1',
        targetRange: '>=8.0.1 <9.0.0',
      },
    ]);
  });

  it('parses every valid semver override in the real repo root package.json', () => {
    const rootPkgPath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      '../../../../package.json'
    );
    const raw = readFileSync(rootPkgPath, 'utf-8');
    const parsed = JSON.parse(raw) as { pnpm?: { overrides?: Record<string, unknown> } };
    const rawOverrides = parsed.pnpm?.overrides ?? {};
    const expectedCount = Object.values(rawOverrides).filter(
      value =>
        typeof value === 'string' &&
        value.trim().length > 0 &&
        !value.trim().startsWith('$') &&
        validRange(value.trim()) !== null
    ).length;

    const entries = parsePnpmOverrides(raw);
    expect(expectedCount).toBeGreaterThan(0);
    expect(entries).toHaveLength(expectedCount);
    for (const entry of entries) {
      expect(entry.packageName).toMatch(/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/);
    }
  });
});

describe('findBlockingOverrides', () => {
  it('flags an override whose major, 0.x minor, caret, or exclusive cap is crossed by firstPatched', () => {
    const majorOverride: OverrideEntry = {
      key: 'protobufjs@<7.6.5',
      packageName: 'protobufjs',
      selectorRange: '<7.6.5',
      targetRange: '>=7.6.5 <8.0.0',
    };
    expect(
      findBlockingOverrides(
        { package: 'protobufjs', vulnerableRange: '< 8.0.0', firstPatched: '8.0.0' },
        [majorOverride],
        ['7.6.5'],
        ['7.6.5']
      )
    ).toEqual([{ key: 'protobufjs@<7.6.5', range: '>=7.6.5 <8.0.0' }]);

    const zeroXOverride: OverrideEntry = {
      key: 'sharp@<0.35.5',
      packageName: 'sharp',
      selectorRange: '<0.35.5',
      targetRange: '>=0.35.5 <0.36.0',
    };
    expect(
      findBlockingOverrides(
        { package: 'sharp', vulnerableRange: '< 0.36.0', firstPatched: '0.36.0' },
        [zeroXOverride],
        ['0.35.5'],
        ['0.35.5']
      )
    ).toEqual([{ key: 'sharp@<0.35.5', range: '>=0.35.5 <0.36.0' }]);

    const caretOverride: OverrideEntry = {
      key: 'undici',
      packageName: 'undici',
      targetRange: '^6.29.1',
    };
    expect(
      findBlockingOverrides(
        { package: 'undici', vulnerableRange: '< 7.0.0', firstPatched: '7.0.0' },
        [caretOverride],
        ['6.29.1'],
        ['6.29.1']
      )
    ).toEqual([{ key: 'undici', range: '^6.29.1' }]);

    // Prerelease fix above an exclusive upper bound still crosses the cap.
    expect(
      findBlockingOverrides(
        { package: 'protobufjs', vulnerableRange: '< 8.0.0', firstPatched: '8.0.0-alpha.1' },
        [majorOverride],
        ['7.6.5'],
        ['7.6.5']
      )
    ).toEqual([{ key: 'protobufjs@<7.6.5', range: '>=7.6.5 <8.0.0' }]);
  });

  it('returns empty when firstPatched stays inside the cap, the cap is unbounded, or firstPatched is null/invalid', () => {
    const capped: OverrideEntry = {
      key: 'protobufjs@<7.6.5',
      packageName: 'protobufjs',
      selectorRange: '<7.6.5',
      targetRange: '>=7.6.5 <8.0.0',
    };
    const unbounded: OverrideEntry = {
      key: 'protobufjs@<7.6.5',
      packageName: 'protobufjs',
      selectorRange: '<7.6.5',
      targetRange: '>=7.6.5',
    };

    expect(
      findBlockingOverrides(
        { package: 'protobufjs', vulnerableRange: '< 7.9.0', firstPatched: '7.9.0' },
        [capped],
        ['7.6.5'],
        ['7.6.5']
      )
    ).toEqual([]);
    expect(
      findBlockingOverrides(
        { package: 'protobufjs', vulnerableRange: '< 8.0.0', firstPatched: '8.0.0' },
        [unbounded],
        ['7.6.5'],
        ['7.6.5']
      )
    ).toEqual([]);
    expect(
      findBlockingOverrides(
        { package: 'protobufjs', vulnerableRange: '< 8.0.0', firstPatched: null },
        [capped],
        ['7.6.5'],
        ['7.6.5']
      )
    ).toEqual([]);
    expect(
      findBlockingOverrides(
        { package: 'protobufjs', vulnerableRange: '< 8.0.0', firstPatched: 'not-a-ver' },
        [capped],
        ['7.6.5'],
        ['7.6.5']
      )
    ).toEqual([]);
  });

  it('isolates multi-major overrides so an unrelated major cap does not block another major advisory', () => {
    const protoOverrides: OverrideEntry[] = [
      {
        key: 'protobufjs@<7.6.5',
        packageName: 'protobufjs',
        selectorRange: '<7.6.5',
        targetRange: '>=7.6.5 <8.0.0',
      },
      {
        key: 'protobufjs@>=8.0.0 <8.0.1',
        packageName: 'protobufjs',
        selectorRange: '>=8.0.0 <8.0.1',
        targetRange: '>=8.0.1 <9.0.0',
      },
    ];
    expect(
      findBlockingOverrides(
        { package: 'protobufjs', vulnerableRange: '>= 8.0.0, < 8.0.5', firstPatched: '8.0.5' },
        protoOverrides,
        ['8.0.1'],
        ['8.0.1']
      )
    ).toEqual([]);

    const minimatchV3: OverrideEntry = {
      key: 'minimatch@<3.1.4',
      packageName: 'minimatch',
      selectorRange: '<3.1.4',
      targetRange: '>=3.1.4 <4.0.0',
    };
    expect(
      findBlockingOverrides(
        { package: 'minimatch', vulnerableRange: '>= 11.0.0, < 11.0.11', firstPatched: '11.0.11' },
        [minimatchV3],
        ['11.0.10'],
        ['11.0.10']
      )
    ).toEqual([]);
    expect(
      findBlockingOverrides(
        { package: 'minimatch', vulnerableRange: '< 4.0.0', firstPatched: '4.0.0' },
        [minimatchV3],
        ['3.1.4'],
        ['3.1.4']
      )
    ).toEqual([{ key: 'minimatch@<3.1.4', range: '>=3.1.4 <4.0.0' }]);
  });

  it('flags a stale lockfile copy matching selectorRange even if below targetRange', () => {
    const entry: OverrideEntry = {
      key: 'foo@<6.5.0',
      packageName: 'foo',
      selectorRange: '<6.5.0',
      targetRange: '>=6.5.0 <7.0.0',
    };
    expect(
      findBlockingOverrides(
        { package: 'foo', vulnerableRange: '< 7.0.0', firstPatched: '7.0.0' },
        [entry],
        ['6.2.0'],
        ['6.2.0']
      )
    ).toEqual([{ key: 'foo@<6.5.0', range: '>=6.5.0 <7.0.0' }]);
  });

  it('returns empty when the lockfile already resolves only patched versions', () => {
    const entry: OverrideEntry = {
      key: 'protobufjs@<7.6.5',
      packageName: 'protobufjs',
      selectorRange: '<7.6.5',
      targetRange: '>=7.6.5 <8.0.0',
    };
    expect(
      findBlockingOverrides(
        { package: 'protobufjs', vulnerableRange: '< 8.0.0', firstPatched: '8.0.0' },
        [entry],
        ['8.0.0'],
        []
      )
    ).toEqual([]);
  });

  it('falls back to range intersection when the lockfile is absent and fails closed on unparseable vulnerableRange', () => {
    const v7Override: OverrideEntry = {
      key: 'protobufjs@<7.6.5',
      packageName: 'protobufjs',
      selectorRange: '<7.6.5',
      targetRange: '>=7.6.5 <8.0.0',
    };

    expect(
      findBlockingOverrides(
        { package: 'protobufjs', vulnerableRange: '>= 7.0.0, < 8.0.0', firstPatched: '8.0.0' },
        [v7Override],
        [],
        []
      )
    ).toEqual([{ key: 'protobufjs@<7.6.5', range: '>=7.6.5 <8.0.0' }]);

    expect(
      findBlockingOverrides(
        { package: 'protobufjs', vulnerableRange: '>= 8.0.0, < 8.0.5', firstPatched: '8.0.5' },
        [v7Override],
        [],
        []
      )
    ).toEqual([]);

    expect(
      findBlockingOverrides(
        { package: 'protobufjs', vulnerableRange: 'not a valid range', firstPatched: '8.0.0' },
        [v7Override],
        [],
        []
      )
    ).toEqual([]);
  });
});
