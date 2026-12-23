import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkNowCaps, parseSectionCaps, type SectionCap } from './backlogNowCaps.js';

describe('parseSectionCaps', () => {
  it('counts top-level items per capped section and ignores uncapped headings', () => {
    const md = [
      '### 🚨 Production Issues',
      '- one prod bug',
      '### 🎯 Current Focus (max 3)',
      '1. epic item',
      '2. another',
      '### ⚡ Quick Wins (max 5)',
      '- a',
      '- b',
      '- c',
    ].join('\n');

    const caps: SectionCap[] = parseSectionCaps(md);
    // Production Issues has no (max N) → not tracked
    expect(caps.map(c => c.section)).toEqual(['🎯 Current Focus (max 3)', '⚡ Quick Wins (max 5)']);
    expect(caps[0]).toMatchObject({ cap: 3, count: 2 });
    expect(caps[1]).toMatchObject({ cap: 5, count: 3 });
  });

  it('does not count indented sub-bullets or prose lines', () => {
    const md = [
      '### 📥 Untriaged (max 10)',
      '_intro prose, not an item_',
      '- real item',
      '  - indented sub-bullet (not counted)',
    ].join('\n');
    const [cap] = parseSectionCaps(md);
    expect(cap).toMatchObject({ cap: 10, count: 1 });
  });
});

describe('checkNowCaps', () => {
  const tempDirs: string[] = [];

  function makeRoot(nowMd?: string): string {
    const root = mkdtempSync(join(tmpdir(), 'backlog-now-caps-'));
    tempDirs.push(root);
    if (nowMd !== undefined) {
      mkdirSync(join(root, 'planning'), { recursive: true });
      writeFileSync(join(root, 'planning/now.md'), nowMd, 'utf-8');
    }
    return root;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('reports missing planning/now.md', () => {
    const root = makeRoot();
    expect(checkNowCaps(root)).toEqual(['planning/now.md not found']);
  });

  it('passes when sections are under or exactly at their cap', () => {
    const root = makeRoot(
      [
        '### 🎯 Current Focus (max 3)',
        '1. one',
        '2. two',
        '### ⚡ Quick Wins (max 2)',
        '- a',
        '- b',
      ].join('\n')
    );
    expect(checkNowCaps(root)).toEqual([]);
  });

  it('flags only sections exceeding their declared cap', () => {
    const root = makeRoot(
      [
        '### 🎯 Current Focus (max 2)',
        '1. one',
        '2. two',
        '### ⚡ Quick Wins (max 2)',
        '- a',
        '- b',
        '- c',
        '### 📥 Untriaged (max 1)',
        '- x',
        '- y',
      ].join('\n')
    );
    expect(checkNowCaps(root)).toEqual([
      'now.md: "⚡ Quick Wins (max 2)" has 3 items (cap 2)',
      'now.md: "📥 Untriaged (max 1)" has 2 items (cap 1)',
    ]);
  });
});
