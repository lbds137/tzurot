import { describe, it, expect, vi } from 'vitest';
import { deleteSupersededVoices } from './supersededVoices.js';

const CURRENT = 'tzurot-foo_11111111';

const voices = [
  { id: 'current', name: CURRENT },
  { id: 'older', name: 'tzurot-foo_22222222' },
  { id: 'unversioned', name: 'tzurot-foo' },
  { id: 'other-slug', name: 'tzurot-foo-bar_22222222' },
  { id: 'other-unversioned', name: 'tzurot-foo-bar' },
  { id: 'not-ours', name: 'foo' },
];

function run(deleteVoice: (voice: { id: string }) => Promise<void>) {
  return deleteSupersededVoices({ voices, slug: 'foo', currentName: CURRENT, deleteVoice });
}

const ids = (list: { id: string }[]): string[] => list.map(v => v.id);

describe('deleteSupersededVoices', () => {
  it('deletes only other versions and the unversioned name of this slug', async () => {
    const deleteVoice = vi.fn().mockResolvedValue(undefined);

    const remaining = await run(deleteVoice);

    expect(deleteVoice.mock.calls.map(([v]) => v.id)).toEqual(['older', 'unversioned']);
    expect(ids(remaining)).toEqual(['current', 'other-slug', 'other-unversioned', 'not-ours']);
  });

  it('counts a 404 as deleted', async () => {
    const remaining = await run(vi.fn().mockRejectedValue({ status: 404 }));

    expect(ids(remaining)).not.toContain('older');
  });

  it('keeps a voice whose delete failed and carries on', async () => {
    const deleteVoice = vi
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValue(undefined);

    const remaining = await run(deleteVoice);

    expect(deleteVoice).toHaveBeenCalledTimes(2);
    expect(ids(remaining)).toContain('older');
    expect(ids(remaining)).not.toContain('unversioned');
  });
});
