/**
 * ESLint Rule: no-direct-memory-retire
 *
 * Keeps memory retirement in one module. A retirement deletes the waiting
 * `pending_memories` rows first, then soft-deletes the `memories`
 * (packages/conversation-history/src/retireMemories.ts). ai-worker's retry stores
 * a memory only while its pending row exists, so the order is what stops a retry
 * from storing a memory after its turn was deleted. Each site that writes the
 * two steps by hand can get the order wrong.
 *
 * Flagged, in production source:
 *  a. `<...>.pendingMemory.delete(` / `.deleteMany(`
 *  b. `<...>.memory.delete(` / `.deleteMany(`
 *  c. `<...>.memory.update(` / `updateMany(` / `updateManyAndReturn(` whose literal
 *     `data` sets `visibility` to anything but the string `'normal'`, and the
 *     `update` branch of an upsert. Setting it back to `'normal'` is a revive and
 *     is allowed.
 *  d. a string or template literal whose static text, whitespace-normalised and
 *     case-insensitive, contains `DELETE FROM pending_memories`, `DELETE FROM
 *     memories` (table optionally double-quoted), or an `UPDATE memories` whose
 *     SET part assigns `visibility`. `UPDATE memories SET embedding = ...`, an
 *     `UPDATE memory_facts ... visibility`, and a `visibility` read in WHERE are
 *     not flagged.
 *
 * A reported site with a real reason carries
 * `// eslint-disable-next-line @tzurot/no-direct-memory-retire -- <reason>`
 * directly above the reported line. Calls are reported on their first line, so
 * a multi-line call takes the comment above its opening line.
 *
 * Scope: purely syntactic, like `no-message-metadata-rmw`. Accepted gaps, which
 * the rule cannot see without data flow or type information:
 * - a payload built elsewhere and passed by variable;
 * - a spread (`{ ...patch }`) carrying `visibility`;
 * - an aliased receiver (`const m = tx.memory; m.updateMany(...)`);
 * - a non-literal computed receiver (`tx[model].delete(...)`);
 * - dynamic SQL: a statement assembled from variables or concatenation;
 * - a schema-qualified table (`public.memories`) in raw SQL;
 * - `INSERT ... ON CONFLICT DO UPDATE SET visibility`, which the UPDATE check does
 *   not match.
 *
 * Accepted false positive: any receiver named `memory` or `pendingMemory`, such as
 * a `Map`, is read as the Prisma model, because the rule cannot tell them apart.
 */

import type { Rule } from 'eslint';
import { findProperty, memberCall, unwrap, type AnyNode } from './prisma-call-ast.js';

const PENDING_RECEIVER = 'pendingMemory';
const MEMORY_RECEIVER = 'memory';
const DELETE_METHODS = new Set(['delete', 'deleteMany']);
const UPDATE_METHODS = new Set(['update', 'updateMany', 'updateManyAndReturn']);
const LIVE_VISIBILITY = 'normal';

const DELETE_RAW_SQL = /delete from "?(?:pending_memories|memories)"?(?!\w)/i;
const UPDATE_MEMORIES_SQL = /\bupdate "?memories"?(?!\w)/i;
const ASSIGNS_VISIBILITY = /\bvisibility\s*=/i;

/** True when the payload sets `visibility` to anything but the literal 'normal'. */
function writesHiddenVisibility(payload: AnyNode | undefined): boolean {
  const object = unwrap(payload);
  if (object?.type !== 'ObjectExpression') {
    return false;
  }
  const property = findProperty(object, 'visibility');
  if (property === undefined) {
    return false;
  }
  const value = unwrap(property.value as AnyNode | undefined);
  return !(value?.type === 'Literal' && value.value === LIVE_VISIBILITY);
}

/** The static text of a string literal or template literal (expressions read as a space). */
function staticText(node: AnyNode): string | undefined {
  if (node.type === 'Literal') {
    return typeof node.value === 'string' ? node.value : undefined;
  }
  if (node.type === 'TemplateLiteral') {
    const quasis = node.quasis as { value: { cooked: string | null } }[];
    return quasis.map(quasi => quasi.value.cooked ?? '').join(' ');
  }
  return undefined;
}

/** True when an UPDATE of `memories` assigns `visibility` before its WHERE. */
function assignsVisibilityOnMemories(normalised: string): boolean {
  const match = UPDATE_MEMORIES_SQL.exec(normalised);
  if (match === null) {
    return false;
  }
  const lower = normalised.toLowerCase();
  const setAt = lower.indexOf(' set ', match.index);
  if (setAt === -1) {
    return false;
  }
  const whereAt = lower.indexOf(' where ', setAt);
  const setPart = normalised.slice(setAt, whereAt === -1 ? undefined : whereAt);
  return ASSIGNS_VISIBILITY.test(setPart);
}

const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow deleting or hiding memories outside retireMemories.ts; pending rows must go first',
      recommended: true,
    },
    messages: {
      directRetire:
        "Retire memories through retireMemories.ts (packages/conversation-history/src/retireMemories.ts), not `{{call}}`. A retirement deletes the waiting pending rows first, then soft-deletes the memories: ai-worker's retry stores a memory only while its pending row exists, so the order is what stops a retry from storing one after its turn was deleted. A site with a real reason takes `// eslint-disable-next-line @tzurot/no-direct-memory-retire -- <reason>`.",
      rawRetire:
        "Raw SQL that deletes waiting pending rows or memory rows, or writes memory visibility, retires memories outside retireMemories.ts. Route it through retireMemories.ts, which deletes the pending rows first: ai-worker's retry stores a memory only while its pending row exists. A site with a real reason takes `// eslint-disable-next-line @tzurot/no-direct-memory-retire -- <reason>`.",
    },
    schema: [],
  },

  create(context) {
    function reportRawSql(node: AnyNode): void {
      const text = staticText(node);
      if (text === undefined) {
        return;
      }
      const normalised = text.replace(/\s+/g, ' ');
      if (DELETE_RAW_SQL.test(normalised) || assignsVisibilityOnMemories(normalised)) {
        context.report({ node, messageId: 'rawRetire' });
      }
    }

    return {
      CallExpression(node) {
        const call = node as unknown as AnyNode;
        const parts = memberCall(call.callee as AnyNode);
        if (parts === undefined) {
          return;
        }
        const { receiverName, method } = parts;
        if (
          DELETE_METHODS.has(method) &&
          (receiverName === PENDING_RECEIVER || receiverName === MEMORY_RECEIVER)
        ) {
          context.report({
            node,
            messageId: 'directRetire',
            data: { call: `${receiverName}.${method}()` },
          });
          return;
        }
        if (receiverName !== MEMORY_RECEIVER) {
          return;
        }
        const args = unwrap((call.arguments as AnyNode[])[0]);
        if (args?.type !== 'ObjectExpression') {
          return;
        }
        const writes = UPDATE_METHODS.has(method)
          ? writesHiddenVisibility(findProperty(args, 'data')?.value as AnyNode | undefined)
          : method === 'upsert' &&
            writesHiddenVisibility(findProperty(args, 'update')?.value as AnyNode | undefined);
        if (writes) {
          context.report({ node, messageId: 'directRetire', data: { call: `memory.${method}()` } });
        }
      },
      Literal(node) {
        reportRawSql(node as unknown as AnyNode);
      },
      TemplateLiteral(node) {
        reportRawSql(node as unknown as AnyNode);
      },
    };
  },
};

export default rule;
