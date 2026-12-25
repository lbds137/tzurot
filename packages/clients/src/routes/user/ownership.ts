/**
 * User-audience ownership routes.
 *
 * CRUD on user-owned entities: personalities, personas, and per-personality
 * persona pinning (persona override). All routes require a provisioned user.
 *
 * Split out of resources.ts purely as a max-lines / file-organization concern.
 * Mounted at `/api/user/*` after the route-prefix cutover.
 */

import { z } from 'zod';
import { MODEL_SLOTS } from '@tzurot/common-types/constants/ai';
import { GATEWAY_TIMEOUTS } from '@tzurot/common-types/constants/discord';
import {
  ClearOverrideResponseSchema,
  CreateOverrideResponseSchema,
  CreatePersonaResponseSchema,
  DeletePersonaResponseSchema,
  GetPersonaResponseSchema,
  ListPersonaOverridesResponseSchema,
  ListPersonasResponseSchema,
  OverrideInfoResponseSchema,
  PersonaCreateSchema,
  PersonaDeleteImpactResponseSchema,
  PersonaUpdateSchema,
  SetDefaultPersonaResponseSchema,
  SetOverrideResponseSchema,
  SetPersonaOverrideSchema,
  UpdatePersonaResponseSchema,
} from '@tzurot/common-types/schemas/api/persona';
import {
  AddPersonalityAliasRequestSchema,
  AddPersonalityAliasResponseSchema,
  CreatePersonalityResponseSchema,
  DeletePersonalityResponseSchema,
  GetPersonalityResponseSchema,
  ListMyAliasesResponseSchema,
  ListPersonalitiesResponseSchema,
  ListPersonalityAliasesResponseSchema,
  PersonalityCreateSchema,
  PersonalityDeletePreviewResponseSchema,
  PersonalityUpdateSchema,
  RemovePersonalityAliasResponseSchema,
  SetVisibilitySchema,
} from '@tzurot/common-types/schemas/api/personality';
import {
  ClearPersonalityDefaultConfigResponseSchema,
  SetPersonalityDefaultConfigRequestSchema,
  SetPersonalityDefaultConfigResponseSchema,
} from '@tzurot/common-types/schemas/api/personalityDefaultConfig';
import type { RouteDef } from '../types.js';

const PERSONALITY_DETAIL_PATH = '/personality/:slug';
const PERSONALITY_DEFAULT_CONFIG_PATH = '/personality/:slug/default-config';
const PERSONA_DETAIL_PATH = '/persona/:id';
const PERSONA_OVERRIDE_DETAIL_PATH = '/persona/override/:personalitySlug';

