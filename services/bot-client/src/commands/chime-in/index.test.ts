/**
 * Tests for /chime-in (top-level character summon command surface)
 *
 * The turn logic itself is covered by services/character/characterTurn.test.ts
 * and services/character/chimeInTag.test.ts; this file pins the command wiring:
 * definition shape, the character-vs-tag XOR and its dispatch, and the
 * two-handler autocomplete chain.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AutocompleteInteraction } from 'discord.js';
import type {
  DeferredCommandContext,
  SafeCommandContext,
} from '../../utils/commandContext/types.js';

vi.mock('../../services/character/characterTurn.js', () => ({
  handleChimeIn: vi.fn().mockResolvedValue(undefined),
}));

const mockRunTagChimeIn = vi.fn();
vi.mock('../../services/character/chimeInTag.js', async importActual => {
  const actual = await importActual<typeof import('../../services/character/chimeInTag.js')>();
  return {
    ...actual,
    runTagChimeIn: (...args: unknown[]) => mockRunTagChimeIn(...args),
  };
});

const mockHandlePersonalityAutocomplete = vi.fn();
const mockHandleTagAutocomplete = vi.fn();
vi.mock('../../utils/autocomplete/index.js', () => ({
  handlePersonalityAutocomplete: (...args: unknown[]) => mockHandlePersonalityAutocomplete(...args),
  handleTagAutocomplete: (...args: unknown[]) => mockHandleTagAutocomplete(...args),
}));

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  };
});

import chimeInCommand from './index.js';
import { handleChimeIn } from '../../services/character/characterTurn.js';
import { SUMMON_AS_OPTION_NAME } from '../../services/character/summonAs.js';
import { CHIME_IN_OWNER_USAGE_DETAIL } from '../../services/character/chimeInTag.js';

/**
 * A context whose interaction answers the typed-option readers. The generated
 * `chimeInOptions` reads through `interaction.options.get*`, so the stub
 * answers by option name.
 */
const makeContext = (
  values: {
    character?: string | null;
    tag?: string | null;
    owner?: { id: string } | null;
    as?: string | null;
    incognito?: boolean | null;
  } = {}
): SafeCommandContext => {
  const resolved = {
    character: values.character ?? null,
    tag: values.tag ?? null,
    owner: values.owner ?? null,
    as: values.as ?? null,
    incognito: values.incognito ?? null,
  };
  return {
    interaction: {
      options: {
        getString: (name: string) => resolved[name as 'character' | 'tag' | 'as'] ?? null,
        getBoolean: (name: string) => (name === 'incognito' ? resolved.incognito : null),
        getUser: (name: string) => (name === 'owner' ? resolved.owner : null),
      },
    },
    editReply: vi.fn().mockResolvedValue(undefined),
  } as unknown as SafeCommandContext;
};

/**
 * `SafeCommandContext` is the union across deferral modes, and only the
 * deferred arm has `editReply` — narrow to that arm for the assertions.
 */
const editReplyOf = (context: SafeCommandContext) => (context as DeferredCommandContext).editReply;

