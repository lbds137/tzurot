import { describe, it, expect } from 'vitest';
import { EXPORT_NOTES, type AccountExportData } from './AccountExportAssembler.js';
import { buildAccountExportFiles } from './AccountExportFiles.js';

const NOW = new Date('2026-07-15T12:00:00Z');

function makeData(overrides: Partial<AccountExportData> = {}): AccountExportData {
  return {
    meta: { exportedAt: NOW.toISOString(), formatVersion: 3, notes: ['no secrets ever'] },
    profile: {
      username: 'alice',
      discordId: '123456789012345678',
      timezone: null,
      nsfwVerified: false,
      nsfwVerifiedAt: null,
      notifyEnabled: true,
      notifyLevel: 'minor',
      createdAt: NOW,
      configDefaults: null,
    },
    personas: [],
    characters: [],
    personalityDirectory: [],
    conversationHistory: [],
    memories: [],
    facts: [],
    pendingMemories: [],
    personalityConfigs: [],
    personaHistoryConfigs: [],
    llmConfigs: [],
    ttsConfigs: [],
    personalAliases: [],
    apiKeyMetadata: [],
    credentialMetadata: [],
    usageSummary: [],
    feedback: [],
    importJobs: [],
    exportJobs: [],
    releaseDeliveries: [],
    shapesMappings: [],
    guildInfos: [],
    commandEvents: [],
    adminSettings: null,
    ...overrides,
  } as AccountExportData;
}

