-- Partial index backing the hourly deferred proxy-repost settlement sweep
-- (findDeferredRepostRows in packages/conversation-history/src/messageMetadataMerge.ts):
--   SELECT id, channel_id, discord_message_id, message_metadata, created_at
--   FROM conversation_history
--   WHERE deleted_at IS NULL
--     AND role = 'user'
--     AND jsonb_typeof(message_metadata) = 'object'
--     AND message_metadata ? 'proxyRepostDeferral'
--   ORDER BY COALESCE(message_metadata->'proxyRepostDeferral'->>'lastCheckedAt', '') ASC,
--            (message_metadata->'proxyRepostDeferral'->>'deferredAt') ASC NULLS LAST,
--            id ASC
--   LIMIT $1
-- Only live user rows carrying a pending proxyRepostDeferral enter the index,
-- so it stays tiny and makes the hourly sweep O(deferred backlog) rather than
-- scanning all live user rows every hour.
CREATE INDEX "idx_conversation_history_proxy_repost_deferral"
  ON "conversation_history" (
    (COALESCE(message_metadata->'proxyRepostDeferral'->>'lastCheckedAt', '')),
    (message_metadata->'proxyRepostDeferral'->>'deferredAt'),
    "id"
  )
  WHERE deleted_at IS NULL
    AND role = 'user'
    AND jsonb_typeof(message_metadata) = 'object'
    AND message_metadata ? 'proxyRepostDeferral';
