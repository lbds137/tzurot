-- Drop the functional index for case-insensitive username lookups.
-- Its only consumer (UserReferenceResolver looking users up by name, mode: 'insensitive')
-- was removed, so no raw or Prisma query computes lower("username") anymore.
DROP INDEX IF EXISTS "users_username_lower_idx";
