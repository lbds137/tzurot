/**
 * Pins the `sig_matched()` bash helper extracted verbatim from
 * `.github/workflows/claude-code-review.yml`'s `zai-fallback-gate` step.
 *
 * Ensures numeric signatures match compact JSON (`{"status":401}`,
 * `status:429`), whitespace, and start-of-line forms while rejecting request IDs
 * and word-boundary substrings, and that grep errors (`rc > 1`) propagate
 * instead of silently collapsing to "no match" under `set -e`.
 */

import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const workflowPath = path.join(repoRoot, '.github/workflows/claude-code-review.yml');

interface WorkflowStep {
  id?: unknown;
  name?: unknown;
  run?: unknown;
}

interface WorkflowFile {
  jobs?: Record<string, { steps?: WorkflowStep[] }>;
}

function loadZaiFallbackDefinitions(): string {
  const workflow = parseYaml(readFileSync(workflowPath, 'utf-8')) as WorkflowFile;
  const steps = Object.values(workflow.jobs ?? {}).flatMap(job => job.steps ?? []);
  const step = steps.find(s => s.id === 'zai-fallback-gate');
  if (!step || typeof step.run !== 'string') {
    throw new Error('Could not find zai-fallback-gate step run script in workflow YAML');
  }

  const runScript = step.run;
  const quotaStart = runScript.indexOf("QUOTA_SIGNS='");
  const authStart = runScript.indexOf("AUTH_SIGNS='");
  const fnStart = runScript.indexOf('sig_matched() {');
  if (quotaStart === -1 || authStart === -1 || fnStart === -1) {
    throw new Error('Could not locate QUOTA_SIGNS, AUTH_SIGNS, or sig_matched() in workflow step');
  }

  const fnEnd = runScript.indexOf('\n}', fnStart);
  if (fnEnd === -1) {
    throw new Error('Could not locate closing brace of sig_matched() in workflow step');
  }

  return runScript.slice(quotaStart, fnEnd + 2);
}

const definitions = loadZaiFallbackDefinitions();

const runnerScript = [
  definitions,
  'list_name="$1"',
  'input_text="$2"',
  'case "$list_name" in',
  '  AUTH_SIGNS)  sigs="$AUTH_SIGNS" ;;',
  '  QUOTA_SIGNS) sigs="$QUOTA_SIGNS" ;;',
  '  *) echo "unknown list: $list_name" >&2; exit 64 ;;',
  'esac',
  'rc=0',
  'matched=$(sig_matched "$sigs" "$input_text") || rc=$?',
  'printf "%s" "$matched"',
  'exit "$rc"',
].join('\n');

interface SigMatchResult {
  status: number;
  matched: string;
}

function runSigMatched(
  listName: 'AUTH_SIGNS' | 'QUOTA_SIGNS',
  inputText: string,
  envOverrides?: NodeJS.ProcessEnv
): SigMatchResult {
  try {
    const stdout = execFileSync(
      'bash',
      ['-euo', 'pipefail', '-c', runnerScript, '--', listName, inputText],
      {
        encoding: 'utf-8',
        env: envOverrides ? { ...process.env, ...envOverrides } : process.env,
      }
    );
    return { status: 0, matched: stdout };
  } catch (err) {
    const execErr = err as { status?: number | null; stdout?: string | Buffer };
    const status = execErr.status ?? -1;
    const matched = typeof execErr.stdout === 'string' ? execErr.stdout : '';
    return { status, matched };
  }
}

describe('claude-code-review sig_matched helper', () => {
  describe('numeric signatures — matching forms', () => {
    it.each([
      ['compact JSON number 401', 'AUTH_SIGNS', '{"status":401}', '401'],
      ['spaced JSON number 401', 'AUTH_SIGNS', '{"status": 401}', '401'],
      ['compact JSON quoted string 401', 'AUTH_SIGNS', '{"status":"401"}', '401'],
      ['spaced JSON quoted string 403', 'AUTH_SIGNS', '{"status": "403"}', '403'],
      ['bare colon-prefixed 429', 'QUOTA_SIGNS', 'status:429', '429'],
      ['colon-space trailing comma 429', 'QUOTA_SIGNS', 'status: 429,', '429'],
      ['HTTP whitespace prefix 429', 'QUOTA_SIGNS', 'HTTP 429', '429'],
      ['error punctuation suffix 429', 'QUOTA_SIGNS', 'error 429.', '429'],
      ['start-of-line 401', 'AUTH_SIGNS', '401 Unauthorized', '401'],
      ['exact bare 429', 'QUOTA_SIGNS', '429', '429'],
    ] as const)('matches %s', (_label, listName, input, expected) => {
      const result = runSigMatched(listName, input);
      expect(result).toEqual({ status: 0, matched: expected });
    });
  });

  describe('numeric signatures — rejected word/id substrings', () => {
    it.each([
      ['underscore + alpha suffix', 'QUOTA_SIGNS', 'req_429abc'],
      ['leading digits inside id', 'QUOTA_SIGNS', 'req_01429abc'],
      ['hyphen prefix', 'QUOTA_SIGNS', 'req-429'],
      ['hyphen suffix', 'QUOTA_SIGNS', '429-retry'],
      ['underscore suffix', 'QUOTA_SIGNS', '429_foo'],
      ['leading digit', 'AUTH_SIGNS', '1401'],
      ['trailing digit', 'AUTH_SIGNS', '4010'],
      ['colon followed by trailing alpha', 'AUTH_SIGNS', 'id:401a'],
    ] as const)('rejects %s (%s)', (_label, listName, input) => {
      const result = runSigMatched(listName, input);
      expect(result).toEqual({ status: 1, matched: '' });
    });
  });

  describe('non-numeric fixed-string signatures', () => {
    it('matches AUTH_SIGNS case-insensitively', () => {
      expect(runSigMatched('AUTH_SIGNS', 'INVALID API KEY provided')).toEqual({
        status: 0,
        matched: 'invalid api key',
      });
    });

    it('matches QUOTA_SIGNS case-insensitively', () => {
      expect(runSigMatched('QUOTA_SIGNS', 'Rate Limit exceeded for account')).toEqual({
        status: 0,
        matched: 'rate limit',
      });
    });

    it('returns exit 1 for benign text', () => {
      expect(runSigMatched('AUTH_SIGNS', 'Review completed cleanly')).toEqual({
        status: 1,
        matched: '',
      });
      expect(runSigMatched('QUOTA_SIGNS', 'Review completed cleanly')).toEqual({
        status: 1,
        matched: '',
      });
    });
  });

  describe('grep error propagation under set -e', () => {
    it('returns grep exit status > 1 instead of collapsing to no-match', () => {
      const stubDir = mkdtempSync(path.join(tmpdir(), 'tzurot-sig-matched-grep-'));
      try {
        const grepStub = path.join(stubDir, 'grep');
        writeFileSync(grepStub, '#!/bin/sh\nexit 2\n', 'utf-8');
        chmodSync(grepStub, 0o755);

        const result = runSigMatched('AUTH_SIGNS', 'anything', {
          PATH: `${stubDir}:${process.env.PATH ?? ''}`,
        });
        expect(result).toEqual({ status: 2, matched: '' });
      } finally {
        rmSync(stubDir, { recursive: true, force: true });
      }
    });
  });
});
