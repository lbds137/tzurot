import { describe, it, expect } from 'vitest';
import tseslint from 'typescript-eslint';
import { unwrap, keyName, findProperty, memberCall, type AnyNode } from './prisma-call-ast.js';

/** Parse TypeScript source with the same parser the rule tests use. */
function parseProgram(code: string): AnyNode {
  const parser = tseslint.parser as unknown as {
    parseForESLint(source: string, options: object): { ast: unknown };
  };
  return parser.parseForESLint(code, {
    ecmaVersion: 2022,
    sourceType: 'module',
    range: true,
    loc: true,
  }).ast as AnyNode;
}

/** The expression of the first statement in `code`. */
function expressionOf(code: string): AnyNode {
  const program = parseProgram(code);
  const statement = (program.body as AnyNode[])[0];
  return statement.expression as AnyNode;
}

/** The first property of the object literal in `code`, e.g. `({ a: 1 })`. */
function firstPropertyOf(code: string): AnyNode {
  const object = expressionOf(code);
  return (object.properties as AnyNode[])[0];
}

/** The first node of `type` in a subtree, depth first, skipping parent links. */
function findFirst(node: unknown, type: string): AnyNode | undefined {
  if (typeof node !== 'object' || node === null) {
    return undefined;
  }
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findFirst(child, type);
      if (found !== undefined) {
        return found;
      }
    }
    return undefined;
  }
  const record = node as Record<string, unknown>;
  if (record.type === type) {
    return record as AnyNode;
  }
  for (const [key, value] of Object.entries(record)) {
    if (key === 'parent') {
      continue;
    }
    const found = findFirst(value, type);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

/** The callee of the first call expression in `code`. */
function calleeOf(code: string): AnyNode {
  const call = findFirst(parseProgram(code).body, 'CallExpression');
  if (call === undefined) {
    throw new Error(`no call expression in: ${code}`);
  }
  return call.callee as AnyNode;
}

describe('unwrap', () => {
  it('strips an `as` wrapper', () => {
    expect(unwrap(expressionOf('tx as Tx'))).toMatchObject({ type: 'Identifier', name: 'tx' });
  });

  it('strips a `satisfies` wrapper', () => {
    expect(unwrap(expressionOf('tx satisfies Tx'))).toMatchObject({
      type: 'Identifier',
      name: 'tx',
    });
  });

  it('strips a non-null `!` wrapper', () => {
    expect(unwrap(expressionOf('tx!'))).toMatchObject({ type: 'Identifier', name: 'tx' });
  });

  it('strips nested wrappers', () => {
    expect(unwrap(expressionOf('(tx as Tx)!'))).toMatchObject({ type: 'Identifier', name: 'tx' });
    expect(unwrap(expressionOf('tx as unknown as Tx'))).toMatchObject({
      type: 'Identifier',
      name: 'tx',
    });
  });

  it('returns an unwrapped node as the same object', () => {
    const node = expressionOf('tx');
    expect(unwrap(node)).toBe(node);
  });

  it('returns undefined for undefined', () => {
    expect(unwrap(undefined)).toBeUndefined();
  });
});

describe('keyName', () => {
  it('reads an identifier key', () => {
    expect(keyName(firstPropertyOf('({ memory: 1 })'))).toBe('memory');
  });

  it('reads a string key', () => {
    expect(keyName(firstPropertyOf("({ 'memory': 1 })"))).toBe('memory');
  });

  it('reads a computed string key', () => {
    expect(keyName(firstPropertyOf("({ ['memory']: 1 })"))).toBe('memory');
  });

  it('returns undefined for a computed variable key', () => {
    expect(keyName(firstPropertyOf('({ [key]: 1 })'))).toBeUndefined();
  });

  it('returns undefined for a number key', () => {
    expect(keyName(firstPropertyOf('({ 1: 1 })'))).toBeUndefined();
  });

  it('returns undefined for a spread', () => {
    expect(keyName(firstPropertyOf('({ ...base })'))).toBeUndefined();
  });
});

describe('findProperty', () => {
  it('finds a key past a spread and other keys', () => {
    const object = expressionOf('({ ...base, other: 1, memory: 2 })');
    const found = findProperty(object, 'memory');
    expect(found).toBe((object.properties as AnyNode[])[2]);
  });

  it('returns undefined when only a computed variable key matches', () => {
    const object = expressionOf('({ [memory]: 1 })');
    expect(findProperty(object, 'memory')).toBeUndefined();
  });
});

describe('memberCall', () => {
  it('names the receiver of `memory.updateMany()`', () => {
    expect(memberCall(calleeOf('memory.updateMany()'))).toEqual({
      receiverName: 'memory',
      method: 'updateMany',
    });
  });

  it('names a member receiver: `tx.memory.updateMany()`', () => {
    expect(memberCall(calleeOf('tx.memory.updateMany()'))).toEqual({
      receiverName: 'memory',
      method: 'updateMany',
    });
  });

  it("names a bracketed string receiver: `tx['memory'].updateMany()`", () => {
    expect(memberCall(calleeOf("tx['memory'].updateMany()"))).toEqual({
      receiverName: 'memory',
      method: 'updateMany',
    });
  });

  it('names a template receiver with no expressions', () => {
    expect(memberCall(calleeOf('tx[`memory`].updateMany()'))).toEqual({
      receiverName: 'memory',
      method: 'updateMany',
    });
  });

  it('names a wrapped receiver', () => {
    expect(memberCall(calleeOf('(tx.memory as Memory).updateMany()'))).toEqual({
      receiverName: 'memory',
      method: 'updateMany',
    });
    expect(memberCall(calleeOf('memory!.updateMany()'))).toEqual({
      receiverName: 'memory',
      method: 'updateMany',
    });
  });

  it('returns undefined for a plain function call', () => {
    expect(memberCall(calleeOf('updateMany()'))).toBeUndefined();
  });

  it('returns undefined for a computed method', () => {
    expect(memberCall(calleeOf("tx.memory['updateMany']()"))).toBeUndefined();
  });

  it('returns undefined for a computed method keyed by a variable', () => {
    expect(memberCall(calleeOf('tx.memory[method]()'))).toBeUndefined();
  });

  it('returns undefined for a private method', () => {
    expect(memberCall(calleeOf('class A { #m() {} run(tx: T) { tx.#m(); } }'))).toBeUndefined();
  });

  it('returns undefined for a receiver keyed by a variable', () => {
    expect(memberCall(calleeOf('tx[key].updateMany()'))).toBeUndefined();
  });

  it('returns undefined for a receiver keyed by a template with an expression', () => {
    expect(memberCall(calleeOf('tx[`${key}`].updateMany()'))).toBeUndefined();
  });

  it('returns undefined for a receiver that is itself a call', () => {
    expect(memberCall(calleeOf('getTx().updateMany()'))).toBeUndefined();
  });
});
