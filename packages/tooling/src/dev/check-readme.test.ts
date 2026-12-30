/**
 * Tests for the README drift guard's filesystem-facts gatherer.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { findReadmeDrift, listContextMenuNames } from './check-readme.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../..');

describe('findReadmeDrift', () => {
  let tempRoot: string | undefined;

  afterEach(() => {
    if (tempRoot !== undefined) {
      rmSync(tempRoot, { recursive: true, force: true });
      tempRoot = undefined;
    }
  });

  it('is green against the real repo (the README agrees with the repo it describes)', () => {
    expect(findReadmeDrift(REPO_ROOT)).toEqual({
      projectStructure: [],
      prerequisites: [],
      fencedScripts: [],
      slashCommands: [],
      links: [],
      selfHostingGuide: [],
    });
  });

  it('reports missing CONTRIBUTING.md, docs/architecture.md, docs/self-hosting.md, and .env.example as findings instead of throwing ENOENT', () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'check-readme-missing-'));
    mkdirSync(join(tempRoot, 'services/bot-client/src/commands'), { recursive: true });
    mkdirSync(join(tempRoot, 'packages'), { recursive: true });
    writeFileSync(join(tempRoot, 'README.md'), '# Test\n', 'utf-8');
    writeFileSync(join(tempRoot, 'package.json'), JSON.stringify({ engines: {}, scripts: {} }));

    const drift = findReadmeDrift(tempRoot);
    expect(drift.projectStructure).toEqual(['CONTRIBUTING.md is missing']);
    expect(drift.links).toEqual(['docs/architecture.md is missing']);
    expect(drift.selfHostingGuide).toEqual([
      'docs/self-hosting.md is missing',
      '.env.example is missing',
    ]);
  });

  it('checks Project Structure, fenced scripts, and links in CONTRIBUTING.md and relative links in docs/architecture.md', () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'check-readme-contributing-'));
    mkdirSync(join(tempRoot, 'services/bot-client/src/commands'), { recursive: true });
    mkdirSync(join(tempRoot, 'packages/common-types'), { recursive: true });
    mkdirSync(join(tempRoot, 'packages/tooling'), { recursive: true });
    mkdirSync(join(tempRoot, 'docs'), { recursive: true });

    writeFileSync(
      join(tempRoot, 'package.json'),
      JSON.stringify({
        engines: { node: '>=24.0.0', pnpm: '>=10.0.0' },
        scripts: { dev: 'echo dev' },
      }),
      'utf-8'
    );
    writeFileSync(
      join(tempRoot, 'README.md'),
      [
        '# Test',
        '',
        '### Prerequisites',
        '',
        '- Node.js 24',
        '- pnpm 10+',
        '',
        '### Slash Commands',
      ].join('\n'),
      'utf-8'
    );
    writeFileSync(
      join(tempRoot, 'CONTRIBUTING.md'),
      [
        '# Contributing',
        '',
        '## Project Structure',
        '',
        '- **`services/`** — Microservices',
        '  - `bot-client/` — Discord bot',
        '- **`packages/`** — Shared code',
        '  - `common-types/` — Shared types',
        '',
        '```bash',
        'pnpm nonexistent-script',
        '```',
        '',
        'See [Missing](docs/missing-from-contributing.md).',
      ].join('\n'),
      'utf-8'
    );
    writeFileSync(
      join(tempRoot, 'docs/architecture.md'),
      [
        '# Architecture',
        '',
        'Valid link: [Self Hosting](self-hosting.md).',
        'Broken link: [Missing](reference/does-not-exist.md).',
      ].join('\n'),
      'utf-8'
    );
    writeFileSync(join(tempRoot, 'docs/self-hosting.md'), '# Self Hosting\n', 'utf-8');
    writeFileSync(join(tempRoot, '.env.example'), '# Example\n', 'utf-8');

    const drift = findReadmeDrift(tempRoot);
    expect(drift).toEqual({
      projectStructure: [
        "packages/tooling/ exists on disk but is not listed under packages/ in CONTRIBUTING.md's Project Structure",
      ],
      prerequisites: [],
      fencedScripts: [
        'CONTRIBUTING.md: fenced `pnpm nonexistent-script` has no matching "nonexistent-script" key in package.json scripts',
      ],
      slashCommands: [],
      links: [
        'CONTRIBUTING.md link target "docs/missing-from-contributing.md" does not resolve to a file or directory',
        'docs/architecture.md link target "reference/does-not-exist.md" does not resolve to a file or directory',
      ],
      selfHostingGuide: [],
    });
  });
});

describe('listContextMenuNames', () => {
  let tempRoot: string | undefined;

  afterEach(() => {
    if (tempRoot !== undefined) {
      rmSync(tempRoot, { recursive: true, force: true });
      tempRoot = undefined;
    }
  });

  it('collects every `.setName(...)` in a single command module file, sorted', () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'check-readme-'));
    const commandsDir = join(tempRoot, 'services/bot-client/src/commands');
    mkdirSync(commandsDir, { recursive: true });
    writeFileSync(
      join(commandsDir, 'inspect.ts'),
      [
        "const menuB = new ContextMenuCommandBuilder().setName('B');",
        "const menuA = new ContextMenuCommandBuilder().setName('A');",
      ].join('\n'),
      'utf-8'
    );

    expect(listContextMenuNames(tempRoot)).toEqual(['A', 'B']);
  });

  it('ignores a slash-command option builder `.setName(...)` that is not a context-menu builder', () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'check-readme-'));
    const commandsDir = join(tempRoot, 'services/bot-client/src/commands');
    mkdirSync(commandsDir, { recursive: true });
    writeFileSync(
      join(commandsDir, 'mixed.ts'),
      [
        "const menu = new ContextMenuCommandBuilder().setName('Menu A');",
        "builder.addStringOption(o => o.setName('opt'));",
      ].join('\n'),
      'utf-8'
    );

    expect(listContextMenuNames(tempRoot)).toEqual(['Menu A']);
  });

  it("matches the real repo's message context-menu commands", () => {
    expect(listContextMenuNames(REPO_ROOT)).toEqual([
      'Chime In',
      'Edit Character',
      'Edit Response',
      'Inspect Message',
      'Reroll',
      'Transcribe Voice Message',
      'View Reasoning',
    ]);
  });

  it('reports names reachable through a chained builder, not a later deferred `.setName(...)` call', () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'check-readme-'));
    const commandsDir = join(tempRoot, 'services/bot-client/src/commands');
    mkdirSync(commandsDir, { recursive: true });
    writeFileSync(
      join(commandsDir, 'deferred.ts'),
      [
        'const a = new ContextMenuCommandBuilder();',
        "const b = new ContextMenuCommandBuilder().setName('B');",
        "a.setName('A');",
      ].join('\n'),
      'utf-8'
    );

    // `b`'s name is set in the same chained expression as its `new
    // ContextMenuCommandBuilder()` call, so the scan finds it. `a`'s name is
    // set by a separate, non-chained statement afterward — a shape the scan
    // does not claim to see.
    expect(listContextMenuNames(tempRoot)).toEqual(['B']);
  });
});
