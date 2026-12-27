/**
 * Pure parser extracting repo-relative `COPY` source paths from a Dockerfile.
 */

import { UsageError } from '../utils/errors.js';

const PARSER_DIRECTIVE_PATTERN = /^#\s*(?:escape|syntax)\s*=/i;
const HEREDOC_PATTERN = /<<-?\s*["']?[A-Za-z_]/;
const ALLOWED_COPY_FLAG_PATTERN = /^--(?:chown=.+|chmod=.+|link(?:=(?:true|false))?)$/;

export function stripTrailingSlash(sourcePath: string): string {
  let cleaned = sourcePath;
  while (cleaned.length > 1 && cleaned.endsWith('/')) {
    cleaned = cleaned.slice(0, -1);
  }
  return cleaned;
}

function validateCopySourceToken(source: string, rawLine: string): void {
  if (/[*?[$]/.test(source)) {
    throw new UsageError(
      `Unsupported wildcard or variable in Dockerfile COPY source "${source}": ${rawLine}`
    );
  }
  if (/["'\\]/.test(source)) {
    throw new UsageError(
      `Unsupported quote or backslash in Dockerfile COPY source "${source}": ${rawLine}`
    );
  }
  if (source.startsWith('/')) {
    throw new UsageError(`Unsupported absolute Dockerfile COPY source "${source}": ${rawLine}`);
  }
  const cleanSource = stripTrailingSlash(source);
  if (
    source === '.' ||
    source === './' ||
    cleanSource.split('/').some(segment => segment.startsWith('.'))
  ) {
    throw new UsageError(
      `Unsupported dot-path Dockerfile COPY source "${source}" (not matched by "**"): ${rawLine}`
    );
  }
}

/** Split a raw line on a trailing line-continuation backslash. */
function splitContinuation(rawLine: string): { continues: boolean; body: string } {
  const rtrimmed = rawLine.trimEnd();
  if (rtrimmed.endsWith('\\')) {
    return { continues: true, body: rtrimmed.slice(0, -1).trim() };
  }
  return { continues: false, body: rawLine.trim() };
}

/** Consume one line while a continuation is pending; returns the new pending text. */
function continueLogicalLine(pending: string, rawLine: string, out: string[]): string | null {
  const trimmed = rawLine.trim();
  if (trimmed.length === 0 || trimmed.startsWith('#')) {
    return pending;
  }
  const { continues, body } = splitContinuation(rawLine);
  const joined = body.length > 0 ? `${pending} ${body}` : pending;
  if (continues) {
    return joined;
  }
  out.push(joined.trim());
  return null;
}

function assertNotParserDirective(trimmedComment: string): void {
  if (PARSER_DIRECTIVE_PATTERN.test(trimmedComment)) {
    throw new UsageError(`Unsupported Dockerfile parser directive: ${trimmedComment}`);
  }
}

function joinLogicalLines(text: string): string[] {
  const logicalLines: string[] = [];
  let pending: string | null = null;
  let seenInstruction = false;

  for (const rawLine of text.split(/\r?\n/)) {
    if (pending !== null) {
      pending = continueLogicalLine(pending, rawLine, logicalLines);
      continue;
    }

    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      continue;
    }

    if (trimmed.startsWith('#')) {
      if (!seenInstruction) {
        assertNotParserDirective(trimmed);
      }
      continue;
    }

    seenInstruction = true;
    const { continues, body } = splitContinuation(rawLine);
    if (continues) {
      pending = body;
    } else {
      logicalLines.push(trimmed);
    }
  }

  if (pending !== null && pending.length > 0) {
    logicalLines.push(pending.trim());
  }

  return logicalLines;
}

function parseInstructionLine(rawLine: string): string[] {
  const trimmed = rawLine.trim();
  if (trimmed.length === 0 || trimmed.startsWith('#')) {
    return [];
  }

  const withoutArithmetic = trimmed.replace(/\$\(\([^)]*\)\)/g, '');
  if (HEREDOC_PATTERN.test(withoutArithmetic)) {
    throw new UsageError(`Unsupported heredoc instruction in Dockerfile: ${trimmed}`);
  }

  const tokens = trimmed.split(/\s+/);
  const instruction = tokens[0]?.toUpperCase();
  if (instruction === 'ADD' || instruction === 'ONBUILD') {
    throw new UsageError(`Unsupported ${instruction} instruction in Dockerfile: ${trimmed}`);
  }
  if (instruction !== 'COPY') {
    return [];
  }

  const args = tokens.slice(1);
  if (args.some(token => token.startsWith('--from='))) {
    return [];
  }

  for (const token of args) {
    if (token.startsWith('--') && !ALLOWED_COPY_FLAG_PATTERN.test(token)) {
      throw new UsageError(`Unsupported COPY flag "${token}" in Dockerfile: ${trimmed}`);
    }
  }

  const positional = args.filter(token => !token.startsWith('--'));
  if (positional[0]?.startsWith('[')) {
    throw new UsageError(`Unsupported JSON-array COPY instruction in Dockerfile: ${trimmed}`);
  }

  if (positional.length < 2) {
    throw new UsageError(`Malformed COPY instruction in Dockerfile: ${trimmed}`);
  }

  const copySources = positional.slice(0, -1);
  for (const source of copySources) {
    validateCopySourceToken(source, trimmed);
  }
  return copySources;
}

/**
 * Extract repo-relative source paths from every `COPY` instruction in `text`
 * that does not carry a `--from=` stage flag.
 *
 * Physical lines ending with `\` are joined into logical lines first (dropping
 * blank and comment lines inside a continuation), accepted `COPY` flags
 * (`--chown=…`, `--chmod=…`, `--link`, `--link=true|false`) are stripped,
 * comment lines are ignored, and all remaining tokens on each `COPY`
 * instruction except the final destination argument are returned in order.
 * Throws `UsageError` on Dockerfile or `COPY` shapes this parser refuses
 * (`# escape=` / `# syntax=` directives, heredocs, `ADD` / `ONBUILD`
 * instructions, unsupported `COPY` `--` flags such as `--parents` or
 * `--exclude=…`, JSON-array form, or glob, variable, quote, backslash,
 * absolute, or dot-path sources).
 */
export function parseDockerfileCopySources(text: string): string[] {
  return joinLogicalLines(text).flatMap(logicalLine => parseInstructionLine(logicalLine));
}
