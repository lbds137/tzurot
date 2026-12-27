/**
 * Unit tests for the `docs/self-hosting.md` honesty check functions.
 */

import { describe, expect, it } from 'vitest';
import {
  checkSelfHostingGuide,
  extractEnvExampleKeys,
  extractTableEnvVars,
  extractWorkspaceFilterScripts,
} from './check-self-hosting-guide.js';

describe('extractEnvExampleKeys', () => {
  it('captures active and commented KEY= declarations and ignores prose comments', () => {
    const envExample = [
      '# Section comment',
      'FOO=bar',
      '# BAR=baz',
      '#   BAZ_QUX=',
      '# Not a key: lowercase=1',
    ].join('\n');

    expect([...extractEnvExampleKeys(envExample)].sort()).toEqual(['BAR', 'BAZ_QUX', 'FOO']);
  });
});

describe('extractTableEnvVars', () => {
  it('extracts backticked UPPER_SNAKE_CASE vars from Markdown table first columns outside fences', () => {
    const guide = [
      '| Variable | Required | Notes |',
      '| --- | --- | --- |',
      '| `DISCORD_TOKEN` | Yes | Bot token |',
      '| `REDIS_IP_FAMILY` | Yes | Set 4 |',
      '| Stays on your host | Leaves your host |',
      '```bash',
      '| `IGNORED_IN_FENCE` | No | Should skip |',
      '```',
    ].join('\n');

    expect(extractTableEnvVars(guide)).toEqual(['DISCORD_TOKEN', 'REDIS_IP_FAMILY']);
  });
});

describe('extractWorkspaceFilterScripts', () => {
  it('extracts pnpm --filter/-F/= and run <script> lines from shell fences only', () => {
    const guide = [
      '```bash',
      'pnpm --filter @tzurot/bot-client deploy-commands # register',
      'pnpm --filter @tzurot/bot-client deploy-commands',
      'pnpm -F @tzurot/tooling build',
      'pnpm --filter=@tzurot/api-gateway start',
      'pnpm --filter @tzurot/ai-worker run dev',
      '```',
      '```text',
      'pnpm --filter @tzurot/ignored nope',
      '```',
    ].join('\n');

    expect(extractWorkspaceFilterScripts(guide)).toEqual([
      { filter: '@tzurot/bot-client', script: 'deploy-commands' },
      { filter: '@tzurot/tooling', script: 'build' },
      { filter: '@tzurot/api-gateway', script: 'start' },
      { filter: '@tzurot/ai-worker', script: 'dev' },
    ]);
  });
});

describe('checkSelfHostingGuide', () => {
  const baseFacts = {
    rootScripts: { build: 'turbo run build', ops: 'tsx cli.ts' },
    workspaceScriptsByName: {
      '@tzurot/bot-client': { 'deploy-commands': 'tsx scripts/deploy-commands.ts' },
    },
    envExampleKeys: new Set(['DISCORD_TOKEN', 'REDIS_URL']),
    fileExists: (rel: string) => rel === 'commands.md',
  };

  it('returns no findings for a guide whose commands, env vars, and links resolve', () => {
    const guide = [
      '# Self-Hosting',
      '## Setup',
      'See [Commands](commands.md) or [Setup](#setup).',
      '| Variable | Required | Notes |',
      '| --- | --- | --- |',
      '| `DISCORD_TOKEN` | Yes | Token |',
      '```bash',
      'pnpm build',
      'pnpm --filter @tzurot/bot-client deploy-commands',
      '```',
    ].join('\n');

    expect(checkSelfHostingGuide(guide, baseFacts)).toEqual([]);
  });

  it('skips --filter and -F lines in the root pnpm script check', () => {
    const guide = [
      '```bash',
      'pnpm --filter @tzurot/bot-client deploy-commands',
      'pnpm -F @tzurot/bot-client deploy-commands',
      'pnpm --filter=@tzurot/bot-client run deploy-commands',
      '```',
    ].join('\n');

    expect(checkSelfHostingGuide(guide, { ...baseFacts, rootScripts: {} })).toEqual([]);
  });

  it('labels link findings with docs/self-hosting.md instead of README', () => {
    const guide = 'See [Missing](missing.md) and [Bad](#nope).';
    const findings = checkSelfHostingGuide(guide, baseFacts);
    expect(findings).toEqual([
      'docs/self-hosting.md link target "missing.md" does not resolve to a file or directory',
      'docs/self-hosting.md link target "#nope" has no matching heading anchor',
    ]);
  });

  it('flags missing root script, workspace package/script, env var, and link', () => {
    const guide = [
      '# Self-Hosting',
      'See [Missing](missing.md) and [Bad](#nope).',
      '| Variable | Required | Notes |',
      '| --- | --- | --- |',
      '| `UNKNOWN_VAR` | Yes | Missing from example |',
      '```bash',
      'pnpm does-not-exist',
      'pnpm --filter @tzurot/missing run-it',
      'pnpm --filter @tzurot/bot-client missing-script',
      '```',
    ].join('\n');

    const findings = checkSelfHostingGuide(guide, baseFacts);
    expect(findings).toHaveLength(6);
    expect(findings.some(f => f.includes('pnpm does-not-exist'))).toBe(true);
    expect(findings.some(f => f.includes('unknown workspace package "@tzurot/missing"'))).toBe(
      true
    );
    expect(findings.some(f => f.includes('no matching "missing-script" script'))).toBe(true);
    expect(findings.some(f => f.includes('`UNKNOWN_VAR`'))).toBe(true);
    expect(findings.some(f => f.includes('missing.md'))).toBe(true);
    expect(findings.some(f => f.includes('#nope'))).toBe(true);
  });
});
