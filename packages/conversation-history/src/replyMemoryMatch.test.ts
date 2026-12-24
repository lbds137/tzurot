import { describe, it, expect } from 'vitest';
import {
  hasProvableStart,
  holdsReply,
  holdsReplyStart,
  pendingMessageIds,
  resemblesReply,
  sameReplyText,
  storedReply,
} from './replyMemoryMatch.js';

describe('replyMemoryMatch', () => {
  it('parses the reply half and the pending message ids', () => {
    expect(storedReply('{user}: hi\n{assistant}: OLD')).toBe('OLD');
    expect(storedReply('not a template')).toBeNull();
    expect(pendingMessageIds({ messageIds: ['1', 2, '3'] })).toEqual(['1', '3']);
    expect(pendingMessageIds(null)).toEqual([]);
  });

  it('does not guess a reply from a text with the separator twice', () => {
    expect(storedReply('{user}: hi\n{assistant}: a\n{assistant}: b')).toBeNull();
  });

  it('returns no ids for absent or malformed metadata', () => {
    expect(pendingMessageIds(undefined)).toEqual([]);
    expect(pendingMessageIds('1')).toEqual([]);
    expect(pendingMessageIds({})).toEqual([]);
    expect(pendingMessageIds({ messageIds: '1' })).toEqual([]);
    expect(pendingMessageIds({ messageIds: { '1': true } })).toEqual([]);
  });

  it('compares replies ignoring whitespace only', () => {
    expect(sameReplyText('one.\n\ntwo  three', 'one.two three')).toBe(true);
    expect(sameReplyText('one two', 'one two three')).toBe(false);
    expect(sameReplyText('one', 'One')).toBe(false);
  });

  it('never calls two empty replies the same or alike', () => {
    for (const empty of ['', ' \n\t']) {
      expect(sameReplyText(empty, '')).toBe(false);
      expect(sameReplyText('', empty)).toBe(false);
      expect(resemblesReply(empty, '')).toBe(false);
      expect(resemblesReply(empty, 'text')).toBe(false);
      expect(resemblesReply('text', empty)).toBe(false);
    }
  });

  it('sees a resemblance in a shared start, either way round', () => {
    const start = 'one two '.repeat(20);
    expect(resemblesReply(start.replaceAll(' ', '\n'), `${start}and a tail`)).toBe(true);
    expect(resemblesReply(`${start}and a tail`, start.replaceAll(' ', '\n'))).toBe(true);
    expect(resemblesReply('one two', 'two one')).toBe(false);
  });

  it('takes a text under 80 non-whitespace characters only when both are the same', () => {
    const short = 'a'.repeat(79);
    expect(resemblesReply(short, `${short}b`)).toBe(false);
    expect(resemblesReply(`${short}b`, short)).toBe(false);
    expect(resemblesReply(`${short}b`, `${short}b and a tail`)).toBe(true);
    expect(resemblesReply(short, short)).toBe(true);
    expect(resemblesReply('one\ntwo', 'one two')).toBe(true);
    expect(resemblesReply('one two', 'one two and a tail')).toBe(false);
    expect(resemblesReply('', ' \n')).toBe(false);
  });

  it('calls a start provable from 80 characters, whitespace not counted', () => {
    expect(hasProvableStart('a'.repeat(79))).toBe(false);
    expect(hasProvableStart('a'.repeat(80))).toBe(true);
    expect(hasProvableStart('a '.repeat(79))).toBe(false);
    expect(hasProvableStart('a '.repeat(80))).toBe(true);
  });

  it('takes two texts of exactly 80 characters as alike when they are equal', () => {
    const exact = 'a'.repeat(80);
    expect(resemblesReply(exact, exact)).toBe(true);
    expect(resemblesReply(exact, `${exact.slice(0, 79)}b`)).toBe(false);
  });

  it('compares the first 80 characters and no further', () => {
    const start = 'a'.repeat(79);
    expect(resemblesReply(`${start}bX`, `${start}bY`)).toBe(true);
    expect(resemblesReply(`${start}X`, `${start}Y`)).toBe(false);
  });

  it('finds the reply in a stored exchange, ignoring whitespace only', () => {
    expect(holdsReply('{user}: hi\n{assistant}: one.\ntwo', 'one.two')).toBe(true);
    expect(holdsReply('{user}: hi\n{assistant}: one two more', 'one two')).toBe(false);
    expect(holdsReply('one two', 'one two')).toBe(false);
    expect(holdsReply('{user}: hi\n{assistant}: ', ' \n')).toBe(false);
  });

  it('finds a reply’s first 80 characters anywhere in a chunk', () => {
    const start = 'a'.repeat(80);
    expect(holdsReplyStart(`{user}: hi\n{assistant}: ${start}`, `${start} and a tail`)).toBe(true);
    expect(holdsReplyStart(`${'a'.repeat(40)}\n${'a'.repeat(40)}`, `${start}z`)).toBe(true);
    expect(holdsReplyStart('a'.repeat(79), `${start}z`)).toBe(false);
    expect(holdsReplyStart('anything', ' \n')).toBe(false);
  });
});