describe('buildAccountExportFiles', () => {
  it('always emits README, directory, profile pair, top-level pairs, and JSON-only sections', () => {
    const files = buildAccountExportFiles(makeData());

    expect(files['README.md']).toContain('# Tzurot Account Export');
    expect(files['README.md']).toContain('no secrets ever');
    expect(files['personality-directory.json']).toBe('[]');
    expect(files['profile.json']).toContain('"username": "alice"');
    expect(files['profile.md']).toContain('# Account Profile');
    expect(files['pending-memories.json']).toBe('[]');
    expect(files['pending-memories.md']).toContain('# Pending Memories');
    expect(files['feedback.json']).toBe('[]');
    expect(files['feedback.md']).toContain('# Feedback');
    expect(files['usage-summary.md']).toContain('# Usage Summary');
    for (const jsonOnly of [
      'configs/llm.json',
      'configs/tts.json',
      'configs/personality-overrides.json',
      'configs/persona-history.json',
      'configs/user-defaults.json',
      'configs/aliases.json',
      'account/api-key-metadata.json',
      'account/credential-metadata.json',
      'account/jobs.json',
      'account/release-deliveries.json',
      'account/shapes-mappings.json',
      'account/server-details.json',
      'telemetry/command-events.json',
    ]) {
      expect(files[jsonOnly]).toBeDefined();
      expect(files[`${jsonOnly.replace('.json', '.md')}`]).toBeUndefined();
    }
  });

  it('writes the command-events telemetry file as JSON-only, with a README count row', () => {
    const files = buildAccountExportFiles(
      makeData({ commandEvents: [{ id: 'ce-1', command: 'help', outcome: 'ok' }] })
    );

    expect(files['telemetry/command-events.json']).toContain('"command": "help"');
    expect(files['telemetry/command-events.md']).toBeUndefined();
    expect(files['README.md']).toContain('**Command events:** 1');
  });

  it('emits admin-settings only when present (superuser), and notes it in the README', () => {
    const withoutAdmin = buildAccountExportFiles(makeData());
    expect(withoutAdmin['account/admin-settings.json']).toBeUndefined();
    expect(withoutAdmin['README.md']).not.toContain('admin settings');

    const withAdmin = buildAccountExportFiles(
      makeData({ adminSettings: { id: 'a1', systemSettings: { fallbackModel: 'x' } } as never })
    );
    expect(withAdmin['account/admin-settings.json']).toContain('"id": "a1"');
    expect(withAdmin['README.md']).toContain('admin settings');
  });

  it("README's 'What is NOT included' section documents the memory-bookkeeping exclusion", () => {
    const files = buildAccountExportFiles(
      makeData({ meta: { exportedAt: NOW.toISOString(), formatVersion: 3, notes: EXPORT_NOTES } })
    );

    expect(files['README.md']).toContain('## What is NOT included');
    expect(files['README.md']).toContain('Memory rows omit internal bookkeeping');
  });

  it('writes user-defaults from the profile config-cascade defaults', () => {
    const files = buildAccountExportFiles(
      makeData({
        profile: {
          ...makeData().profile,
          configDefaults: { maxImages: 4 },
        },
      })
    );
    expect(files['configs/user-defaults.json']).toContain('"maxImages": 4');
  });

  it('writes one json/md pair per persona, stem = sanitized name + id prefix', () => {
    const files = buildAccountExportFiles(
      makeData({
        personas: [
          {
            id: 'aaaabbbb-1111-2222-3333-444444444444',
            name: 'Ny x/…',
            preferredName: null,
            pronouns: null,
            description: null,
            content: 'about',
            ownerId: 'u1',
            createdAt: NOW,
            updatedAt: NOW,
            digests: [],
          },
        ] as AccountExportData['personas'],
      })
    );

    expect(files['personas/Ny_x__-aaaabbbb.json']).toContain('"name": "Ny x/…"');
    expect(files['personas/Ny_x__-aaaabbbb.md']).toContain('# Ny x/…');
  });

  it('folders character-scoped sections by directory slug, falling back to unknown-<id8>', () => {
    const files = buildAccountExportFiles(
      makeData({
        personalityDirectory: [{ id: 'char-1', name: 'Azura', slug: 'azura' }],
        memories: [
          {
            id: 'mem-1',
            personalityId: 'char-1',
            content: 'remembered',
            createdAt: NOW,
            isLocked: false,
            visibility: 'normal',
            type: 'memory',
            isSummarized: false,
            thinkingContent: null,
          },
          {
            id: 'mem-2',
            personalityId: 'feedbeef-0000-0000-0000-000000000000',
            content: 'orphaned',
            createdAt: NOW,
            isLocked: false,
            visibility: 'normal',
            type: 'memory',
            isSummarized: false,
            thinkingContent: null,
          },
        ] as unknown as AccountExportData['memories'],
      })
    );

    expect(files['memories/azura.json']).toContain('remembered');
    expect(files['memories/azura.md']).toContain('# Memories — Azura');
    expect(files['memories/unknown-feedbeef.json']).toContain('orphaned');
    expect(files['memories/unknown-feedbeef.md']).toContain('# Memories — Unknown character');
  });

  it('uses persona preferred names as transcript speakers', () => {
    const files = buildAccountExportFiles(
      makeData({
        personas: [
          {
            id: 'persona-1',
            name: 'Nyx',
            preferredName: 'Vee',
            pronouns: null,
            description: null,
            content: 'about',
            ownerId: 'u1',
            createdAt: NOW,
            updatedAt: NOW,
            digests: [],
          },
        ] as AccountExportData['personas'],
        personalityDirectory: [{ id: 'char-1', name: 'Azura', slug: 'azura' }],
        conversationHistory: [
          {
            id: 'msg-1',
            channelId: 'chan-1',
            guildId: null,
            personalityId: 'char-1',
            personaId: 'persona-1',
            role: 'user',
            content: 'hello',
            createdAt: NOW,
            deletedAt: null,
            editedAt: null,
            thinkingContent: null,
          },
        ] as unknown as AccountExportData['conversationHistory'],
      })
    );

    expect(files['conversations/azura.md']).toContain('Vee:');
    // Persona files keep the real name even when a preferred name exists.
    expect(files['personas/Nyx-persona-.json']).toBeDefined();
  });

  it('writes character definition pairs keyed by slug', () => {
    const files = buildAccountExportFiles(
      makeData({
        characters: [
          {
            id: 'char-1',
            name: 'azura',
            displayName: 'Azura',
            slug: 'azura',
            isPublic: true,
            createdAt: NOW,
            characterInfo: 'sea spirit',
            personalityTraits: 'calm',
            personalityTone: null,
            personalityAge: null,
            personalityAppearance: null,
            personalityLikes: null,
            personalityDislikes: null,
            conversationalGoals: null,
            conversationalExamples: null,
          },
        ] as unknown as AccountExportData['characters'],
      })
    );

    expect(files['characters/azura.json']).toContain('"slug": "azura"');
    expect(files['characters/azura.md']).toContain('sea spirit');
    expect(files['README.md']).toContain('**Characters (owned or co-owned):** 1');
  });

  it('writes populated pending memories, personal aliases, and server details with README counts', () => {
    const files = buildAccountExportFiles(
      makeData({
        personalityDirectory: [{ id: 'char-1', name: 'Azura', slug: 'azura' }],
        pendingMemories: [
          {
            id: 'pm-1',
            conversationHistoryId: null,
            personaId: 'persona-1',
            personalityId: 'char-1',
            text: 'waiting to embed',
            metadata: { channelId: 'chan-1' },
            createdAt: NOW,
          },
        ],
        personalAliases: [
          {
            id: 'alias-1',
            alias: 'az',
            personalityId: 'char-1',
            userId: 'user-1',
            createdAt: NOW,
            updatedAt: NOW,
          },
        ],
        guildInfos: [
          {
            userId: 'user-1',
            guildId: '700000000000000001',
            roles: ['Member'],
            displayColor: '#336699',
            joinedAt: NOW,
            observedAt: NOW,
          },
        ],
      })
    );

    expect(files['pending-memories.json']).toContain('waiting to embed');
    expect(files['pending-memories.md']).toContain('**Character:** Azura (azura)');
    expect(files['pending-memories.md']).toContain('waiting to embed');
    expect(files['configs/aliases.json']).toContain('"alias": "az"');
    expect(files['configs/aliases.md']).toBeUndefined();
    expect(files['account/server-details.json']).toContain('700000000000000001');
    expect(files['account/server-details.md']).toBeUndefined();
    expect(files['README.md']).toContain('**Pending memories:** 1');
    expect(files['README.md']).toContain('**Personal aliases:** 1');
    expect(files['README.md']).toContain('**Server details:** 1');
  });
});
