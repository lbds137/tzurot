/**
 * @tzurot/identity
 *
 * Prisma-backed identity / provisioning services: users, personas, personalities,
 * and the routing-context resolution that ties them together. Extracted from
 * `@tzurot/common-types` so the shared type package stays types/schemas/utils.
 *
 * Per the epic's boundary principle, the LOGIC lives here; shared data SHAPES
 * (e.g. `LoadedPersonality`, config mappers, the `ConversationMessage`/
 * `PersonaResolverLike` contracts) stay in `@tzurot/common-types`. Consumers
 * construct these services with an injected `PrismaClient` (the apps own their
 * client — see `createPrismaClient` in `@tzurot/common-types`).
 */

export { getOrCreateUserService, UserService } from './UserService.js';
export { resolveRoutingContext } from './RoutingContextResolver.js';
export {
  type PersonaPromptData,
  PersonaResolver,
  getOrCreatePersonaResolver,
} from './resolvers/index.js';
export {
  PersonalityService,
  buildClosedPublicUserAccessWhere,
  buildUserVisiblePersonalityWhere,
} from './personality/index.js';
// Canonical public avatar-URL derivation (PUBLIC_GATEWAY_URL + cache-busting
// timestamp). Exported so gateway responses and webhook payloads share ONE
// URL shape — hand-built variants have shipped unreachable internal URLs.
export { deriveAvatarUrl } from './personality/PersonalityDefaults.js';
