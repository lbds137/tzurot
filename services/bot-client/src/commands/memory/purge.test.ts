/**
 * Tests for Memory Purge Handler
 *
 * Three entry points, each routed through CommandHandler:
 * - handlePurge: slash command renders the warning embed + buttons, returns.
 * - handlePurgeButton: proceed → showModal, cancel → update.
 * - handlePurgeModal: validates phrase, performs purge.
 *
 * The handler MUST NOT use `awaitMessageComponent` / `awaitModalSubmit` —
 * those race with CommandHandler and produce 10062 "Unknown interaction"
 * errors at random under load. See `.claude/rules/04-discord.md`.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { GatewayApiError } from '@tzurot/clients';
import type { z } from 'zod';
import type { MemoryStatsResponseSchema } from '@tzurot/common-types/schemas/api/memory';
import {
  handlePurge,
  handlePurgeButton,
  handlePurgeModal,
  handlePurgePersonaSelect,
  MEMORY_PURGE_OPERATION,
} from './purge.js';
import type {
  ButtonInteraction,
  ModalSubmitInteraction,
  StringSelectMenuInteraction,
} from 'discord.js';
import { makeOk, makeErr, asUserClient } from '../../test/gatewayClientStubs.js';

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

const clientsForMock = vi.hoisted(() => vi.fn());
vi.mock('../../utils/gatewayClients.js', () => ({
  clientsFor: clientsForMock,
}));

vi.mock('../../utils/commandHelpers.js', () => ({
  createDangerEmbed: vi.fn((_title: string, _description: string) => {
    const embed = {
      setFooter: vi.fn().mockReturnThis(),
      toJSON: () => ({ title: 'Test Danger' }),
    };
    return embed;
  }),
  createSuccessEmbed: vi.fn((_title: string, _description: string) => ({
    toJSON: () => ({ title: 'Test Success' }),
  })),
}));

const mockResolvePersonalityId = vi.fn();
vi.mock('./autocomplete.js', () => ({
  resolvePersonalityId: (...args: unknown[]) => mockResolvePersonalityId(...args),
}));

const PERSONALITY_ID = 'personality-uuid-123';
const PERSONALITY_NAME = 'Lilith';
const EXPECTED_PHRASE = 'DELETE LILITH MEMORIES';

interface MemoryClientStub {
  getStats: ReturnType<typeof vi.fn>;
  issuePurgeToken: ReturnType<typeof vi.fn>;
  purge: ReturnType<typeof vi.fn>;
}

function createStub(): MemoryClientStub {
  return {
    getStats: vi.fn(),
    issuePurgeToken: vi.fn(),
    purge: vi.fn(),
  };
}

let stub: MemoryClientStub;

function createMockContext(personality = 'lilith') {
  return {
    user: { id: 'user-123', username: 'testuser', globalName: 'testuser' },
    interaction: {
      user: { id: 'user-123', username: 'testuser' },
      options: {
        getString: (name: string, _required?: boolean) =>
          name === 'character' ? personality : null,
      },
    },
    editReply: vi.fn().mockResolvedValue(undefined),
  } as unknown as Parameters<typeof handlePurge>[0] & { editReply: ReturnType<typeof vi.fn> };
}

/** Build a ButtonInteraction with the parent message's embed footer carrying the personality name. */
function createMockButtonInteraction(
  customId: string,
  opts: { footerText?: string | null; userId?: string } = {}
) {
  // Use `in` check so explicit `null` overrides the default — `??` would replace null with the default.
  const footerText: string | null =
    'footerText' in opts && opts.footerText !== undefined
      ? opts.footerText
      : `Character: ${PERSONALITY_NAME}`;
  return {
    customId,
    user: { id: opts.userId ?? 'user-123' },
    message: {
      // The Tier-B factory reads invoker ownership from the parent message's
      // interactionMetadata (the original slash invoker).
      interactionMetadata: { user: { id: 'user-123' } },
      embeds: [
        {
          footer: footerText === null ? null : { text: footerText },
        },
      ],
    },
    update: vi.fn().mockResolvedValue(undefined),
    reply: vi.fn().mockResolvedValue(undefined),
    showModal: vi.fn().mockResolvedValue(undefined),
  } as unknown as ButtonInteraction & {
    update: ReturnType<typeof vi.fn>;
    reply: ReturnType<typeof vi.fn>;
    showModal: ReturnType<typeof vi.fn>;
  };
}

