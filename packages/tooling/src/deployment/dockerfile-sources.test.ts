import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { UsageError } from '../utils/errors.js';
import { parseDockerfileCopySources } from './dockerfile-sources.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const WEBSITE_DOCKERFILE_PATH = path.join(REPO_ROOT, 'services/website/Dockerfile');
const FIXTURE_DOCKERFILE_REL =
  'packages/tooling/src/deployment/__fixtures__/watch-check/Dockerfile';
const FIXTURE_DOCKERFILE_PATH = path.join(REPO_ROOT, FIXTURE_DOCKERFILE_REL);

describe('parseDockerfileCopySources', () => {
  it('parses a single source COPY instruction', () => {
    expect(parseDockerfileCopySources('COPY docs/commands.md ./docs/commands.md')).toEqual([
      'docs/commands.md',
    ]);
  });

  it('parses multiple sources from a single COPY instruction', () => {
    expect(parseDockerfileCopySources('COPY a b c ./')).toEqual(['a', 'b', 'c']);
  });

  it('skips COPY instructions with --from= stage flags', () => {
    const dockerfile = [
      'COPY package.json ./',
      'COPY --from=builder /app/services/website/dist ./services/website/dist',
    ].join('\n');

    expect(parseDockerfileCopySources(dockerfile)).toEqual(['package.json']);
  });

  it('skips COPY --from=builder even when combined with an unsupported flag (--parents)', () => {
    expect(parseDockerfileCopySources('COPY --from=builder --parents a ./')).toEqual([]);
  });

  it('strips --chown= and --chmod= flags while keeping source arguments', () => {
    const dockerfile = 'COPY --chown=node:node --chmod=0644 package.json pnpm-lock.yaml ./';

    expect(parseDockerfileCopySources(dockerfile)).toEqual(['package.json', 'pnpm-lock.yaml']);
  });

  it('accepts --link, --link=true, and --link=false flags on COPY instructions', () => {
    expect(parseDockerfileCopySources('COPY --link package.json ./')).toEqual(['package.json']);
    expect(parseDockerfileCopySources('COPY --link=true package.json ./')).toEqual([
      'package.json',
    ]);
    expect(parseDockerfileCopySources('COPY --link=false package.json ./')).toEqual([
      'package.json',
    ]);
  });

  it('throws UsageError naming the flag and line on unsupported COPY flags (--parents, --exclude=*.md, bare --chown)', () => {
    for (const [flag, line] of [
      ['--parents', 'COPY --parents docs/legal ./'],
      ['--exclude=*.md', 'COPY --exclude=*.md docs/legal ./docs/legal'],
      ['--chown', 'COPY --chown package.json ./'],
    ] as const) {
      expect(() => parseDockerfileCopySources(line)).toThrow(UsageError);
      expect(() => parseDockerfileCopySources(line)).toThrow(flag);
      expect(() => parseDockerfileCopySources(line)).toThrow(line);
    }
  });

  it('ignores comment lines and non-COPY instructions', () => {
    const dockerfile = [
      '# COPY ignored/comment ./ignored',
      '  # COPY indented/comment ./ignored',
      'FROM node:24-slim AS builder',
      'WORKDIR /app',
      'COPY docs/legal ./docs/legal',
    ].join('\n');

    expect(parseDockerfileCopySources(dockerfile)).toEqual(['docs/legal']);
  });

  it('extracts the exact expected sources from the fixture Dockerfile', () => {
    const dockerfileText = fs.readFileSync(FIXTURE_DOCKERFILE_PATH, 'utf-8');

    expect(parseDockerfileCopySources(dockerfileText)).toEqual([
      'package.json',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      'docs/legal',
      'docs/guides',
      'docs/commands.md',
    ]);
  });

  it('parses the real services/website/Dockerfile without throwing and includes docs/legal', () => {
    const dockerfileText = fs.readFileSync(WEBSITE_DOCKERFILE_PATH, 'utf-8');

    expect(parseDockerfileCopySources(dockerfileText)).toContain('docs/legal');
  });

  it('joins a backslash-continued COPY instruction across lines and drops continuation comments', () => {
    const dockerfile = [
      'COPY package.json \\',
      '  # comment inside continuation',
      '  pnpm-lock.yaml ./',
    ].join('\n');

    expect(parseDockerfileCopySources(dockerfile)).toEqual(['package.json', 'pnpm-lock.yaml']);
  });

  it('ignores a backslash-continued RUN body that starts a continuation line with COPY', () => {
    const dockerfile = ['RUN echo \\', '  COPY a b'].join('\n');

    expect(parseDockerfileCopySources(dockerfile)).toEqual([]);
  });

  it('skips blank lines inside a backslash continuation (BuildKit behaviour)', () => {
    const runWithBlank = ['RUN foo \\', '', '  COPY x y', 'COPY a ./'].join('\n');
    expect(parseDockerfileCopySources(runWithBlank)).toEqual(['a']);

    const copyWithBlank = ['COPY a \\', '', '  b ./'].join('\n');
    expect(parseDockerfileCopySources(copyWithBlank)).toEqual(['a', 'b']);
  });

  it('parses a CRLF-delimited Dockerfile including backslash continuations', () => {
    const dockerfile = [
      'FROM node:24-slim',
      'COPY package.json \\',
      '  pnpm-lock.yaml ./',
      'COPY docs/commands.md ./docs/commands.md',
    ].join('\r\n');

    expect(parseDockerfileCopySources(dockerfile)).toEqual([
      'package.json',
      'pnpm-lock.yaml',
      'docs/commands.md',
    ]);
  });

  it('parses a lowercase copy instruction', () => {
    expect(parseDockerfileCopySources('copy docs/commands.md ./docs/commands.md')).toEqual([
      'docs/commands.md',
    ]);
  });

  it('throws UsageError naming the offending line on an # escape= parser directive', () => {
    for (const directive of ['# escape=`', '# ESCAPE = \\']) {
      const dockerfile = `${directive}\nFROM node:24-slim\nCOPY package.json ./`;
      expect(() => parseDockerfileCopySources(dockerfile)).toThrow(UsageError);
      expect(() => parseDockerfileCopySources(dockerfile)).toThrow(directive);
    }
  });

  it('throws UsageError naming the offending line on a # syntax= parser directive', () => {
    for (const directive of ['# syntax=docker/dockerfile:1', '# SYNTAX = foo']) {
      const dockerfile = `${directive}\nFROM node:24-slim\nCOPY package.json ./`;
      expect(() => parseDockerfileCopySources(dockerfile)).toThrow(UsageError);
      expect(() => parseDockerfileCopySources(dockerfile)).toThrow(directive);
    }
  });

  it('throws UsageError naming the offending line on a heredoc RUN instruction', () => {
    for (const line of ['RUN <<EOF', 'RUN cat <<EOF']) {
      const dockerfile = `${line}\nCOPY secret.txt ./\nEOF`;
      expect(() => parseDockerfileCopySources(dockerfile)).toThrow(UsageError);
      expect(() => parseDockerfileCopySources(dockerfile)).toThrow(line);
    }
  });

  it('throws UsageError naming the offending line on a heredoc RUN instruction without leading whitespace (RUN cat<<EOF)', () => {
    const line = 'RUN cat<<EOF';
    const dockerfile = `${line}\nCOPY secret.txt ./\nEOF`;
    expect(() => parseDockerfileCopySources(dockerfile)).toThrow(UsageError);
    expect(() => parseDockerfileCopySources(dockerfile)).toThrow(line);
  });

  it('allows arithmetic bit-shift in a RUN instruction without treating it as a heredoc', () => {
    expect(parseDockerfileCopySources('RUN echo $((1<<4))')).toEqual([]);
    expect(parseDockerfileCopySources('RUN echo $((x<<y))')).toEqual([]);
  });

  it('throws UsageError naming the offending line on an ADD instruction', () => {
    for (const line of ['ADD package.json ./', 'add docs/legal ./docs/legal']) {
      expect(() => parseDockerfileCopySources(line)).toThrow(UsageError);
      expect(() => parseDockerfileCopySources(line)).toThrow(line);
    }
  });

  it('throws UsageError naming the offending line on an ONBUILD instruction', () => {
    for (const line of ['ONBUILD COPY package.json ./', 'onbuild RUN echo hi']) {
      expect(() => parseDockerfileCopySources(line)).toThrow(UsageError);
      expect(() => parseDockerfileCopySources(line)).toThrow(line);
    }
  });

  it('throws UsageError naming the offending line on a JSON-array COPY instruction', () => {
    const line = 'COPY --chown=node:node ["package.json", "./"]';
    expect(() => parseDockerfileCopySources(line)).toThrow(UsageError);
    expect(() => parseDockerfileCopySources(line)).toThrow(line);
  });

  it('throws UsageError naming the offending line on a heredoc COPY instruction', () => {
    for (const line of ['COPY <<EOF /app/config.json', 'COPY <<-"EOT" /x']) {
      expect(() => parseDockerfileCopySources(line)).toThrow(UsageError);
      expect(() => parseDockerfileCopySources(line)).toThrow(line);
    }
  });

  it('throws UsageError naming the offending line when a source contains *', () => {
    const line = 'COPY packages/*/package.json ./';
    expect(() => parseDockerfileCopySources(line)).toThrow(UsageError);
    expect(() => parseDockerfileCopySources(line)).toThrow(line);
  });

  it('throws UsageError naming the offending line when a source contains ?', () => {
    const line = 'COPY docs/file?.md ./';
    expect(() => parseDockerfileCopySources(line)).toThrow(UsageError);
    expect(() => parseDockerfileCopySources(line)).toThrow(line);
  });

  it('throws UsageError naming the offending line when a source contains [', () => {
    const line = 'COPY docs/part[0-9].md ./';
    expect(() => parseDockerfileCopySources(line)).toThrow(UsageError);
    expect(() => parseDockerfileCopySources(line)).toThrow(line);
  });

  it('throws UsageError naming the offending line when a source contains $', () => {
    const line = 'COPY $SRC_DIR/config.json ./';
    expect(() => parseDockerfileCopySources(line)).toThrow(UsageError);
    expect(() => parseDockerfileCopySources(line)).toThrow(line);
  });

  it('throws UsageError naming the offending line when a source is quoted', () => {
    for (const line of ['COPY "package.json" ./', "COPY 'package.json' ./"]) {
      expect(() => parseDockerfileCopySources(line)).toThrow(UsageError);
      expect(() => parseDockerfileCopySources(line)).toThrow(line);
    }
  });

  it('throws UsageError naming the offending line when a source contains a backslash', () => {
    const line = 'COPY docs\\legal ./';
    expect(() => parseDockerfileCopySources(line)).toThrow(UsageError);
    expect(() => parseDockerfileCopySources(line)).toThrow(line);
  });

  it('throws UsageError naming the offending line when a source is an absolute path', () => {
    const line = 'COPY /etc/passwd ./';
    expect(() => parseDockerfileCopySources(line)).toThrow(UsageError);
    expect(() => parseDockerfileCopySources(line)).toThrow(line);
  });

  it('throws UsageError naming the offending line when a source is . or ./', () => {
    for (const line of ['COPY . ./', 'COPY ./ /app/']) {
      expect(() => parseDockerfileCopySources(line)).toThrow(UsageError);
      expect(() => parseDockerfileCopySources(line)).toThrow(line);
    }
  });

  it('throws UsageError naming the offending line when a source has a path segment starting with .', () => {
    for (const line of ['COPY .env ./', 'COPY docs/.hidden/guide.md ./docs/']) {
      expect(() => parseDockerfileCopySources(line)).toThrow(UsageError);
      expect(() => parseDockerfileCopySources(line)).toThrow(line);
    }
  });
});
