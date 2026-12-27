/**
 * Pure check functions for `docs/self-hosting.md`, wired into `guard:readme`.
 *
 * Keeps four claims honest against the repo:
 * 1. Every fenced root `pnpm <script>` names a real root `package.json` script.
 * 2. Every fenced `pnpm --filter <pkg> <script>` names a real workspace package and script.
 * 3. Every env var in the guide's Markdown tables exists in `.env.example` (active or commented).
 * 4. Every relative link/anchor resolves (paths resolved relative to `docs/`).
 */

import {
  checkFencedScripts,
  checkLinks,
  classifyLines,
  stripFencedBlocks,
} from './check-readme-classes.js';

const SHELL_FENCE_TAGS = new Set(['bash', 'sh', 'shell', 'zsh']);
const ENV_EXAMPLE_KEY = /^#?\s*([A-Z][A-Z0-9_]*)=/;
const TABLE_ENV_ROW = /^\|\s*`([A-Z][A-Z0-9_]*)`\s*\|/;
const FILTER_COMMAND = /^pnpm\s+--filter\s+(\S+)\s+([a-zA-Z0-9:_-]+)/;

export interface SelfHostingGuideFacts {
  rootScripts: Record<string, unknown>;
  workspaceScriptsByName: Record<string, Record<string, unknown>>;
  envExampleKeys: Set<string>;
  fileExists: (docsRelativePath: string) => boolean;
}

/** Active (`KEY=`) and commented (`# KEY=`) env var keys declared in `.env.example`. */
export function extractEnvExampleKeys(envExample: string): Set<string> {
  const keys = new Set<string>();
  for (const line of envExample.split('\n')) {
    const match = ENV_EXAMPLE_KEY.exec(line.trim());
    if (match !== null) {
      keys.add(match[1]);
    }
  }
  return keys;
}

/** Backticked `UPPER_SNAKE_CASE` env var names from the first column of Markdown tables. */
export function extractTableEnvVars(guide: string): string[] {
  const vars: string[] = [];
  const seen = new Set<string>();
  for (const line of stripFencedBlocks(guide)) {
    const match = TABLE_ENV_ROW.exec(line.trim());
    if (match !== null && !seen.has(match[1])) {
      seen.add(match[1]);
      vars.push(match[1]);
    }
  }
  return vars;
}

/** `pnpm --filter <pkg> <script>` invocations inside shell-tagged code fences. */
export function extractWorkspaceFilterScripts(guide: string): { filter: string; script: string }[] {
  const commands: { filter: string; script: string }[] = [];
  const seen = new Set<string>();
  for (const entry of classifyLines(guide)) {
    if (!entry.fenced || entry.tag === null || !SHELL_FENCE_TAGS.has(entry.tag)) {
      continue;
    }
    const hashIdx = entry.line.search(/\s#/);
    const line = (hashIdx === -1 ? entry.line : entry.line.slice(0, hashIdx)).trim();
    const match = FILTER_COMMAND.exec(line);
    if (match === null) {
      continue;
    }
    const key = `${match[1]}::${match[2]}`;
    if (!seen.has(key)) {
      seen.add(key);
      commands.push({ filter: match[1], script: match[2] });
    }
  }
  return commands;
}

/** Validate `docs/self-hosting.md` against root/workspace scripts, `.env.example`, and links. */
export function checkSelfHostingGuide(guide: string, facts: SelfHostingGuideFacts): string[] {
  const findings: string[] = [];

  for (const finding of checkFencedScripts(guide, facts.rootScripts)) {
    findings.push(`docs/self-hosting.md: ${finding}`);
  }

  for (const { filter, script } of extractWorkspaceFilterScripts(guide)) {
    const pkgScripts = facts.workspaceScriptsByName[filter];
    if (pkgScripts === undefined) {
      findings.push(
        `docs/self-hosting.md: fenced \`pnpm --filter ${filter} ${script}\` names unknown workspace package "${filter}"`
      );
      continue;
    }
    if (!Object.hasOwn(pkgScripts, script)) {
      findings.push(
        `docs/self-hosting.md: fenced \`pnpm --filter ${filter} ${script}\` has no matching "${script}" script in ${filter}`
      );
    }
  }

  for (const envVar of extractTableEnvVars(guide)) {
    if (!facts.envExampleKeys.has(envVar)) {
      findings.push(
        `docs/self-hosting.md: env table references \`${envVar}\`, which is missing from .env.example`
      );
    }
  }

  for (const finding of checkLinks(guide, facts.fileExists)) {
    findings.push(`docs/self-hosting.md: ${finding.replace(/^README /, '')}`);
  }

  return findings;
}