/** Build a ModalSubmitInteraction with parent-message embed footer. */
function createMockModalInteraction(
  phrase: string,
  opts: { customId?: string; footerText?: string | null; userId?: string } = {}
) {
  const customId =
    opts.customId ??
    `memory::destructive::modal_submit::${MEMORY_PURGE_OPERATION}::${PERSONALITY_ID}`;
  // Use `in` check so explicit `null` overrides the default — `??` would replace null with the default.
  const footerText: string | null =
    'footerText' in opts && opts.footerText !== undefined
      ? opts.footerText
      : `Character: ${PERSONALITY_NAME}`;
  const messageEdit = vi.fn().mockResolvedValue(undefined);
  return {
    customId,
    user: { id: opts.userId ?? 'user-123', username: 'testuser' },
    fields: {
      getTextInputValue: vi.fn((_fieldId: string) => phrase),
    },
    message:
      footerText === null
        ? null
        : {
            interactionMetadata: { user: { id: 'user-123' } },
            embeds: [{ footer: { text: footerText } }],
            edit: messageEdit,
          },
    isFromMessage: vi.fn(() => footerText !== null),
    update: vi.fn().mockResolvedValue(undefined),
    reply: vi.fn().mockResolvedValue(undefined),
    editReply: vi.fn().mockResolvedValue(undefined),
    _messageEdit: messageEdit,
  } as unknown as ModalSubmitInteraction & {
    update: ReturnType<typeof vi.fn>;
    reply: ReturnType<typeof vi.fn>;
    editReply: ReturnType<typeof vi.fn>;
    _messageEdit: ReturnType<typeof vi.fn>;
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  stub = createStub();
  clientsForMock.mockReturnValue({ userClient: asUserClient(stub) });
});

describe('handlePurge (slash command entry)', () => {
  it('shows error when personality not found', async () => {
    mockResolvePersonalityId.mockResolvedValue({ kind: 'not-found' });
    const context = createMockContext('unknown-personality');

    await handlePurge(context);

    expect(context.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('not found'),
    });
  });

  it('shows "try again" (unavailable), not "not found", when the personality list is unavailable', async () => {
    mockResolvePersonalityId.mockResolvedValue({ kind: 'unavailable' });
    const context = createMockContext('lilith');

    await handlePurge(context);

    expect(context.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('Autocomplete was unavailable'),
    });
    expect(stub.getStats).not.toHaveBeenCalled();
  });

  it('shows error when stats API fails', async () => {
    mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: PERSONALITY_ID });
    stub.getStats.mockResolvedValue(makeErr(500, 'Server error'));
    const context = createMockContext();

    await handlePurge(context);

    expect(context.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('Server error'),
    });
  });

  it('shows 404 message when personality not in stats', async () => {
    mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: PERSONALITY_ID });
    stub.getStats.mockResolvedValue(makeErr(404, 'Not found'));
    const context = createMockContext();

    await handlePurge(context);

    expect(context.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('not found'),
    });
  });

  it('shows "no memories" message when nothing to purge', async () => {
    mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: PERSONALITY_ID });
    stub.getStats.mockResolvedValue(
      makeOk({
        personalityId: PERSONALITY_ID,
        personalityName: PERSONALITY_NAME,
        personaId: 'persona-123',
        totalCount: 0,
        lockedCount: 0,
        oldestMemory: null,
        newestMemory: null,
        freshModeEnabled: false,
        personas: [],
      })
    );
    const context = createMockContext();

    await handlePurge(context);

    expect(context.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('No memories found'),
    });
  });

  it('renders warning embed + buttons (does NOT awaitMessageComponent)', async () => {
    mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: PERSONALITY_ID });
    stub.getStats.mockResolvedValue(
      makeOk({
        personalityId: PERSONALITY_ID,
        personalityName: PERSONALITY_NAME,
        personaId: 'persona-123',
        totalCount: 10,
        lockedCount: 2,
        oldestMemory: null,
        newestMemory: null,
        freshModeEnabled: false,
        personas: [],
      })
    );
    const context = createMockContext();

    await handlePurge(context);

    expect(context.editReply).toHaveBeenCalledTimes(1);
    const callArg = context.editReply.mock.calls[0][0];
    expect(callArg).toHaveProperty('embeds');
    expect(callArg).toHaveProperty('components');
  });
});

