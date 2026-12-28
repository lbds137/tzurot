import { describe, it, expect, vi, beforeEach } from 'vitest';
import { recordActiveGuildInfo, type GuildMemberInfoRecorder } from './guildInfoWriteThrough.js';

const GUILD = '123456789012345678';
const INFO = { roles: ['Admin'], displayColor: '#FF00FF' };

describe('recordActiveGuildInfo', () => {
  let record: GuildMemberInfoRecorder['record'];

  beforeEach(() => {
    record = vi.fn<GuildMemberInfoRecorder['record']>().mockResolvedValue(undefined);
  });

  it('records the observation against the internal user id', async () => {
    await recordActiveGuildInfo({ record }, GUILD, 'internal-1', INFO);

    expect(record).toHaveBeenCalledWith(GUILD, [{ userId: 'internal-1', info: INFO }]);
  });

  it('records nothing in a DM', async () => {
    await recordActiveGuildInfo({ record }, null, 'internal-1', INFO);

    expect(record).not.toHaveBeenCalled();
  });

  it('records nothing when the envelope carried no observation', async () => {
    await recordActiveGuildInfo({ record }, GUILD, 'internal-1', undefined);

    expect(record).not.toHaveBeenCalled();
  });
});
