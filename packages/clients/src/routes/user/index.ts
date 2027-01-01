/**
 * User-audience route registry (composed).
 *
 * Source files contribute:
 *   - account.ts, feedback.ts, facts.ts
 *   - configs.ts: timezone, LLM/TTS config + overrides, model override, STT override
 *   - ownership.ts: personality, persona, persona-override CRUD
 *   - resources.ts: channel, wallet, voice resolution, voices CRUD,
 *     usage, NSFW, history (write-side + stats)
 *   - history.ts: history-browse reads (list + single row)
 *   - memory.ts: memory CRUD + incognito mode
 *   - config-overrides.ts: user-tier + personality-tier config cascade overrides
 *   - diagnostics.ts: /diagnostic/* GETs (acceptsSubject for owner inspection)
 *
 * Split is purely a max-lines / max-imports concern; semantically it is
 * one user manifest. The merged `userRoutes` is what the central manifest
 * (routes/manifest.ts) imports.
 *
 * Mounted at `/api/user/*` after the route-prefix cutover. The generated
 * `UserClient` requires `actor: ActorDiscordId` on every method.
 *
 * Domains NOT yet in the manifest (follow-up commits / future PR):
 * memory main CRUD (dynamic-filter routes — needs more design).
 */

import type { RouteDef } from '../types.js';
import { userAccountRoutes } from './account.js';
import { userFeedbackRoutes } from './feedback.js';
import { userConfigRoutes } from './configs.js';
import { userOwnershipRoutes } from './ownership.js';
import { userResourceRoutes } from './resources.js';
import { userHistoryBrowseRoutes } from './history.js';
import { userMemoryRoutes } from './memory.js';
import { userFactRoutes } from './facts.js';
import { userConfigOverrideRoutes } from './config-overrides.js';
import { userDiagnosticRoutes } from './diagnostics.js';

export const userRoutes = {
  ...userAccountRoutes,
  ...userFeedbackRoutes,
  ...userConfigRoutes,
  ...userOwnershipRoutes,
  ...userResourceRoutes,
  ...userHistoryBrowseRoutes,
  ...userMemoryRoutes,
  ...userFactRoutes,
  ...userConfigOverrideRoutes,
  ...userDiagnosticRoutes,
} as const satisfies Record<string, RouteDef>;
// Re-export the sub-manifests so tests + future tooling can inspect them
// individually (e.g., assert which file contributed which route id).
export {
  userAccountRoutes,
  userFeedbackRoutes,
  userConfigRoutes,
  userOwnershipRoutes,
  userResourceRoutes,
  userHistoryBrowseRoutes,
  userMemoryRoutes,
  userFactRoutes,
  userConfigOverrideRoutes,
  userDiagnosticRoutes,
};