describe('handlePurgeButton (button routing)', () => {
  it('updates message on cancel', async () => {
    const interaction = createMockButtonInteraction(
      `memory::destructive::cancel_button::${MEMORY_PURGE_OPERATION}::${PERSONALITY_ID}`
    );

    await handlePurgeButton(interaction);

    expect(interaction.update).toHaveBeenCalledWith({
      content: 'Purge cancelled.',
      embeds: [],
      components: [],
    });
    expect(interaction.showModal).not.toHaveBeenCalled();
  });

  it('shows modal on proceed (no async work before showModal)', async () => {
    const interaction = createMockButtonInteraction(
      `memory::destructive::confirm_button::${MEMORY_PURGE_OPERATION}::${PERSONALITY_ID}`
    );

    await handlePurgeButton(interaction);

    expect(interaction.showModal).toHaveBeenCalledTimes(1);
    const modal = interaction.showModal.mock.calls[0][0];
    expect(modal.data.title).toBe('Confirm Deletion');
    // Derived from the button's own customId by the Tier-B factory.
    expect(modal.data.custom_id).toBe(
      `memory::destructive::modal_submit::${MEMORY_PURGE_OPERATION}::${PERSONALITY_ID}`
    );
  });

  it('rejects proceed without personalityId in customId', async () => {
    const interaction = createMockButtonInteraction(
      `memory::destructive::confirm_button::${MEMORY_PURGE_OPERATION}::`
    );

    await handlePurgeButton(interaction);

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('Malformed') })
    );
    expect(interaction.showModal).not.toHaveBeenCalled();
  });

  it('rejects proceed when footer state missing', async () => {
    const interaction = createMockButtonInteraction(
      `memory::destructive::confirm_button::${MEMORY_PURGE_OPERATION}::${PERSONALITY_ID}`,
      { footerText: null }
    );

    await handlePurgeButton(interaction);

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('missing required state') })
    );
    expect(interaction.showModal).not.toHaveBeenCalled();
  });

  it('rejects a well-formed step that is not a button step (modal_submit on a button)', async () => {
    const interaction = createMockButtonInteraction(
      `memory::destructive::modal_submit::${MEMORY_PURGE_OPERATION}`
    );

    await handlePurgeButton(interaction);

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('Unknown') })
    );
  });

  it('replies Malformed (parse null) for a step outside the enum', async () => {
    const interaction = createMockButtonInteraction(
      `memory::destructive::nonsense_button::${MEMORY_PURGE_OPERATION}`
    );
    await handlePurgeButton(interaction);
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('Malformed purge interaction') })
    );
    expect(interaction.showModal).not.toHaveBeenCalled();
  });

  it('rejects proceed click from a different user (cross-user guard)', async () => {
    const interaction = createMockButtonInteraction(
      `memory::destructive::confirm_button::${MEMORY_PURGE_OPERATION}::${PERSONALITY_ID}`,
      { userId: 'user-OTHER' }
    );

    await handlePurgeButton(interaction);

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('only the original command invoker'),
      })
    );
    expect(interaction.showModal).not.toHaveBeenCalled();
  });

  it('rejects cancel click from a different user (cross-user guard)', async () => {
    const interaction = createMockButtonInteraction(
      `memory::destructive::cancel_button::${MEMORY_PURGE_OPERATION}::${PERSONALITY_ID}`,
      { userId: 'user-OTHER' }
    );

    await handlePurgeButton(interaction);

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('only the original command invoker'),
      })
    );
    expect(interaction.update).not.toHaveBeenCalled();
  });
});

