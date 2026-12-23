/**
 * AST helpers shared by the Prisma-call lint rules: unwrap TypeScript-only
 * wrappers, read a statically named property key, and name the receiver and
 * method of a member call. Purely syntactic; no type information is used.
 */

import type { Node } from 'estree';

export type AnyNode = Node & Record<string, unknown>;

/** TypeScript-only wrappers that leave the runtime value untouched. */
const TS_WRAPPERS = new Set(['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression']);

/** Strip `as` / `satisfies` / `!` wrappers around a payload or receiver. */
export function unwrap(node: AnyNode | undefined): AnyNode | undefined {
  let current = node;
  while (current !== undefined && TS_WRAPPERS.has(current.type)) {
    current = current.expression as AnyNode | undefined;
  }
  return current;
}

/** The statically readable name of a property key, or undefined. */
export function keyName(property: AnyNode): string | undefined {
  const key = property.key as AnyNode | undefined;
  if (key === undefined) {
    return undefined;
  }
  if (key.type === 'Identifier' && property.computed !== true) {
    return key.name;
  }
  if (key.type === 'Literal' && typeof key.value === 'string') {
    return key.value;
  }
  return undefined;
}

export function findProperty(object: AnyNode, name: string): AnyNode | undefined {
  const properties = object.properties as AnyNode[];
  return properties.find(p => p.type === 'Property' && keyName(p) === name);
}

export interface MemberCall {
  /** Name of the object the method is called on: `memory` in `tx.memory.updateMany`. */
  receiverName: string;
  method: string;
}

/**
 * The receiver name and method of `<...>.<receiver>.<method>(`, or undefined when
 * the callee has another shape. The receiver is an identifier, or a member whose
 * property is a static name: `x.y`, `x['y']`, or a template literal with no
 * expressions.
 */
export function memberCall(callee: AnyNode): MemberCall | undefined {
  if (callee.type !== 'MemberExpression' || callee.computed === true) {
    return undefined;
  }
  const method = callee.property as AnyNode;
  if (method.type !== 'Identifier') {
    return undefined;
  }
  const receiver = unwrap(callee.object as AnyNode);
  if (receiver === undefined) {
    return undefined;
  }
  // null only for the ESTree type: cooked is null solely in tagged templates, which this never is.
  let receiverName: string | null | undefined;
  if (receiver.type === 'Identifier') {
    receiverName = receiver.name;
  } else if (receiver.type === 'MemberExpression') {
    const prop = receiver.property as AnyNode;
    if (receiver.computed !== true && prop.type === 'Identifier') {
      receiverName = prop.name;
    } else if (prop.type === 'Literal' && typeof prop.value === 'string') {
      receiverName = prop.value;
    } else if (prop.type === 'TemplateLiteral' && prop.expressions.length === 0) {
      receiverName = prop.quasis[0].value.cooked;
    }
  }
  if (receiverName === undefined || receiverName === null) {
    return undefined;
  }
  return { receiverName, method: method.name };
}
