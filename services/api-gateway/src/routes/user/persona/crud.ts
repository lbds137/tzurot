/**
 * Persona CRUD Routes
 * - GET /api/user/persona - List user's personas
 * - GET /api/user/persona/:id - Get a specific persona
 * - GET /api/user/persona/:id/delete-impact - Preview delete impact counts
 * - POST /api/user/persona - Create a new persona
 * - PUT /api/user/persona/:id - Update a persona
 * - DELETE /api/user/persona/:id - Delete a persona
 */

import { type Response, type RequestHandler } from 'express';
import { StatusCodes } from 'http-status-codes';
import {
  PersonaCreateSchema,
  PersonaDeleteImpactResponseSchema,
  PersonaUpdateSchema,
  PERSONA_SELECT,
  type PersonaSummary,
  type PersonaDetails,
} from '@tzurot/common-types/schemas/api/persona';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { generatePersonaUuid } from '@tzurot/common-types/utils/deterministicUuid';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { deletePendings } from '@tzurot/conversation-history';
import { asyncHandler } from '../../../utils/asyncHandler.js';
import { sendCustomSuccess, sendError } from '../../../utils/responseHelpers.js';
import { ErrorResponses } from '../../../utils/errorResponses.js';
import { isPrismaUniqueConstraintError } from '@tzurot/common-types/utils/prismaErrors';
import { sendZodError } from '../../../utils/zodHelpers.js';
import { validateUuid } from '../../../utils/validators.js';
import { getParam } from '../../../utils/requestParams.js';
import type { ProvisionedRequest } from '../../../types.js';
import { getOrCreateInternalUser } from '../userHelpers.js';
import type { RouteDeps } from '../../routeDeps.js';

const logger = createLogger('user-persona-crud');

/**
 * Deleting a persona cascades conversation_history, pgvector memories,
 * memory_facts, and related rows; Prisma's 5 s default interactive
 * transaction timeout has no headroom for large personas (mirrors
 * AccountDeletionService's DELETION_TX_TIMEOUT_MS).
 */
const PERSONA_DELETE_TX_TIMEOUT_MS = 60_000;

/**
 * Broadcast a persona-cache eviction for this user. Swallowed on failure: the
 * write already committed, so the request must still succeed. Blast radius of a
 * failed broadcast is one resolver TTL of staleness in other processes.
 */
async function broadcastPersonaInvalidation(deps: RouteDeps, discordId: string): Promise<void> {
  if (deps.personaCacheInvalidation === undefined) {
    return;
  }
  try {
    await deps.personaCacheInvalidation.invalidateUserPersona(discordId);
  } catch (error) {
    logger.warn({ err: error }, 'Persona cache broadcast failed');
  }
}

interface PersonaFromDb {
  id: string;
  name: string;
  preferredName: string | null;
  description: string | null;
  content: string;
  pronouns: string | null;
  createdAt: Date;
  updatedAt: Date;
}

function toPersonaDetails(p: PersonaFromDb, isDefault: boolean): PersonaDetails {
  return {
    id: p.id,
    name: p.name,
    preferredName: p.preferredName,
    description: p.description,
    content: p.content,
    pronouns: p.pronouns,
    isDefault,
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
  };
}

/**
 * Validate UUID, look up user, and verify persona ownership.
 * Sends error response and returns null on failure.
 */
async function resolveOwnedPersona(
  prisma: PrismaClient,
  req: ProvisionedRequest,
  id: string | undefined,
  res: Response
): Promise<{
  user: { id: string; defaultPersonaId: string | null };
  persona: { id: string };
} | null> {
  const idValidation = validateUuid(id, 'persona ID');
  if (!idValidation.valid) {
    sendError(res, idValidation.error);
    return null;
  }

  const user = getOrCreateInternalUser(req);

  const persona = await prisma.persona.findFirst({
    where: { id, ownerId: user.id },
    select: { id: true },
  });

  if (persona === null) {
    sendError(res, ErrorResponses.notFound('Persona'));
    return null;
  }

  return { user, persona };
}

// --- Handler Factories ---

export const handleListPersonas = (deps: RouteDeps): RequestHandler => {
  const { prisma } = deps;
  return asyncHandler(async (req: ProvisionedRequest, res: Response) => {
    const user = getOrCreateInternalUser(req);

    const personas = await prisma.persona.findMany({
      where: { ownerId: user.id },
      select: PERSONA_SELECT,
      orderBy: { name: 'asc' },
      take: 50,
    });

    const response: PersonaSummary[] = personas.map(p => ({
      ...toPersonaDetails(p, p.id === user.defaultPersonaId),
    }));

    sendCustomSuccess(res, { personas: response });
  });
};

export const handleGetPersona = (deps: RouteDeps): RequestHandler => {
  const { prisma } = deps;
  return asyncHandler(async (req: ProvisionedRequest, res: Response) => {
    const id = getParam(req.params.id);

    const idValidation = validateUuid(id, 'persona ID');
    if (!idValidation.valid) {
      return sendError(res, idValidation.error);
    }

    const user = getOrCreateInternalUser(req);

    const persona = await prisma.persona.findFirst({
      where: { id, ownerId: user.id },
      select: PERSONA_SELECT,
    });

    if (persona === null) {
      return sendError(res, ErrorResponses.notFound('Persona'));
    }

    sendCustomSuccess(res, {
      persona: toPersonaDetails(persona, persona.id === user.defaultPersonaId),
    });
  });
};