export const userOwnershipRoutes = {
  // ============================================================================
  // Personality CRUD (user owns their own personalities)
  // ============================================================================

  listPersonalities: {
    audience: 'user',
    method: 'get',
    path: '/personality',
    id: 'listPersonalities',
    output: ListPersonalitiesResponseSchema,
    requiresProvisionedUser: true,
    meta: { safeRead: true },
    // DEFERRED budget: dual-context like listPersonas — the
    // character browse path (fetchAllCharacters) reads it post-defer and can
    // list many characters; the autocomplete caller self-caps at Discord's 3s
    // deadline regardless of this value.
    timeoutMs: GATEWAY_TIMEOUTS.DEFERRED,
  },

  getPersonality: {
    audience: 'user',
    method: 'get',
    path: PERSONALITY_DETAIL_PATH,
    id: 'getPersonality',
    params: { slug: z.string() },
    output: GetPersonalityResponseSchema,
    requiresProvisionedUser: true,
    meta: { safeRead: true },
    // Pinned to DEFERRED explicitly: called as the first leg of
    // settings/overrides dashboards (alongside resolveCascade/
    // resolvePersonalityCascade) post-defer, and slow-DB conditions can
    // stall it before the cascade is even attempted. Matches the tier of
    // the cascade routes it pairs with, independent of the read default.
    timeoutMs: GATEWAY_TIMEOUTS.DEFERRED,
  },

  createPersonality: {
    audience: 'user',
    method: 'post',
    path: '/personality',
    id: 'createPersonality',
    input: PersonalityCreateSchema,
    output: CreatePersonalityResponseSchema,
    requiresProvisionedUser: true,
  },

  updatePersonality: {
    audience: 'user',
    method: 'put',
    path: PERSONALITY_DETAIL_PATH,
    id: 'updatePersonality',
    params: { slug: z.string() },
    input: PersonalityUpdateSchema,
    output: GetPersonalityResponseSchema,
    requiresProvisionedUser: true,
    meta: { idempotent: true },
  },

  setPersonalityVisibility: {
    audience: 'user',
    method: 'patch',
    path: '/personality/:slug/visibility',
    id: 'setPersonalityVisibility',
    params: { slug: z.string() },
    input: SetVisibilitySchema,
    output: GetPersonalityResponseSchema,
    requiresProvisionedUser: true,
  },

  getPersonalityDeletePreview: {
    audience: 'user',
    method: 'get',
    path: '/personality/:slug/delete-preview',
    id: 'getPersonalityDeletePreview',
    params: { slug: z.string() },
    output: PersonalityDeletePreviewResponseSchema,
    requiresProvisionedUser: true,
    meta: { safeRead: true },
    timeoutMs: GATEWAY_TIMEOUTS.DEFERRED,
  },

  deletePersonality: {
    audience: 'user',
    method: 'delete',
    path: PERSONALITY_DETAIL_PATH,
    id: 'deletePersonality',
    params: { slug: z.string() },
    output: DeletePersonalityResponseSchema,
    requiresProvisionedUser: true,
  },

  setPersonalityDefaultConfig: {
    audience: 'user',
    method: 'put',
    path: PERSONALITY_DEFAULT_CONFIG_PATH,
    id: 'setPersonalityDefaultConfig',
    params: { slug: z.string() },
    query: { slot: z.enum(MODEL_SLOTS).optional() },
    input: SetPersonalityDefaultConfigRequestSchema,
    output: SetPersonalityDefaultConfigResponseSchema,
    requiresProvisionedUser: true,
    meta: { idempotent: true },
  },

  clearPersonalityDefaultConfig: {
    audience: 'user',
    method: 'delete',
    path: PERSONALITY_DEFAULT_CONFIG_PATH,
    id: 'clearPersonalityDefaultConfig',
    params: { slug: z.string() },
    query: { slot: z.enum(MODEL_SLOTS).optional() },
    output: ClearPersonalityDefaultConfigResponseSchema,
    requiresProvisionedUser: true,
    meta: { idempotent: true },
  },

  // ============================================================================
  // Personality aliases (v2-parity management; rows also resolve @mentions)
  // ============================================================================

  listPersonalityAliases: {
    audience: 'user',
    method: 'get',
    path: '/personality/:slug/aliases',
    id: 'listPersonalityAliases',
    params: { slug: z.string() },
    output: ListPersonalityAliasesResponseSchema,
    requiresProvisionedUser: true,
    meta: { safeRead: true },
  },

  addPersonalityAlias: {
    audience: 'user',
    method: 'post',
    path: '/personality/:slug/aliases',
    id: 'addPersonalityAlias',
    params: { slug: z.string() },
    input: AddPersonalityAliasRequestSchema,
    output: AddPersonalityAliasResponseSchema,
    requiresProvisionedUser: true,
  },

  removePersonalityAlias: {
    audience: 'user',
    method: 'delete',
    path: '/personality/:slug/aliases/:alias',
    id: 'removePersonalityAlias',
    params: { slug: z.string(), alias: z.string() },
    // Which tier to remove from; the handler defaults to 'user' (your own
    // personal row). 'global' is bot-owner-only.
    query: { scope: z.string().optional() },
    output: RemovePersonalityAliasResponseSchema,
    requiresProvisionedUser: true,
    meta: { idempotent: true },
  },

  listMyAliases: {
    audience: 'user',
    method: 'get',
    // Literal path — the route sorter registers it before the
    // parameterized /personality/:slug sibling, so a character can never
    // shadow it (and 'my-aliases' is not a reachable slug shape anyway).
    path: '/personality/my-aliases',
    id: 'listMyAliases',
    output: ListMyAliasesResponseSchema,
    requiresProvisionedUser: true,
    meta: { safeRead: true },
  },

  // ============================================================================
  // Persona CRUD
  // ============================================================================

  listPersonas: {
    audience: 'user',
    method: 'get',
    path: '/persona',
    id: 'listPersonas',
    output: ListPersonasResponseSchema,
    requiresProvisionedUser: true,
    meta: { safeRead: true },
    // Dual-context route: the browse commands fetch this post-defer and need
    // the longer budget, while autocomplete callers are bounded by Discord's
    // own 3s deadline regardless of this value. DEFERRED serves the slower
    // consumer without endangering the autocomplete path.
    timeoutMs: GATEWAY_TIMEOUTS.DEFERRED,
  },

  getPersona: {
    audience: 'user',
    method: 'get',
    path: PERSONA_DETAIL_PATH,
    id: 'getPersona',
    params: { id: z.string() },
    output: GetPersonaResponseSchema,
    requiresProvisionedUser: true,
    meta: { safeRead: true },
    // Pinned to DEFERRED explicitly: persona CRUD is driven from post-defer
    // dashboards (profile view/edit), not the autocomplete hot path, so it
    // keeps the 10s budget even if the read default ever moves.
    timeoutMs: GATEWAY_TIMEOUTS.DEFERRED,
  },

  getPersonaDeleteImpact: {
    audience: 'user',
    method: 'get',
    path: '/persona/:id/delete-impact',
    id: 'getPersonaDeleteImpact',
    params: { id: z.string() },
    output: PersonaDeleteImpactResponseSchema,
    requiresProvisionedUser: true,
    meta: { safeRead: true },
    timeoutMs: GATEWAY_TIMEOUTS.DEFERRED,
  },

  createPersona: {
    audience: 'user',
    method: 'post',
    path: '/persona',
    id: 'createPersona',
    input: PersonaCreateSchema,
    output: CreatePersonaResponseSchema,
    requiresProvisionedUser: true,
  },

  updatePersona: {
    audience: 'user',
    method: 'put',
    path: PERSONA_DETAIL_PATH,
    id: 'updatePersona',
    params: { id: z.string() },
    input: PersonaUpdateSchema,
    output: UpdatePersonaResponseSchema,
    requiresProvisionedUser: true,
    meta: { idempotent: true },
  },

  deletePersona: {
    audience: 'user',
    method: 'delete',
    path: PERSONA_DETAIL_PATH,
    id: 'deletePersona',
    params: { id: z.string() },
    output: DeletePersonaResponseSchema,
    requiresProvisionedUser: true,
  },

  setPersonaDefault: {
    audience: 'user',
    method: 'patch',
    path: '/persona/:id/default',
    id: 'setPersonaDefault',
    params: { id: z.string() },
    output: SetDefaultPersonaResponseSchema,
    requiresProvisionedUser: true,
  },

  // ============================================================================
  // Persona override (per-personality persona pinning)
  // ============================================================================

  listPersonaOverrides: {
    audience: 'user',
    method: 'get',
    path: '/persona/override',
    id: 'listPersonaOverrides',
    output: ListPersonaOverridesResponseSchema,
    requiresProvisionedUser: true,
    meta: { safeRead: true },
    // DEFERRED budget: persona-override views are post-defer
    // dashboard reads, not the autocomplete hot path.
    timeoutMs: GATEWAY_TIMEOUTS.DEFERRED,
  },

  getPersonaOverride: {
    audience: 'user',
    method: 'get',
    path: PERSONA_OVERRIDE_DETAIL_PATH,
    id: 'getPersonaOverride',
    params: { personalitySlug: z.string() },
    output: OverrideInfoResponseSchema,
    requiresProvisionedUser: true,
    meta: { safeRead: true },
    // DEFERRED budget: also the create-persona-override pre-flight
    // that resolves the personality; post-defer, not the autocomplete hot path.
    timeoutMs: GATEWAY_TIMEOUTS.DEFERRED,
  },

  setPersonaOverride: {
    audience: 'user',
    method: 'put',
    path: PERSONA_OVERRIDE_DETAIL_PATH,
    id: 'setPersonaOverride',
    params: { personalitySlug: z.string() },
    input: SetPersonaOverrideSchema,
    output: SetOverrideResponseSchema,
    requiresProvisionedUser: true,
    meta: { idempotent: true },
  },

  clearPersonaOverride: {
    audience: 'user',
    method: 'delete',
    path: PERSONA_OVERRIDE_DETAIL_PATH,
    id: 'clearPersonaOverride',
    params: { personalitySlug: z.string() },
    output: ClearOverrideResponseSchema,
    requiresProvisionedUser: true,
  },

  // Create a new persona AND set it as override for a personality in a single
  // transaction. The path uses personality ID (not slug) because this entry
  // point is invoked from the create-persona modal where the personality
  // has already been resolved by the GET /override/:slug pre-flight, and
  // sending the resolved UUID back is cheaper than re-validating the slug.
  // Atomicity is server-side via prisma.$transaction — either both rows
  // land or neither does (no orphaned persona on upsert failure).
  createPersonaOverride: {
    audience: 'user',
    method: 'post',
    path: '/persona/override/by-id/:personalityId',
    id: 'createPersonaOverride',
    params: { personalityId: z.string().uuid() },
    input: PersonaCreateSchema,
    output: CreateOverrideResponseSchema,
    requiresProvisionedUser: true,
  },
} as const satisfies Record<string, RouteDef>;
