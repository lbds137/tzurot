import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  findFiles,
  fileExists,
  readFile,
  getRelativePath,
  isReExportFile,
  hasPrismaUsage,
  hasAuditIgnoreComment,
  getTestAuditConfigFingerprint,
  createEmptyBaseline,
} from './audit-utils.js';
import { TEST_AUDIT_IMPL_VERSION } from './audit-version.js';

describe('audit-utils', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'tzurot-audit-utils-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('findFiles finds matching files and skips node_modules and dist', () => {
    mkdirSync(join(tempDir, 'src'));
    mkdirSync(join(tempDir, 'node_modules', 'pkg'), { recursive: true });
    mkdirSync(join(tempDir, 'dist'));
    const keep = join(tempDir, 'src', 'FooService.ts');
    writeFileSync(keep, 'export const a = 1;');
    writeFileSync(join(tempDir, 'node_modules', 'pkg', 'IgnoredService.ts'), '');
    writeFileSync(join(tempDir, 'dist', 'BuiltService.ts'), '');

    expect(findFiles(tempDir, /Service\.ts$/)).toEqual([keep]);
    expect(findFiles(join(tempDir, 'missing'), /\.ts$/)).toEqual([]);
  });

  it('wraps fileExists, readFile, and getRelativePath', () => {
    const file = join(tempDir, 'sample.txt');
    writeFileSync(file, 'hello');

    expect(fileExists(file)).toBe(true);
    expect(fileExists(join(tempDir, 'nope.txt'))).toBe(false);
    expect(readFile(file)).toBe('hello');
    expect(getRelativePath(tempDir, file)).toBe('sample.txt');
  });

  it('isReExportFile identifies barrels and backward-compat re-exports', () => {
    const barrel = join(tempDir, 'barrel.ts');
    writeFileSync(barrel, '// comment\nexport { foo } from "./foo.js";\n');
    const compat = join(tempDir, 'compat.ts');
    writeFileSync(compat, '// Backward compatibility wrapper\nconst x = 1;\nexport { x };\n');
    const impl = join(tempDir, 'impl.ts');
    writeFileSync(impl, 'export function run() {\n  return 42;\n}\n');

    expect(isReExportFile(barrel)).toBe(true);
    expect(isReExportFile(compat)).toBe(true);
    expect(isReExportFile(impl)).toBe(false);
  });

  it('hasPrismaUsage ignores comments and detects real Prisma usage', () => {
    const commentOnly = join(tempDir, 'comment.ts');
    writeFileSync(
      commentOnly,
      '// new PrismaClient()\n/* prisma.user.findMany() */\nexport const x = 1;\n'
    );
    const noPrisma = join(tempDir, 'plain.ts');
    writeFileSync(noPrisma, 'export const load = () => 42;\n');
    const factory = join(tempDir, 'factory.ts');
    writeFileSync(factory, 'const client = createPrismaClient({});\nexport { client };\n');

    expect(hasPrismaUsage(commentOnly)).toBe(false);
    expect(hasPrismaUsage(noPrisma)).toBe(false);
    expect(hasPrismaUsage(factory)).toBe(true);
  });

  it('hasAuditIgnoreComment matches only the top 20 lines', () => {
    const optedOut = join(tempDir, 'out.ts');
    writeFileSync(optedOut, '// @audit-ignore: database-testing\nexport const x = 1;\n');
    const tooLate = join(tempDir, 'late.ts');
    writeFileSync(tooLate, '\n'.repeat(25) + '// @audit-ignore: database-testing\n');

    expect(hasAuditIgnoreComment(optedOut)).toBe(true);
    expect(hasAuditIgnoreComment(tooLate)).toBe(false);
  });

  it('returns the impl version fingerprint and an empty baseline shape', () => {
    expect(getTestAuditConfigFingerprint()).toEqual({ implVersion: TEST_AUDIT_IMPL_VERSION });
    const baseline = createEmptyBaseline();
    expect(baseline.version).toBe(1);
    expect(baseline.services.knownGaps).toEqual([]);
    expect(baseline.contracts.knownGaps).toEqual([]);
  });
});