export const handleGetPersonaDeleteImpact = (deps: RouteDeps): RequestHandler => {
  const { prisma } = deps;
  return asyncHandler(async (req: ProvisionedRequest, res: Response) => {
    const id = getParam(req.params.id);

    const resolved = await resolveOwnedPersona(prisma, req, id, res);
    if (resolved === null) {
      return;
    }
    const { persona } = resolved;

    const [messages, memories, lockedMemories] = await Promise.all([
      prisma.conversationHistory.count({
        where: { personaId: persona.id, deletedAt: null },
      }),
      prisma.memory.count({
        where: { personaId: persona.id, visibility: 'normal' },
      }),
      prisma.memory.count({
        where: { personaId: persona.id, visibility: 'normal', isLocked: true },
      }),
    ]);

    const payload = PersonaDeleteImpactResponseSchema.parse({
      messages,
      memories,
      lockedMemories,
    });

    sendCustomSuccess(res, payload);
  });
};

export const handleCreatePersona = (deps: RouteDeps): RequestHandler => {
  const { prisma } = deps;
  return asyncHandler(async (req: ProvisionedRequest, res: Response) => {
    // Validate request body with Zod
    const parseResult = PersonaCreateSchema.safeParse(req.body);
    if (!parseResult.success) {
      return sendZodError(res, parseResult.error);
    }

    const { name, content, preferredName, description, pronouns } = parseResult.data;

    const user = getOrCreateInternalUser(req);

    // The persona ID is a deterministic UUID of (name, ownerId), so a duplicate
    // name for the same owner collides on the primary key (P2002). Translate to
    // a NAME_COLLISION rather than letting asyncHandler surface an opaque 500 —
    // mirrors the llm-config create path so bot-client can branch on the subcode.
    let persona;
    try {
      persona = await prisma.persona.create({
        data: {
          id: generatePersonaUuid(name, user.id),
          name,
          preferredName: preferredName ?? null,
          description: description ?? null,
          content,
          pronouns: pronouns ?? null,
          ownerId: user.id,
        },
        select: PERSONA_SELECT,
      });
    } catch (err) {
      if (isPrismaUniqueConstraintError(err)) {
        return sendError(
          res,
          ErrorResponses.nameCollision(`You already have a persona named "${name}".`)
        );
      }
      throw err;
    }

    logger.info({ userId: user.id, personaId: persona.id }, 'Created new persona');

    await broadcastPersonaInvalidation(deps, req.userId);

    sendCustomSuccess(
      res,
      {
        success: true,
        persona: toPersonaDetails(persona, false),
      },
      StatusCodes.CREATED
    );
  });
};

export const handleUpdatePersona = (deps: RouteDeps): RequestHandler => {
  const { prisma } = deps;
  return asyncHandler(async (req: ProvisionedRequest, res: Response) => {
    const id = getParam(req.params.id);

    const resolved = await resolveOwnedPersona(prisma, req, id, res);
    if (resolved === null) {
      return;
    }
    const { user, persona: ownedPersona } = resolved;

    // Validate request body with Zod
    const parseResult = PersonaUpdateSchema.safeParse(req.body);
    if (!parseResult.success) {
      return sendZodError(res, parseResult.error);
    }

    // Build update data from validated fields (only include defined values)
    const { name, content, preferredName, description, pronouns } = parseResult.data;
    const updateData: Record<string, unknown> = {};

    if (name !== undefined) {
      updateData.name = name;
    }
    if (content !== undefined) {
      updateData.content = content;
    }
    if (preferredName !== undefined) {
      updateData.preferredName = preferredName;
    }
    if (description !== undefined) {
      updateData.description = description;
    }
    if (pronouns !== undefined) {
      updateData.pronouns = pronouns;
    }

    const persona = await prisma.persona.update({
      where: { id: ownedPersona.id },
      data: updateData,
      select: PERSONA_SELECT,
    });

    logger.info({ userId: user.id, personaId: ownedPersona.id }, 'Updated persona');

    await broadcastPersonaInvalidation(deps, req.userId);

    sendCustomSuccess(res, {
      success: true,
      persona: toPersonaDetails(persona, persona.id === user.defaultPersonaId),
    });
  });
};

export const handleDeletePersona = (deps: RouteDeps): RequestHandler => {
  const { prisma } = deps;
  return asyncHandler(async (req: ProvisionedRequest, res: Response) => {
    const id = getParam(req.params.id);

    const resolved = await resolveOwnedPersona(prisma, req, id, res);
    if (resolved === null) {
      return;
    }
    const { user, persona } = resolved;

    if (user.defaultPersonaId === persona.id) {
      return sendError(
        res,
        ErrorResponses.validationError(
          'Cannot delete your default persona. Set a different default first.'
        )
      );
    }

    await prisma.$transaction(
      async tx => {
        await deletePendings(tx, { personaId: persona.id });
        await tx.persona.delete({ where: { id: persona.id } });
      },
      { timeout: PERSONA_DELETE_TX_TIMEOUT_MS }
    );
    logger.info({ userId: user.id, personaId: persona.id }, 'Deleted persona');

    await broadcastPersonaInvalidation(deps, req.userId);

    sendCustomSuccess(res, { message: 'Persona deleted' });
  });
};
