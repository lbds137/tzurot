/**
 * Chain test: `/memory mode set|status` and repointed `/memory fresh|incognito`
 * handlers -> real `UserClient` (`@tzurot/clients` + `ROUTE_MANIFEST` Zod
 * validation) -> in-process stateful two-switch HTTP double mirroring
 * `sessionModeStore` and `/api/user/memory/{mode,fresh}`.
 *
 * `services/bot-client` cannot import `services/api-gateway` (depcruise
 * `no-cross-service-imports`), so the HTTP boundary is served in-process via
 * `vi.stubGlobal('fetch', ...)` over a stateful two-switch store keyed by
 * `(target, switch)` with `Date.now()` expiries.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { asActor, UserClient } from '@tzurot/clients';
import {
  MEMORY_MODE_DURATIONS,
  SESSION_MODE_SWITCHES,
  SetSessionModeRequestSchema,
  EnableMemoryModeRequestSchema,
  DisableMemoryModeRequestSchema,
  sessionModeFor,
  type MemoryModeDuration,
  type SessionMode,
} from '@tzurot/common-types/types/memory-modes';
import { handleModeSet, handleModeStatus } from './mode.js';
import { handleFreshEnable, handleFreshDisable } from './fresh.js';
import { handleIncognitoEnable, handleIncognitoDisable } from './incognito.js';
import { OLD_COMMAND_POINTER, type SessionModeEntry } from './modeText.js';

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

const mockResolvePersonalityId = vi.fn();
const mockGetPersonalityName = vi.fn();
vi.mock('./autocomplete.js', () => ({
  resolvePersonalityId: (...args: unknown[]) => mockResolvePersonalityId(...args),
  getPersonalityName: (...args: unknown[]) => mockGetPersonalityName(...args),
}));

const USER_ID = '278863839632818186';
const LILITH_ID = '550e8400-e29b-41d4-a716-446655440002';
const PERSONALITY_NAMES: Record<string, string> = { [LILITH_ID]: 'Lilith' };

interface StoredSwitch {
  enabledAt: string;
  expiresAt: string | null;
  duration: MemoryModeDuration;
}

/**
 * In-process stateful store mirroring `sessionModeStore` + `memoryModeHandlers`
 * over two independent switches (`fresh`, `incognito`) per target.
 */
function createGatewayDouble() {
  const switches = new Map<
    string,
    { fresh: StoredSwitch | null; incognito: StoredSwitch | null }
  >();
  const requests: { method: string; path: string; body?: unknown }[] = [];

  const getTarget = (target: string) => {
    const raw = switches.get(target) ?? { fresh: null, incognito: null };
    const prune = (s: StoredSwitch | null) =>
      s !== null && s.expiresAt !== null && Date.parse(s.expiresAt) <= Date.now() ? null : s;
    const pruned = { fresh: prune(raw.fresh), incognito: prune(raw.incognito) };
    if (pruned.fresh === null && pruned.incognito === null) {
      switches.delete(target);
    } else {
      switches.set(target, pruned);
    }
    return pruned;
  };

  const entryFor = (target: string): SessionModeEntry => {
    const t = getTarget(target);
    const mode = sessionModeFor({ fresh: t.fresh !== null, incognito: t.incognito !== null });
    const endings = [t.fresh, t.incognito].flatMap(s =>
      s === null || s.expiresAt === null ? [] : [s.expiresAt]
    );
    if (endings.length === 0) {
      return { personalityId: target, mode, expiresAt: null, nextMode: null };
    }
    const expiresAt = endings.reduce((a, b) => (Date.parse(a) < Date.parse(b) ? a : b));
    const nextMode = sessionModeFor({
      fresh: t.fresh !== null && t.fresh.expiresAt !== expiresAt,
      incognito: t.incognito !== null && t.incognito.expiresAt !== expiresAt,
    });
    return { personalityId: target, mode, expiresAt, nextMode };
  };

  const effectiveFor = (target: string): SessionMode => {
    const own = getTarget(target);
    const all = getTarget('all');
    return sessionModeFor({
      fresh: own.fresh !== null || all.fresh !== null,
      incognito: own.incognito !== null || all.incognito !== null,
    });
  };

  const makeSwitch = (duration: MemoryModeDuration): StoredSwitch => {
    const now = Date.now();
    const ttl = MEMORY_MODE_DURATIONS[duration];
    return {
      enabledAt: new Date(now).toISOString(),
      expiresAt: ttl === null ? null : new Date(now + ttl).toISOString(),
      duration,
    };
  };

  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });

  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    );
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    requests.push({ method, path: `${url.pathname}${url.search}`, body });

    if (url.pathname === '/api/user/memory/mode' && method === 'PUT') {
      const parsed = SetSessionModeRequestSchema.parse(body);
      const previousMode = entryFor(parsed.personalityId).mode;
      const desired = SESSION_MODE_SWITCHES[parsed.mode];
      const sw = makeSwitch(parsed.duration ?? 'forever');
      switches.set(parsed.personalityId, {
        fresh: desired.fresh ? sw : null,
        incognito: desired.incognito ? sw : null,
      });
      const entry = entryFor(parsed.personalityId);
      const effectiveMode = effectiveFor(parsed.personalityId);
      return json({
        personalityId: parsed.personalityId,
        personalityName:
          parsed.personalityId === 'all' ? null : (PERSONALITY_NAMES[parsed.personalityId] ?? null),
        previousMode,
        entry,
        effectiveMode,
      });
    }

    if (url.pathname === '/api/user/memory/mode' && method === 'GET') {
      const personalityId = url.searchParams.get('personalityId');
      if (personalityId === null) {
        const targets = [...switches.keys()];
        const sessions = targets.map(entryFor).filter(e => e.mode !== 'normal');
        return json({ sessions, effectiveMode: null });
      }
      const targets = personalityId === 'all' ? ['all'] : [personalityId, 'all'];
      const sessions = targets.map(entryFor).filter(e => e.mode !== 'normal');
      return json({ sessions, effectiveMode: effectiveFor(personalityId) });
    }

    if (url.pathname === '/api/user/memory/fresh' && method === 'POST') {
      const parsed = EnableMemoryModeRequestSchema.parse(body);
      const current = getTarget(parsed.personalityId);
      const wasAlreadyActive = current.fresh !== null;
      const freshSw = current.fresh ?? makeSwitch(parsed.duration);
      switches.set(parsed.personalityId, { fresh: freshSw, incognito: current.incognito });
      return json(
        {
          session: {
            userId: USER_ID,
            personalityId: parsed.personalityId,
            ...freshSw,
          },
          timeRemaining: parsed.duration,
          wasAlreadyActive,
          message: 'Fresh mode enabled',
        },
        wasAlreadyActive ? 200 : 201
      );
    }

    if (url.pathname === '/api/user/memory/fresh' && method === 'DELETE') {
      const parsed = DisableMemoryModeRequestSchema.parse(body);
      const current = getTarget(parsed.personalityId);
      const disabled = current.fresh !== null;
      switches.set(parsed.personalityId, { fresh: null, incognito: current.incognito });
      return json({ disabled, message: disabled ? 'Disabled' : 'Not active' });
    }

    return json({ error: 'NOT_FOUND', message: `Unhandled ${method} ${url.pathname}` }, 404);
  });

  return { fetchImpl, requests, getTarget };
}