describe('/chime-in command', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockHandlePersonalityAutocomplete.mockResolvedValue(true);
    mockHandleTagAutocomplete.mockResolvedValue(true);
    mockRunTagChimeIn.mockResolvedValue(undefined);
  });

  describe('command definition', () => {
    it('is named chime-in and defers ephemerally', () => {
      expect(chimeInCommand.data.name).toBe('chime-in');
      expect(chimeInCommand.deferralMode).toBe('ephemeral');
    });

    it('declares character and tag as optional selectors, both autocompleted', () => {
      const json = chimeInCommand.data.toJSON();
      const byName = new Map(json.options?.map(opt => [opt.name, opt]));

      // Discord has no native XOR and requires required options first, so both
      // selectors are optional and the exclusivity is enforced at runtime.
      expect(byName.get('character')?.required).not.toBe(true);
      expect(byName.get('tag')?.required).not.toBe(true);
      expect(byName.get('character')).toMatchObject({ autocomplete: true });
      expect(byName.get('tag')).toMatchObject({ autocomplete: true });
    });

    it('declares the options in order: character, tag, owner, as', () => {
      const json = chimeInCommand.data.toJSON();
      // Order matters to the reader: owner sits between the tag it modifies
      // and the as modifier.
      expect(json.options?.map(opt => opt.name)).toEqual(['character', 'tag', 'owner', 'as']);
    });

    it('offers an optional user-typed owner option (Discord native mention picker)', () => {
      const json = chimeInCommand.data.toJSON();
      const ownerOption = json.options?.find(opt => opt.name === 'owner');
      // Type 6 is Discord's APPLICATION_COMMAND_OPTION_TYPE USER — the mention
      // picker, not a string input.
      expect(ownerOption).toMatchObject({ type: 6 });
      expect(ownerOption?.required).not.toBe(true);
      expect(ownerOption).toMatchObject({
        description: 'Only consider characters owned by this user (requires tag)',
      });
    });

    it('offers an optional as option with the two summon choices', () => {
      const json = chimeInCommand.data.toJSON();
      const byName = new Map(json.options?.map(opt => [opt.name, opt]));
      expect(byName.get('as')?.required).not.toBe(true);
      expect(byName.get('as')).toMatchObject({ type: 3 });
      expect(byName.get('as')).toMatchObject({
        choices: [{ value: 'me' }, { value: 'stranger' }],
      });
      expect(byName.get('incognito')).toBeUndefined();
    });

    it('names the as option with the literal SUMMON_AS_OPTION_NAME', () => {
      const json = chimeInCommand.data.toJSON();
      expect(json.options?.map(opt => opt.name)).toContain(SUMMON_AS_OPTION_NAME);
    });

    it("keeps the as description within Discord's 100-character limit", () => {
      const json = chimeInCommand.data.toJSON();
      const asOption = json.options?.find(opt => opt.name === 'as');
      expect(asOption?.description).toBe(
        'Who the character thinks is asking. Default: a stranger.'
      );
      expect(asOption?.description.length).toBeLessThanOrEqual(100);
    });
  });

  describe('execute — selector XOR', () => {
    it('routes a character to the single-turn engine, passing the slug down', async () => {
      const context = makeContext({ character: 'seraphina' });

      await chimeInCommand.execute(context);

      // Seam assertion: the slug crosses as an ARGUMENT, which is what stops a
      // null selector from falling through to a random pick inside the engine.
      expect(handleChimeIn).toHaveBeenCalledWith(context, 'seraphina');
      expect(mockRunTagChimeIn).not.toHaveBeenCalled();
    });

    it('routes a tag to the fan-out, forwarding the as choice as the anonymity flag', async () => {
      const context = makeContext({ tag: 'fantasy', as: 'me' });

      await chimeInCommand.execute(context);

      expect(mockRunTagChimeIn).toHaveBeenCalledWith(context, {
        tag: 'fantasy',
        ownerDiscordId: null,
        incognitoOption: false,
      });
      expect(handleChimeIn).not.toHaveBeenCalled();
    });

    it('routes a tag with the old incognito option alone, as a fallback', async () => {
      const context = makeContext({ tag: 'fantasy', incognito: false });

      await chimeInCommand.execute(context);

      expect(mockRunTagChimeIn).toHaveBeenCalledWith(context, {
        tag: 'fantasy',
        ownerDiscordId: null,
        incognitoOption: false,
      });
    });

    it('routes tag + owner to the fan-out, forwarding the owner id (never a username)', async () => {
      const context = makeContext({ tag: 'fantasy', owner: { id: 'user-999' } });

      await chimeInCommand.execute(context);

      expect(mockRunTagChimeIn).toHaveBeenCalledWith(context, {
        tag: 'fantasy',
        ownerDiscordId: 'user-999',
        incognitoOption: null,
      });
      expect(handleChimeIn).not.toHaveBeenCalled();
    });

    it('rejects owner with character (no tag) with the owner-usage detail, running no turn', async () => {
      const context = makeContext({ character: 'seraphina', owner: { id: 'user-999' } });

      await chimeInCommand.execute(context);

      expect(handleChimeIn).not.toHaveBeenCalled();
      expect(mockRunTagChimeIn).not.toHaveBeenCalled();
      expect(editReplyOf(context)).toHaveBeenCalledWith({
        content: expect.stringContaining('`owner` narrows the `tag` pool'),
      });
      expect(editReplyOf(context)).toHaveBeenCalledWith({
        content: expect.stringContaining(CHIME_IN_OWNER_USAGE_DETAIL),
      });
    });

    it('rejects owner alone with the owner-usage detail', async () => {
      const context = makeContext({ owner: { id: 'user-999' } });

      await chimeInCommand.execute(context);

      expect(handleChimeIn).not.toHaveBeenCalled();
      expect(mockRunTagChimeIn).not.toHaveBeenCalled();
      expect(editReplyOf(context)).toHaveBeenCalledWith({
        content: expect.stringContaining(CHIME_IN_OWNER_USAGE_DETAIL),
      });
    });

    // Deliberate behavior, pinned so a validation reorder can't silently flip
    // it: `owner` is a tag modifier, so with BOTH selectors and owner present
    // the owner hint is what fires — never the both-selectors hint.
    it('pins that character+tag+owner shows the owner hint (not the both-selectors hint)', async () => {
      const context = makeContext({
        character: 'seraphina',
        tag: 'fantasy',
        owner: { id: 'user-999' },
      });

      await chimeInCommand.execute(context);

      expect(handleChimeIn).not.toHaveBeenCalled();
      expect(mockRunTagChimeIn).not.toHaveBeenCalled();
      expect(editReplyOf(context)).toHaveBeenCalledWith({
        content: expect.stringContaining(CHIME_IN_OWNER_USAGE_DETAIL),
      });
    });

    it('rejects both selectors at once', async () => {
      const context = makeContext({ character: 'seraphina', tag: 'fantasy' });

      await chimeInCommand.execute(context);

      expect(handleChimeIn).not.toHaveBeenCalled();
      expect(mockRunTagChimeIn).not.toHaveBeenCalled();
      expect(editReplyOf(context)).toHaveBeenCalledWith({
        content: expect.stringContaining('not both'),
      });
    });

    it('rejects neither selector', async () => {
      const context = makeContext();

      await chimeInCommand.execute(context);

      expect(handleChimeIn).not.toHaveBeenCalled();
      expect(mockRunTagChimeIn).not.toHaveBeenCalled();
      expect(editReplyOf(context)).toHaveBeenCalledWith({
        content: expect.stringContaining('not neither'),
      });
    });
  });

  describe('autocomplete', () => {
    const makeInteraction = (focusedName: string): AutocompleteInteraction =>
      ({
        user: { id: 'user-123' },
        options: { getFocused: vi.fn().mockReturnValue({ name: focusedName, value: '' }) },
        respond: vi.fn().mockResolvedValue(undefined),
        responded: false,
      }) as unknown as AutocompleteInteraction;

    it('offers the full accessible pool for character (not owner-scoped)', async () => {
      await chimeInCommand.autocomplete!(makeInteraction('character'));

      expect(mockHandlePersonalityAutocomplete).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ optionName: 'character', ownedOnly: false })
      );
      expect(mockHandleTagAutocomplete).not.toHaveBeenCalled();
    });

    it('falls through to the tag handler when character declines', async () => {
      mockHandlePersonalityAutocomplete.mockResolvedValue(false);

      await chimeInCommand.autocomplete!(makeInteraction('tag'));

      expect(mockHandleTagAutocomplete).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ optionName: 'tag' })
      );
    });

    it('responds with an empty list when neither handler claims the option', async () => {
      mockHandlePersonalityAutocomplete.mockResolvedValue(false);
      mockHandleTagAutocomplete.mockResolvedValue(false);
      const interaction = makeInteraction('as');

      await chimeInCommand.autocomplete!(interaction);

      expect(interaction.respond).toHaveBeenCalledWith([]);
    });
  });
});
