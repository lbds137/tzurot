import { describe, it, expect } from 'vitest';
import {
  buildNormalizedAccountNames,
  generateErasedNameSalt,
  hashErasedEntityName,
  parseSuppressionEntityTag,
} from './erasedEntityNames.js';

describe('buildNormalizedAccountNames', () => {
  it('lowercases, deduplicates, and omits empty/null names', () => {
    const names = buildNormalizedAccountNames('Alice', [
      { name: 'alice', preferredName: 'Vee' },
      { name: 'My Persona', preferredName: null },
      { name: 'Second', preferredName: '' },
      { name: '', preferredName: 'vee' },
    ]);

    expect(names).toEqual(['alice', 'vee', 'my persona', 'second']);
  });

  it('returns an empty list when username and persona names are empty', () => {
    expect(buildNormalizedAccountNames('', [{ name: '', preferredName: null }])).toEqual([]);
  });
});

describe('parseSuppressionEntityTag', () => {
  it('parses user: and person: tags case-insensitively and preserves colons in names', () => {
    expect(parseSuppressionEntityTag('User:Alice')).toEqual({ kind: 'user', name: 'alice' });
    expect(parseSuppressionEntityTag('PERSON:Foo:Bar')).toEqual({
      kind: 'person',
      name: 'foo:bar',
    });
  });

  it('ignores non-matching prefixes, bare tags, and empty values', () => {
    expect(parseSuppressionEntityTag('character:alice')).toBeNull();
    expect(parseSuppressionEntityTag('friend:alice')).toBeNull();
    expect(parseSuppressionEntityTag('user')).toBeNull();
    expect(parseSuppressionEntityTag('person')).toBeNull();
    expect(parseSuppressionEntityTag('user:')).toBeNull();
    expect(parseSuppressionEntityTag('person:')).toBeNull();
  });
});

describe('erased entity name hashing', () => {
  it('generates distinct 32-hex-char (128-bit) salts', () => {
    const a = generateErasedNameSalt();
    const b = generateErasedNameSalt();
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(b).toMatch(/^[0-9a-f]{32}$/);
    expect(a).not.toBe(b);
  });

  it('hashes deterministically and case-insensitively per salt', () => {
    const salt = '0123456789abcdef0123456789abcdef';
    const digest = hashErasedEntityName(salt, 'Alice');
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(hashErasedEntityName(salt, 'alice')).toBe(digest);
    expect(hashErasedEntityName('fedcba9876543210fedcba9876543210', 'Alice')).not.toBe(digest);
    expect(digest).not.toContain('alice');
  });
});