describe('memory mode real-chain: command handlers -> UserClient -> gateway routes', () => {
  let double: ReturnType<typeof createGatewayDouble>;
  let editReply: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-24T20:00:00.000Z'));
    vi.clearAllMocks();
    double = createGatewayDouble();
    vi.stubGlobal('fetch', double.fetchImpl);
    editReply = vi.fn().mockResolvedValue(undefined);

    const userClient = new UserClient({
      baseUrl: 'https://gateway.test',
      serviceSecret: 'test-secret',
      actor: asActor(USER_ID),
      user: { discordId: USER_ID, username: 'lila', displayName: 'Lila', isBot: false },
    });
    clientsForMock.mockReturnValue({ userClient });
    mockResolvePersonalityId.mockImplementation((_client, input: string) =>
      input === 'lilith'
        ? Promise.resolve({ kind: 'found', id: LILITH_ID })
        : Promise.resolve({ kind: 'not-found' })
    );
    mockGetPersonalityName.mockImplementation((_client, id: string) =>
      Promise.resolve(PERSONALITY_NAMES[id] ?? null)
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function makeContext(opts: {
    mode?: string | null;
    character?: string | null;
    timeframe?: string | null;
  }) {
    return {
      user: { id: USER_ID, username: 'lila' },
      interaction: {
        user: { id: USER_ID, username: 'lila' },
        options: {
          getString: (name: string) => {
            if (name === 'mode') return opts.mode ?? null;
            if (name === 'character') return opts.character ?? null;
            if (name === 'timeframe') return opts.timeframe ?? null;
            return null;
          },
        },
      },
      editReply,
    } as unknown as Parameters<typeof handleModeSet>[0];
  }

  function lastReply(): string {
    return (editReply.mock.calls.at(-1)?.[0] as { content: string }).content;
  }

  it('/memory mode set sets both switches in one PUT and /memory mode status reads it back', async () => {
    await handleModeSet(makeContext({ mode: 'incognito', character: 'lilith', timeframe: '1h' }));

    const puts = double.requests.filter(
      r => r.method === 'PUT' && r.path === '/api/user/memory/mode'
    );
    expect(puts).toHaveLength(1);
    expect(double.getTarget(LILITH_ID).fresh).not.toBeNull();
    expect(double.getTarget(LILITH_ID).incognito).not.toBeNull();
    expect(lastReply()).toContain('👻 **Incognito is on for Lilith**');

    await handleModeStatus(makeContext({ character: 'lilith' }));
    expect(lastReply()).toContain('👻 **Incognito** applies to Lilith.');
    expect(lastReply()).toContain('👻 **Incognito** with Lilith · ends <t:');
  });

  it('/memory mode set while all is stricter leaves all untouched and names all mode, end, and effectiveMode', async () => {
    await handleModeSet(makeContext({ mode: 'incognito', character: 'all', timeframe: '4h' }));
    await handleModeSet(makeContext({ mode: 'normal', character: 'lilith' }));

    const expectedAllTs = `<t:${Math.floor(Date.parse('2026-12-25T00:00:00.000Z') / 1000)}:R>`;
    expect(double.getTarget('all').incognito).not.toBeNull();
    expect(lastReply()).toContain(
      `You set Normal for Lilith, but Incognito is on for all characters until ${expectedAllTs}, so Incognito applies here too.`
    );
    expect(lastReply()).not.toContain('Back to normal');
  });

  it('/memory fresh enable on Off the record becomes Incognito with separate end times preserved', async () => {
    await handleModeSet(makeContext({ mode: 'offRecord', character: 'lilith', timeframe: '4h' }));
    await handleFreshEnable(makeContext({ character: 'lilith', timeframe: '30m' }));

    const freshTs = `<t:${Math.floor(Date.parse('2026-12-24T20:30:00.000Z') / 1000)}:R>`;
    const state = double.getTarget(LILITH_ID);
    expect(state.fresh?.expiresAt).toBe('2026-12-24T20:30:00.000Z');
    expect(state.incognito?.expiresAt).toBe('2026-12-25T00:00:00.000Z');
    expect(lastReply()).toContain(`👻 **Incognito is on for Lilith** · ends ${freshTs}`);
    expect(lastReply()).toContain(
      'You were already off the record, so nothing from this chat is kept either.'
    );
    expect(lastReply().endsWith(OLD_COMMAND_POINTER)).toBe(true);

    await handleModeStatus(makeContext({ character: null }));
    expect(lastReply()).toContain(
      `👻 **Incognito** with Lilith until ${freshTs}, then Off the record`
    );
  });

  it('/memory fresh disable on Incognito becomes Off the record and preserves the incognito expiry', async () => {
    await handleModeSet(makeContext({ mode: 'offRecord', character: 'lilith', timeframe: '4h' }));
    await handleFreshEnable(makeContext({ character: 'lilith', timeframe: '30m' }));
    await handleFreshDisable(makeContext({ character: 'lilith' }));

    const incognitoTs = `<t:${Math.floor(Date.parse('2026-12-25T00:00:00.000Z') / 1000)}:R>`;
    const state = double.getTarget(LILITH_ID);
    expect(state.fresh).toBeNull();
    expect(state.incognito?.expiresAt).toBe('2026-12-25T00:00:00.000Z');
    expect(lastReply()).toContain(`🤫 **You're off the record with Lilith** · ends ${incognitoTs}`);
    expect(lastReply()).toContain('This chat is still not kept.');
    expect(lastReply().endsWith(OLD_COMMAND_POINTER)).toBe(true);
  });

  it('/memory incognito enable replaces a running mode with Incognito and incognito disable returns to Normal', async () => {
    await handleModeSet(makeContext({ mode: 'fresh', character: 'lilith', timeframe: '4h' }));
    await handleIncognitoEnable(makeContext({ character: 'lilith', timeframe: '30m' }));

    const newTs = `<t:${Math.floor(Date.parse('2026-12-24T20:30:00.000Z') / 1000)}:R>`;
    expect(double.getTarget(LILITH_ID).fresh?.expiresAt).toBe('2026-12-24T20:30:00.000Z');
    expect(double.getTarget(LILITH_ID).incognito?.expiresAt).toBe('2026-12-24T20:30:00.000Z');
    expect(lastReply()).toContain(`👻 **Incognito is on for Lilith** · ends ${newTs}`);
    expect(lastReply()).toContain('**Incognito changed:**');

    await handleIncognitoDisable(makeContext({ character: 'lilith' }));
    expect(double.getTarget(LILITH_ID).fresh).toBeNull();
    expect(double.getTarget(LILITH_ID).incognito).toBeNull();
    expect(lastReply()).toContain('✅ **Back to normal with Lilith**');
    expect(lastReply()).toContain('What you said while Incognito was on stays out of its memory.');
  });

  it('/memory incognito disable clears Fresh-only too and returns to Normal truthfully', async () => {
    await handleModeSet(makeContext({ mode: 'fresh', character: 'lilith', timeframe: '4h' }));
    await handleIncognitoDisable(makeContext({ character: 'lilith' }));

    expect(double.getTarget(LILITH_ID).fresh).toBeNull();
    expect(double.getTarget(LILITH_ID).incognito).toBeNull();
    expect(lastReply()).toContain('✅ **Back to normal with Lilith**');
    expect(lastReply()).not.toContain('stays out of its memory');
    expect(lastReply().endsWith(OLD_COMMAND_POINTER)).toBe(true);
  });
});
