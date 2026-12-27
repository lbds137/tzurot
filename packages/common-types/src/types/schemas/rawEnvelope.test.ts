import { describe, it, expect } from 'vitest';
import { rawAssemblyInputsSchema } from './rawEnvelope.js';

describe('rawAssemblyInputsSchema — guild/attachment raw forms', () => {
  const base = { rawMessageContent: 'hello' };

  it('parses an envelope without the raw guild/attachment fields (ABSENT)', () => {
    const result = rawAssemblyInputsSchema.safeParse(base);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.rawParticipantGuildInfo).toBeUndefined();
      expect(result.data.rawExtendedContextImageAttachments).toBeUndefined();
      expect(result.data.rawActiveGuildMemberInfo).toBeUndefined();
      expect(result.data.rawMessageEmbedsXml).toBeUndefined();
    }
  });

  it('accepts rawMessageEmbedsXml and preserves it through a parse', () => {
    const embeds = ['<embed index="1" type="rich"><title>Unfurled Link</title></embed>'];
    const result = rawAssemblyInputsSchema.safeParse({
      ...base,
      rawMessageEmbedsXml: embeds,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.rawMessageEmbedsXml).toEqual(embeds);
    }
  });

  it('parses the discord:-keyed guild map, the uncapped image list, and the active scalar', () => {
    const result = rawAssemblyInputsSchema.safeParse({
      ...base,
      rawParticipantGuildInfo: {
        'discord:111': { roles: ['Admin', 'Dev'], displayColor: '#FF00FF' },
      },
      rawExtendedContextImageAttachments: [
        {
          url: 'https://cdn/img.png',
          contentType: 'image/png',
          id: 'a1',
          sourceDiscordMessageId: 'm1',
        },
      ],
      rawActiveGuildMemberInfo: { roles: ['Mod'], joinedAt: '2024-01-01T00:00:00.000Z' },
    });
    expect(result.success).toBe(true);
  });

  it('preserves EMPTY guild map and image list (not collapsed to absent)', () => {
    const result = rawAssemblyInputsSchema.safeParse({
      ...base,
      rawParticipantGuildInfo: {},
      rawExtendedContextImageAttachments: [],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.rawParticipantGuildInfo).toEqual({});
      expect(result.data.rawExtendedContextImageAttachments).toEqual([]);
    }
  });

  it('rejects guild entries exceeding the role cap (shared guildMemberInfoSchema rule)', () => {
    const result = rawAssemblyInputsSchema.safeParse({
      ...base,
      rawActiveGuildMemberInfo: { roles: ['a', 'b', 'c', 'd', 'e', 'f'] },
    });
    expect(result.success).toBe(false);
  });
});

describe('rawAssemblyInputsSchema — rawBlockDeniedDiscordIds', () => {
  const base = { rawMessageContent: 'hello' };

  it('parses an envelope from an older sender that omits the field', () => {
    const result = rawAssemblyInputsSchema.safeParse(base);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.rawBlockDeniedDiscordIds).toBeUndefined();
    }
  });

  it('preserves the id list through a parse', () => {
    const result = rawAssemblyInputsSchema.safeParse({
      ...base,
      rawBlockDeniedDiscordIds: ['111', '222'],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.rawBlockDeniedDiscordIds).toEqual(['111', '222']);
    }
  });

  it('rejects non-string ids', () => {
    const result = rawAssemblyInputsSchema.safeParse({
      ...base,
      rawBlockDeniedDiscordIds: [111],
    });
    expect(result.success).toBe(false);
  });
});

describe('rawAssemblyInputsSchema — rawIsForwarded', () => {
  const base = { rawMessageContent: 'forwarded text' };

  it('parses payloads both with rawIsForwarded: true and without rawIsForwarded', () => {
    const withField = rawAssemblyInputsSchema.safeParse({ ...base, rawIsForwarded: true });
    expect(withField.success).toBe(true);
    if (withField.success) {
      expect(withField.data.rawIsForwarded).toBe(true);
    }

    const withoutField = rawAssemblyInputsSchema.safeParse(base);
    expect(withoutField.success).toBe(true);
    if (withoutField.success) {
      expect(withoutField.data.rawIsForwarded).toBeUndefined();
    }
  });

  it('rolling-deploy compatibility: an older schema without rawIsForwarded strips the unknown key cleanly', () => {
    const oldSchema = rawAssemblyInputsSchema.omit({ rawIsForwarded: true });
    const parsed = oldSchema.safeParse({ ...base, rawIsForwarded: true });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data).toEqual(base);
    }
  });
});