describe('handlePurgeModal (modal submission)', () => {
  it('rejects mismatched confirmation phrase', async () => {
    const interaction = createMockModalInteraction('wrong phrase');

    await handlePurgeModal(interaction);

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('did not match') })
    );
    expect(stub.issuePurgeToken).not.toHaveBeenCalled();
    expect(stub.purge).not.toHaveBeenCalled();
  });

  it('accepts case-mismatched confirmation phrase (case-insensitive compare matches API)', async () => {
    // Case-insensitive compare matches the api-gateway's own .toUpperCase()
    // validation. A user typing the phrase in lowercase shouldn't fail the
    // client gate when the server would accept it.
    stub.issuePurgeToken.mockResolvedValueOnce(
      makeOk({
        purgeToken: 'purge_test0000test0002',
        personalityId: PERSONALITY_ID,
        personalityName: PERSONALITY_NAME,
      })
    );
    stub.purge.mockResolvedValueOnce(
      makeOk({
        deletedCount: 0,
        lockedPreserved: 0,
        personalityId: PERSONALITY_ID,
        personalityName: PERSONALITY_NAME,
        message: 'ok',
      })
    );

    const interaction = createMockModalInteraction('delete lilith memories');
    await handlePurgeModal(interaction);

    // Doesn't reject — proceeds to the token-issue + purge round-trip.
    expect(interaction.reply).not.toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('did not match') })
    );
    expect(stub.issuePurgeToken).toHaveBeenCalledTimes(1);
    expect(stub.purge).toHaveBeenCalledTimes(1);
  });

  it('trims whitespace before validating and forwards trimmed phrase to /purge/token', async () => {
    stub.issuePurgeToken.mockResolvedValueOnce(
      makeOk({
        purgeToken: 'purge_test0000test0001',
        personalityId: PERSONALITY_ID,
        personalityName: PERSONALITY_NAME,
      })
    );
    stub.purge.mockResolvedValueOnce(
      makeOk({
        deletedCount: 5,
        lockedPreserved: 0,
        personalityId: PERSONALITY_ID,
        personalityName: PERSONALITY_NAME,
        message: 'ok',
      })
    );
    const interaction = createMockModalInteraction(`  ${EXPECTED_PHRASE}  `);

    await handlePurgeModal(interaction);

    expect(stub.issuePurgeToken).toHaveBeenCalledWith({
      personalityId: PERSONALITY_ID,
      confirmationPhrase: EXPECTED_PHRASE,
    });
  });

  it('performs purge as token-handshake (issue → consume) and reports success', async () => {
    stub.issuePurgeToken.mockResolvedValueOnce(
      makeOk({
        purgeToken: 'purge_test0000test0001',
        personalityId: PERSONALITY_ID,
        personalityName: PERSONALITY_NAME,
      })
    );
    stub.purge.mockResolvedValueOnce(
      makeOk({
        deletedCount: 8,
        lockedPreserved: 2,
        personalityId: PERSONALITY_ID,
        personalityName: PERSONALITY_NAME,
        message: 'ok',
      })
    );
    const interaction = createMockModalInteraction(EXPECTED_PHRASE);

    await handlePurgeModal(interaction);

    expect(interaction.update).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('Purging') })
    );
    expect(stub.issuePurgeToken).toHaveBeenCalledWith({
      personalityId: PERSONALITY_ID,
      confirmationPhrase: EXPECTED_PHRASE,
    });
    expect(stub.purge).toHaveBeenCalledWith({ purgeToken: 'purge_test0000test0001' });
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ embeds: expect.any(Array) })
    );
  });

  it('renders the applied-outcome copy when the success render throws after the purge applied', async () => {
    stub.issuePurgeToken.mockResolvedValueOnce(
      makeOk({
        purgeToken: 'purge_test0000test0001',
        personalityId: PERSONALITY_ID,
        personalityName: PERSONALITY_NAME,
      })
    );
    stub.purge.mockResolvedValueOnce(
      makeOk({
        deletedCount: 8,
        lockedPreserved: 2,
        personalityId: PERSONALITY_ID,
        personalityName: PERSONALITY_NAME,
        message: 'ok',
      })
    );
    const interaction = createMockModalInteraction(EXPECTED_PHRASE);
    interaction.editReply.mockRejectedValueOnce(new Error('Discord API blip'));

    await handlePurgeModal(interaction);

    // The purge already applied — the fallback must confirm it with this
    // caller's copy, never a failure/retry framing over the applied write.
    expect(stub.purge).toHaveBeenCalledTimes(1);
    expect(interaction.editReply).toHaveBeenCalledTimes(2);
    expect(interaction.editReply).toHaveBeenLastCalledWith({
      content: expect.stringContaining(
        'The memories were purged, but showing the result failed. Use /memory browse to verify.'
      ),
      embeds: [],
      components: [],
    });
  });

  it('reports failure when token issuance fails (confirmation rejected server-side)', async () => {
    stub.issuePurgeToken.mockResolvedValueOnce(makeErr(400, 'Confirmation required'));
    const interaction = createMockModalInteraction(EXPECTED_PHRASE);

    await handlePurgeModal(interaction);

    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('Confirmation required') })
    );
    // Only the token-issue call should have run; no execute attempt.
    expect(stub.issuePurgeToken).toHaveBeenCalledTimes(1);
    expect(stub.purge).not.toHaveBeenCalled();
  });

  it('reports failure when execute step fails after token issuance', async () => {
    stub.issuePurgeToken.mockResolvedValueOnce(
      makeOk({
        purgeToken: 'purge_test0000test0001',
        personalityId: PERSONALITY_ID,
        personalityName: PERSONALITY_NAME,
      })
    );
    stub.purge.mockResolvedValueOnce(makeErr(500, 'Database error'));
    const interaction = createMockModalInteraction(EXPECTED_PHRASE);

    await handlePurgeModal(interaction);

    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('Database error') })
    );
  });

  it('rejects modal with missing personalityId in customId', async () => {
    const interaction = createMockModalInteraction(EXPECTED_PHRASE, {
      customId: `memory::destructive::modal_submit::${MEMORY_PURGE_OPERATION}::`,
    });

    await handlePurgeModal(interaction);

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('Malformed') })
    );
  });

  it('rejects modal when footer state lost', async () => {
    const interaction = createMockModalInteraction(EXPECTED_PHRASE, { footerText: null });

    await handlePurgeModal(interaction);

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('Confirmation state lost') })
    );
  });

  it('rejects modal submission from a different user (cross-user guard)', async () => {
    const interaction = createMockModalInteraction(EXPECTED_PHRASE, {
      userId: 'user-OTHER',
    });

    await handlePurgeModal(interaction);

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('only the original command invoker'),
      })
    );
    expect(stub.issuePurgeToken).not.toHaveBeenCalled();
  });
});

