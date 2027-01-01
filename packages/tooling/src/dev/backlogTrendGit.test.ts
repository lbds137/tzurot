import { describe, expect, it } from 'vitest';
import { parseCatFileBatch } from './backlogTrendGit.js';

describe('parseCatFileBatch', () => {
  it('parses multi-byte UTF-8 blobs, empty blobs, and skips missing entries using byte offsets', () => {
    const utf8Body = 'Summary — em-dash, ellipsis…, emoji 🚀, 日本語\nsecond line';
    const utf8Bytes = Buffer.from(utf8Body, 'utf-8');
    const asciiBody = 'plain ascii';
    const asciiBytes = Buffer.from(asciiBody, 'utf-8');

    const payload = Buffer.concat([
      Buffer.from(`oid111 blob ${utf8Bytes.length}\n`, 'utf-8'),
      utf8Bytes,
      Buffer.from('\n', 'utf-8'),
      Buffer.from('oidmissing missing\n', 'utf-8'),
      Buffer.from('oidempty blob 0\n\n', 'utf-8'),
      Buffer.from('oidbad blob notanumber\n', 'utf-8'),
      Buffer.from(`oid222 blob ${asciiBytes.length}\n`, 'utf-8'),
      asciiBytes,
      Buffer.from('\n', 'utf-8'),
    ]);

    const parsed = parseCatFileBatch(payload);
    expect(parsed.size).toBe(3);
    expect(parsed.get('oid111')).toBe(utf8Body);
    expect(parsed.get('oidempty')).toBe('');
    expect(parsed.get('oid222')).toBe(asciiBody);
    expect(parsed.has('oidmissing')).toBe(false);
    expect(parsed.has('oidbad')).toBe(false);
  });

  it('stops cleanly on a truncated payload without throwing', () => {
    const truncated = Buffer.from('oid111 blob 50\nshort', 'utf-8');
    expect(parseCatFileBatch(truncated).size).toBe(0);
  });
});
