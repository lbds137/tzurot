import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { ESLint, Linter } from 'eslint';
import tseslint from 'typescript-eslint';
import rule from './no-direct-memory-retire.js';

const linter = new Linter({ configType: 'flat' });

function lint(code: string): Linter.LintMessage[] {
  return linter.verify(code, [
    {
      languageOptions: {
        parser: tseslint.parser as unknown as Linter.Parser,
        ecmaVersion: 2022,
        sourceType: 'module',
      },
      plugins: { test: { rules: { 'no-direct-memory-retire': rule } } },
      rules: { 'test/no-direct-memory-retire': 'error' },
    },
  ]);
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

/** The rule's effective setting for a file, as ESLint resolves the real root config. */
async function resolvedRuleSetting(relativePath: string): Promise<unknown> {
  const eslint = new ESLint({ cwd: repoRoot });
  const config = await eslint.calculateConfigForFile(path.join(repoRoot, relativePath));
  const rules = (config as { rules?: Record<string, unknown> } | undefined)?.rules;
  return rules?.['@tzurot/no-direct-memory-retire'];
}

// Loading the real root config took 7-8s on a loaded machine, past the 5s default.
describe(
  'repo enablement — resolved severity from the real root config',
  { timeout: 30_000 },
  () => {
    it('is an error for a production route that retires memories by hand', async () => {
      const route = 'services/api-gateway/src/routes/user/rerollCommit.ts';
      expect(await resolvedRuleSetting(route)).toEqual([2]);
    });

    it('is off for retireMemories.ts, the one module allowed to write the two steps', async () => {
      const module = 'packages/conversation-history/src/retireMemories.ts';
      expect(await resolvedRuleSetting(module)).toEqual([0]);
    });

    it('is off for a component test, which deletes rows as cleanup', async () => {
      // Test files sit outside the production block, which is the only one that sets the rule,
      // so ESLint resolves no setting for them at all.
      const component = 'packages/conversation-history/src/forgetDeletedMessages.component.test.ts';
      expect(await resolvedRuleSetting(component)).toBeUndefined();
    });
  }
);

describe('rule metadata', () => {
  it('is a problem rule with the directRetire and rawRetire messages', () => {
    expect(rule.meta?.type).toBe('problem');
    expect(rule.meta?.messages?.directRetire).toBeDefined();
    expect(rule.meta?.messages?.rawRetire).toBeDefined();
  });

  it('names the sanctioned module, the order and the disable form in the message', () => {
    // A message that only forbids leaves the author guessing; the order is the reason.
    const message = rule.meta?.messages?.directRetire ?? '';
    expect(message).toContain('retireMemories.ts');
    expect(message).toContain('pending row');
    expect(message).toContain(
      'eslint-disable-next-line @tzurot/no-direct-memory-retire -- <reason>'
    );
  });
});

describe('invalid — form a: pending row deletes', () => {
  it('flags pendingMemory.deleteMany()', () => {
    const messages = lint(`await tx.pendingMemory.deleteMany({ where: {} });`);
    expect(messages).toHaveLength(1);
    expect(messages[0].messageId).toBe('directRetire');
  });

  it('flags pendingMemory.delete()', () => {
    expect(lint(`prisma.pendingMemory.delete({ where: { id } });`)).toHaveLength(1);
  });
});

describe('invalid — form b: memory deletes', () => {
  it('flags memory.deleteMany()', () => {
    expect(lint(`tx.memory.deleteMany({ where: { personaId } });`)).toHaveLength(1);
  });

  it('flags a Map held in a variable named memory (accepted false positive)', () => {
    expect(lint(`const memory = new Map(); memory.delete('k');`)).toHaveLength(1);
  });

  it('flags memory.delete()', () => {
    expect(lint(`this.prisma.memory.delete({ where: { id } });`)).toHaveLength(1);
  });
});

describe('invalid — form c: memory writes that hide a row', () => {
  it('flags memory.update() setting visibility to deleted', () => {
    const messages = lint(
      `await tx.memory.update({ where: { id }, data: { visibility: 'deleted' } });`
    );
    expect(messages).toHaveLength(1);
    expect(messages[0].messageId).toBe('directRetire');
  });

  it('flags updateMany() setting visibility to any non-normal value', () => {
    expect(lint(`tx.memory.updateMany({ where: {}, data: { visibility: hidden } });`)).toHaveLength(
      1
    );
  });

  it('flags updateManyAndReturn() setting visibility', () => {
    expect(
      lint(`tx.memory.updateManyAndReturn({ where: {}, data: { visibility: 'archived' } });`)
    ).toHaveLength(1);
  });

  it('flags the shorthand visibility property', () => {
    expect(lint(`tx.memory.updateMany({ where: {}, data: { visibility } });`)).toHaveLength(1);
  });

  it('flags the update branch of an upsert', () => {
    expect(
      lint(
        `tx.memory.upsert({ where: { id }, create: { content }, update: { visibility: 'deleted' } });`
      )
    ).toHaveLength(1);
  });

  it('reports the call on its first line, so a multi-line call takes the comment above it', () => {
    const messages = lint(
      `await tx.memory.updateMany({\n  where: {},\n  data: { visibility: 'deleted' },\n});`
    );
    expect(messages).toHaveLength(1);
    expect(messages[0].line).toBe(1);
  });
});

describe('invalid — form d: raw SQL', () => {
  it('flags DELETE FROM pending_memories in a tagged template', () => {
    const messages = lint('tx.$executeRaw`DELETE FROM pending_memories WHERE id = ${id}`;');
    expect(messages).toHaveLength(1);
    expect(messages[0].messageId).toBe('rawRetire');
  });

  it('flags DELETE FROM memories with a double-quoted table and a line break', () => {
    const messages = lint('tx.$executeRaw`DELETE\n  FROM "memories" WHERE id = ${id}`;');
    expect(messages).toHaveLength(1);
  });

  it('flags a lowercase delete from memories in a plain string', () => {
    expect(lint("const q = 'delete from memories where id = $1';")).toHaveLength(1);
  });

  it('flags an UPDATE memories whose SET part assigns visibility', () => {
    expect(
      lint("tx.$executeRaw`UPDATE memories SET visibility = 'deleted' WHERE id = ${id}`;")
    ).toHaveLength(1);
  });

  it('flags an UPDATE memories split over lines with a tight equals', () => {
    expect(
      lint("tx.$executeRaw`UPDATE memories\n   SET visibility='deleted' WHERE id = ${id}`;")
    ).toHaveLength(1);
  });
});

describe('valid — retirement-free writes are never flagged', () => {
  it('allows memory.update() setting visibility back to normal (a revive)', () => {
    expect(
      lint(`tx.memory.update({ where: { id }, data: { visibility: 'normal' } });`)
    ).toHaveLength(0);
  });

  it('allows memory writes of other columns', () => {
    expect(lint(`tx.memory.updateMany({ where: {}, data: { isLocked: true } });`)).toHaveLength(0);
  });

  it('allows memory.create()', () => {
    expect(lint(`tx.memory.create({ data: { visibility: 'deleted' } });`)).toHaveLength(0);
  });

  it('allows pendingMemory.updateMany() and pendingMemory.create()', () => {
    expect(lint(`tx.pendingMemory.updateMany({ where: {}, data: { retries: 1 } });`)).toHaveLength(
      0
    );
    expect(lint(`tx.pendingMemory.create({ data: { metadata } });`)).toHaveLength(0);
  });

  it('allows an UPDATE memories that sets only the embedding', () => {
    expect(
      lint('tx.$executeRaw`UPDATE memories SET embedding = NULL WHERE id = ${id}::uuid`;')
    ).toHaveLength(0);
  });

  it('allows an UPDATE memories that only reads visibility in its WHERE', () => {
    expect(
      lint("tx.$executeRaw`UPDATE memories SET embedding = NULL WHERE visibility = 'normal'`;")
    ).toHaveLength(0);
  });

  it('allows an UPDATE of memory_facts that sets visibility', () => {
    expect(
      lint("tx.$executeRaw`UPDATE memory_facts SET visibility = 'deleted' WHERE id = ${id}`;")
    ).toHaveLength(0);
  });

  it('allows a DELETE FROM of another table, memory_facts', () => {
    expect(lint('tx.$executeRaw`DELETE FROM memory_facts WHERE id = ${id}`;')).toHaveLength(0);
  });

  it('ignores a payload-less or variable-payload call it cannot read', () => {
    // Accepted gap: the payload is a variable.
    expect(lint(`tx.memory.updateMany(args);`)).toHaveLength(0);
    expect(lint(`tx.memory.updateMany({ where: {}, data: payload });`)).toHaveLength(0);
  });

  it('ignores a spread that carries visibility', () => {
    // Accepted gap: the spread's contents are not readable.
    expect(lint(`tx.memory.updateMany({ where: {}, data: { ...patch } });`)).toHaveLength(0);
  });

  it('ignores an aliased receiver', () => {
    // Accepted gap: the alias is not traced back to the model.
    expect(lint(`const m = tx.memory; m.deleteMany({ where: {} });`)).toHaveLength(0);
  });

  it('ignores a schema-qualified table in raw SQL', () => {
    // Accepted gap: the table name carries a schema prefix the statement check does not match.
    expect(lint('tx.$executeRaw`DELETE FROM public.memories WHERE id = ${id}`;')).toHaveLength(0);
  });

  it('ignores an upsert-style raw UPDATE that sets visibility in its ON CONFLICT clause', () => {
    // Accepted gap: only a bare `UPDATE memories` is matched, not `DO UPDATE SET`.
    expect(
      lint(
        "tx.$executeRaw`INSERT INTO memories (id, visibility) VALUES (${id}, 'deleted') ON CONFLICT (id) DO UPDATE SET visibility = 'deleted'`;"
      )
    ).toHaveLength(0);
  });

  it('ignores a plain object that merely contains the shape', () => {
    expect(lint(`const row = { data: { visibility: 'deleted' } };`)).toHaveLength(0);
  });
});