describe('handlePurge top-level error catch (regression: was removed in routing refactor)', () => {
  it('catches unexpected errors and surfaces a friendly message', async () => {
    mockResolvePersonalityId.mockRejectedValue(new Error('Unexpected boom'));
    const context = createMockContext();

    await handlePurge(context);

    expect(context.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('Failed to load the memories'),
    });
  });

  it('a READ-phase timeout never claims a write "may still be applying"', async () => {
    // The read-classified-as-write false-claim class: the entry catch only
    // wraps the resolve/getStats READ phase, so a typed timeout there must
    // render a load failure, never the write-uncertain shape.
    mockResolvePersonalityId.mockRejectedValue(
      new GatewayApiError('Failed to fetch: 0 - timed out', 0, 'timeout')
    );
    const context = createMockContext();

    await handlePurge(context);

    const reply = (context.editReply as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0] as {
      content: string;
    };
    expect(reply.content).toContain("Couldn't load the memories");
    expect(reply.content).not.toContain('may still be applying');
  });
});

describe('persona scope (picker, scoped warning, token binding)', () => {
  const PERSONA_A = '11111111-1111-4111-8111-111111111111';
  const PERSONA_B = '22222222-2222-4222-8222-222222222222';
  const TWO_PERSONAS = [
    { personaId: PERSONA_A, name: 'Alpha', totalCount: 4, lockedCount: 1 },
    { personaId: PERSONA_B, name: 'Beta', totalCount: 6, lockedCount: 2 },
  ];

  function statsWith(personas: typeof TWO_PERSONAS) {
    return makeOk({
      personalityId: PERSONALITY_ID,
      personalityName: PERSONALITY_NAME,
      personaId: PERSONA_A,
      totalCount: 10,
      lockedCount: 3,
      oldestMemory: null,
      newestMemory: null,
      freshModeEnabled: false,
      personas,
    } satisfies z.infer<typeof MemoryStatsResponseSchema>);
  }

  function createSelectInteraction(value: string, opts: { invokerId?: string } = {}) {
    return {
      customId: `memory::purge-persona::${PERSONALITY_ID}`,
      values: [value],
      user: { id: opts.invokerId ?? 'user-123' },
      message: { interactionMetadata: { user: { id: 'user-123' } } },
      deferUpdate: vi.fn().mockResolvedValue(undefined),
      editReply: vi.fn().mockResolvedValue(undefined),
      reply: vi.fn().mockResolvedValue(undefined),
    } as unknown as StringSelectMenuInteraction & {
      deferUpdate: ReturnType<typeof vi.fn>;
      editReply: ReturnType<typeof vi.fn>;
      reply: ReturnType<typeof vi.fn>;
    };
  }

  const footerOf = (arg: { embeds: { data: { footer?: { text: string } } }[] }) =>
    arg.embeds[0].data.footer?.text;

  describe('handlePurge', () => {
    it('shows the persona picker (not the warning) when 2+ personas hold memories', async () => {
      mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: PERSONALITY_ID });
      stub.getStats.mockResolvedValue(statsWith(TWO_PERSONAS));
      const context = createMockContext();

      await handlePurge(context);

      const reply = context.editReply.mock.calls[0][0];
      expect(reply).not.toHaveProperty('embeds');
      const select = reply.components[0].toJSON().components[0];
      expect(select.custom_id).toBe(`memory::purge-persona::${PERSONALITY_ID}`);
      expect(select.options).toEqual([
        { label: '1. Alpha — 4 memories', value: PERSONA_A },
        { label: '2. Beta — 6 memories', value: PERSONA_B },
        { label: '3. All personas (10)', value: 'all' },
      ]);
    });

    it('goes straight to the warning, with no Scope segment, for a single persona', async () => {
      mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: PERSONALITY_ID });
      stub.getStats.mockResolvedValue(statsWith(TWO_PERSONAS.slice(0, 1)));
      const context = createMockContext();

      await handlePurge(context);

      expect(footerOf(context.editReply.mock.calls[0][0])).toBe(`Character: ${PERSONALITY_NAME}`);
    });
  });

  describe('handlePurgePersonaSelect', () => {
    it('acks first, re-fetches stats, and renders a warning scoped to the chosen persona', async () => {
      stub.getStats.mockResolvedValue(statsWith(TWO_PERSONAS));
      const interaction = createSelectInteraction(PERSONA_B);

      await handlePurgePersonaSelect(interaction);

      expect(interaction.deferUpdate).toHaveBeenCalledTimes(1);
      expect(stub.getStats).toHaveBeenCalledWith({ personalityId: PERSONALITY_ID });
      const edit = interaction.editReply.mock.calls[0][0];
      expect(edit.embeds[0].data.description).toContain('ALL 4 memories');
      expect(edit.embeds[0].data.description).toContain('persona **Beta**');
      expect(edit.embeds[0].data.description).toContain('**2** locked');
      expect(footerOf(edit)).toBe(`Character: ${PERSONALITY_NAME} · Scope: ${PERSONA_B}`);
    });

    it('renders the all-personas warning with the totals for "all"', async () => {
      stub.getStats.mockResolvedValue(statsWith(TWO_PERSONAS));
      const interaction = createSelectInteraction('all');

      await handlePurgePersonaSelect(interaction);

      const edit = interaction.editReply.mock.calls[0][0];
      expect(edit.embeds[0].data.description).toContain('ALL 7 memories');
      expect(edit.embeds[0].data.description).toContain('all your personas');
      expect(footerOf(edit)).toBe(`Character: ${PERSONALITY_NAME} · Scope: all`);
    });

    it('shows no warning when the chosen persona was emptied since the picker rendered', async () => {
      stub.getStats.mockResolvedValue(statsWith(TWO_PERSONAS.slice(0, 1)));
      const interaction = createSelectInteraction(PERSONA_B);

      await handlePurgePersonaSelect(interaction);

      expect(interaction.editReply).toHaveBeenCalledWith({
        content: 'That persona has no memories left.',
        embeds: [],
        components: [],
      });
    });

    it('rejects a non-invoker before acking', async () => {
      const interaction = createSelectInteraction(PERSONA_A, { invokerId: 'someone-else' });

      await handlePurgePersonaSelect(interaction);

      expect(interaction.deferUpdate).not.toHaveBeenCalled();
      expect(stub.getStats).not.toHaveBeenCalled();
      expect(interaction.reply).toHaveBeenCalledTimes(1);
    });
  });

  describe('scope round trip through button and modal', () => {
    const scopedFooter = (scope: string) => `Character: ${PERSONALITY_NAME} · Scope: ${scope}`;
    const purgeOk = () =>
      stub.purge.mockResolvedValueOnce(
        makeOk({
          deletedCount: 3,
          lockedPreserved: 0,
          personalityId: PERSONALITY_ID,
          personalityName: PERSONALITY_NAME,
          message: 'ok',
        })
      );
    const tokenOk = () =>
      stub.issuePurgeToken.mockResolvedValueOnce(
        makeOk({
          purgeToken: 'purge_test0000test0003',
          personalityId: PERSONALITY_ID,
          personalityName: PERSONALITY_NAME,
        })
      );

    it('sends personaId to issuePurgeToken for a single-persona scope', async () => {
      tokenOk();
      purgeOk();
      const interaction = createMockModalInteraction(EXPECTED_PHRASE, {
        footerText: scopedFooter(PERSONA_A),
      });

      await handlePurgeModal(interaction);

      expect(stub.issuePurgeToken).toHaveBeenCalledWith({
        personalityId: PERSONALITY_ID,
        confirmationPhrase: EXPECTED_PHRASE,
        personaId: PERSONA_A,
      });
    });

    it.each([
      ['an explicit all scope', scopedFooter('all')],
      ['a footer with no Scope segment', `Character: ${PERSONALITY_NAME}`],
    ])('omits personaId for %s', async (_label, footerText) => {
      tokenOk();
      purgeOk();
      const interaction = createMockModalInteraction(EXPECTED_PHRASE, { footerText });

      await handlePurgeModal(interaction);

      expect(stub.issuePurgeToken).toHaveBeenCalledWith({
        personalityId: PERSONALITY_ID,
        confirmationPhrase: EXPECTED_PHRASE,
      });
    });

    it('parses scope and phrase from the END of a footer whose name contains " · "', async () => {
      tokenOk();
      purgeOk();
      const interaction = createMockModalInteraction('DELETE A · B MEMORIES', {
        footerText: `Character: A · B · Scope: ${PERSONA_A}`,
      });

      await handlePurgeModal(interaction);

      expect(stub.issuePurgeToken).toHaveBeenCalledWith({
        personalityId: PERSONALITY_ID,
        confirmationPhrase: 'DELETE A · B MEMORIES',
        personaId: PERSONA_A,
      });
    });

    it('treats a malformed Scope segment as a validation error, never as "all"', async () => {
      const modal = createMockModalInteraction(EXPECTED_PHRASE, {
        footerText: scopedFooter('not-a-uuid'),
      });
      await handlePurgeModal(modal);
      expect(modal.reply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('unreadable') })
      );
      expect(stub.issuePurgeToken).not.toHaveBeenCalled();

      const button = createMockButtonInteraction(
        `memory::destructive::confirm_button::${MEMORY_PURGE_OPERATION}::${PERSONALITY_ID}`,
        { footerText: scopedFooter('not-a-uuid') }
      );
      await handlePurgeButton(button);
      expect(button.showModal).not.toHaveBeenCalled();
      expect(button.reply).toHaveBeenCalledTimes(1);
    });

    it('names the persona scope in the success embed', async () => {
      tokenOk();
      purgeOk();
      const interaction = createMockModalInteraction(EXPECTED_PHRASE, {
        footerText: scopedFooter(PERSONA_A),
      });

      await handlePurgeModal(interaction);

      const { createSuccessEmbed } = await import('../../utils/commandHelpers.js');
      expect(createSuccessEmbed).toHaveBeenCalledWith(
        'Memories Purged',
        expect.stringContaining('from the selected persona')
      );
    });
  });
});
