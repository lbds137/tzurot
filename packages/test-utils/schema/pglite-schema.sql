-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateExtension
CREATE EXTENSION IF NOT EXISTS "citext";

-- CreateExtension
CREATE EXTENSION IF NOT EXISTS "vector";

-- CreateEnum
CREATE TYPE "notify_level" AS ENUM ('major', 'minor', 'patch');

-- CreateEnum
CREATE TYPE "delivery_status" AS ENUM ('pending', 'sent', 'failed_transient', 'failed_permanent', 'failed_bot_level');

-- CreateEnum
CREATE TYPE "db_outcome" AS ENUM ('success', 'failed');

-- CreateEnum
CREATE TYPE "off_db_reconciled" AS ENUM ('pending', 'done', 'failed');

-- CreateEnum
CREATE TYPE "feedback_status" AS ENUM ('new', 'read', 'archived');

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL,
    "discord_id" VARCHAR(20) NOT NULL,
    "username" VARCHAR(255) NOT NULL,
    "timezone" VARCHAR(50),
    "is_superuser" BOOLEAN NOT NULL DEFAULT false,
    "nsfw_verified" BOOLEAN NOT NULL DEFAULT false,
    "nsfw_verified_at" TIMESTAMP(3),
    "default_llm_config_id" UUID,
    "default_vision_config_id" UUID,
    "default_tts_config_id" UUID,
    "default_stt_provider_id" VARCHAR(20),
    "default_persona_id" UUID NOT NULL,
    "config_defaults" JSONB,
    "notify_enabled" BOOLEAN NOT NULL DEFAULT true,
    "notify_level" "notify_level" NOT NULL DEFAULT 'major',
    "notify_opted_in_at" TIMESTAMP(3),
    "notify_auto_disabled_at" TIMESTAMP(3),
    "last_active_at" TIMESTAMP(3),
    "dm_undeliverable_since" TIMESTAMP(3),
    "discord_account_gone_at" TIMESTAMP(3),
    "retention_notified_at" TIMESTAMP(3),
    "retention_reminded_at" TIMESTAMP(3),
    "retention_exempt" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "retention_purge_log" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "target_discord_id" VARCHAR(20) NOT NULL,
    "purged_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "run_context" TEXT,
    "deletion_counts" JSONB NOT NULL,
    "db_outcome" "db_outcome" NOT NULL,
    "off_db_reconciled" "off_db_reconciled" NOT NULL DEFAULT 'pending',
    "off_db_pending" JSONB,

    CONSTRAINT "retention_purge_log_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "erased_entity_suppressions" (
    "id" UUID NOT NULL,
    "salt" VARCHAR(64) NOT NULL,
    "name_hashes" TEXT[],
    "talked_personality_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "erased_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "erased_entity_suppressions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "usage_logs" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "provider" VARCHAR(20) NOT NULL,
    "model" VARCHAR(255) NOT NULL,
    "tokens_in" INTEGER NOT NULL,
    "tokens_out" INTEGER NOT NULL,
    "request_type" VARCHAR(50) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "latency_ms" INTEGER,
    "byok" BOOLEAN,
    "personality_id" UUID,
    "cache_read_tokens" INTEGER,
    "cache_write_tokens" INTEGER,

    CONSTRAINT "usage_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "admin_settings" (
    "id" UUID NOT NULL,
    "updated_by" UUID,
    "config_defaults" JSONB,
    "system_settings" JSONB,
    "global_default_llm_config_id" UUID,
    "global_default_vision_config_id" UUID,
    "free_default_llm_config_id" UUID,
    "free_default_vision_config_id" UUID,
    "global_default_tts_config_id" UUID,
    "free_default_tts_config_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "admin_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_api_keys" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "provider" VARCHAR(20) NOT NULL DEFAULT 'openrouter',
    "iv" VARCHAR(32) NOT NULL,
    "content" TEXT NOT NULL,
    "tag" VARCHAR(32) NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "provider_routing_opt_out" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "last_validated_at" TIMESTAMP(3),

    CONSTRAINT "user_api_keys_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "personas" (
    "id" UUID NOT NULL,
    "name" CITEXT NOT NULL,
    "description" TEXT,
    "content" TEXT NOT NULL,
    "preferred_name" VARCHAR(255),
    "pronouns" VARCHAR(100),
    "owner_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "personas_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "system_prompts" (
    "id" UUID NOT NULL,
    "name" VARCHAR(255) NOT NULL,
    "description" TEXT,
    "content" TEXT NOT NULL,
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "system_prompts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "llm_configs" (
    "id" UUID NOT NULL,
    "name" CITEXT NOT NULL,
    "description" TEXT,
    "owner_id" UUID NOT NULL,
    "is_global" BOOLEAN NOT NULL DEFAULT false,
    "provider" VARCHAR(20) NOT NULL DEFAULT 'openrouter',
    "model" VARCHAR(255) NOT NULL,
    "advanced_parameters" JSONB,
    "context_window_tokens" INTEGER NOT NULL DEFAULT 131072,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "llm_configs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "preset_change_notices" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "llm_config_id" UUID NOT NULL,
    "preset_name" TEXT NOT NULL,
    "change_kind" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "preset_change_notices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "personality_default_configs" (
    "personality_id" UUID NOT NULL,
    "llm_config_id" UUID NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "personality_default_configs_pkey" PRIMARY KEY ("personality_id")
);

-- CreateTable
CREATE TABLE "personality_vision_default_configs" (
    "personality_id" UUID NOT NULL,
    "llm_config_id" UUID NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "personality_vision_default_configs_pkey" PRIMARY KEY ("personality_id")
);

-- CreateTable
CREATE TABLE "tts_configs" (
    "id" UUID NOT NULL,
    "name" CITEXT NOT NULL,
    "description" TEXT,
    "owner_id" UUID NOT NULL,
    "is_global" BOOLEAN NOT NULL DEFAULT false,
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "is_free_default" BOOLEAN NOT NULL DEFAULT false,
    "provider" VARCHAR(40) NOT NULL,
    "model_id" VARCHAR(255),
    "advanced_parameters" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tts_configs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "personality_default_tts_configs" (
    "personality_id" UUID NOT NULL,
    "tts_config_id" UUID NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "personality_default_tts_configs_pkey" PRIMARY KEY ("personality_id")
);

-- CreateTable
CREATE TABLE "personalities" (
    "id" UUID NOT NULL,
    "name" VARCHAR(255) NOT NULL,
    "display_name" VARCHAR(255),
    "slug" VARCHAR(255) NOT NULL,
    "system_prompt_id" UUID,
    "owner_id" UUID NOT NULL,
    "character_info" TEXT NOT NULL,
    "personality_traits" TEXT NOT NULL,
    "personality_tone" TEXT,
    "personality_age" TEXT,
    "personality_appearance" TEXT,
    "personality_likes" TEXT,
    "personality_dislikes" TEXT,
    "conversational_goals" TEXT,
    "conversational_examples" TEXT,
    "custom_fields" JSONB,
    "error_message" TEXT,
    "birth_month" INTEGER,
    "birth_day" INTEGER,
    "birth_year" INTEGER,
    "is_public" BOOLEAN NOT NULL DEFAULT true,
    "definition_public" BOOLEAN NOT NULL DEFAULT false,
    "voice_enabled" BOOLEAN NOT NULL DEFAULT false,
    "voice_settings" JSONB,
    "image_enabled" BOOLEAN NOT NULL DEFAULT false,
    "image_settings" JSONB,
    "avatar_data" BYTEA,
    "voice_reference_data" BYTEA,
    "voice_reference_type" VARCHAR(50),
    "config_defaults" JSONB,
    "original_owner_discord_id" VARCHAR(20),
    "closed_to_new_users" BOOLEAN NOT NULL DEFAULT false,
    "tags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "roster_blurb" TEXT,
    "roster_blurb_source_hash" VARCHAR(64),
    "card_source_hash" VARCHAR(64),
    "roster_blurb_attempts" INTEGER NOT NULL DEFAULT 0,
    "roster_blurb_last_failed_at" TIMESTAMP(3),
    "roster_blurb_failed_source_hash" VARCHAR(64),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "personalities_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "personality_owners" (
    "personality_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "role" VARCHAR(50) NOT NULL DEFAULT 'owner',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "personality_owners_pkey" PRIMARY KEY ("personality_id","user_id")
);

-- CreateTable
CREATE TABLE "personality_aliases" (
    "id" UUID NOT NULL,
    "alias" VARCHAR(100) NOT NULL,
    "personality_id" UUID NOT NULL,
    "user_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "personality_aliases_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_personality_configs" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "personality_id" UUID NOT NULL,
    "persona_id" UUID,
    "llm_config_id" UUID,
    "vision_config_id" UUID,
    "tts_config_id" UUID,
    "config_overrides" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "user_personality_configs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_persona_history_configs" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "personality_id" UUID NOT NULL,
    "persona_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "last_context_reset" TIMESTAMP(3),
    "previous_context_reset" TIMESTAMP(3),

    CONSTRAINT "user_persona_history_configs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "persona_personality_digests" (
    "id" UUID NOT NULL,
    "persona_id" UUID NOT NULL,
    "personality_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "digest_text" TEXT,
    "digest_status" VARCHAR(10),
    "digest_attempts" INTEGER NOT NULL DEFAULT 0,
    "digest_model" TEXT,
    "digest_prompt_version" INTEGER,
    "source_watermark" TIMESTAMP(3),
    "window_start" TIMESTAMP(3),
    "source_row_count" INTEGER NOT NULL DEFAULT 0,
    "source_row_ids" TEXT[],
    "source_epoch" TIMESTAMP(3),
    "generated_at" TIMESTAMP(3),
    "requested_at" TIMESTAMP(3),
    "last_error" VARCHAR(40),

    CONSTRAINT "persona_personality_digests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "conversation_history" (
    "id" UUID NOT NULL,
    "channel_id" VARCHAR(20) NOT NULL,
    "guild_id" VARCHAR(20),
    "personality_id" UUID NOT NULL,
    "persona_id" UUID NOT NULL,
    "role" VARCHAR(20) NOT NULL,
    "content" TEXT NOT NULL,
    "token_count" INTEGER,
    "discord_message_id" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "message_metadata" JSONB DEFAULT '{}',
    "thinking_content" TEXT,
    "deleted_at" TIMESTAMP(3),
    "edited_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "conversation_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sync_tombstones" (
    "table_name" VARCHAR(64) NOT NULL,
    "row_pk" VARCHAR(255) NOT NULL,
    "deleted_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sync_tombstones_pkey" PRIMARY KEY ("table_name","row_pk")
);

-- CreateTable
CREATE TABLE "pending_memories" (
    "id" UUID NOT NULL,
    "conversation_history_id" UUID,
    "persona_id" UUID NOT NULL,
    "personality_id" UUID NOT NULL,
    "text" TEXT NOT NULL,
    "metadata" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "last_attempt_at" TIMESTAMP(3),
    "error" TEXT,

    CONSTRAINT "pending_memories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "channel_settings" (
    "id" UUID NOT NULL,
    "channel_id" VARCHAR(20) NOT NULL,
    "guild_id" VARCHAR(20),
    "activated_personality_id" UUID,
    "auto_respond" BOOLEAN NOT NULL DEFAULT true,
    "config_overrides" JSONB,
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "channel_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "memories" (
    "id" UUID NOT NULL,
    "persona_id" UUID,
    "personality_id" UUID NOT NULL,
    "content" TEXT NOT NULL,
    "embedding" vector,
    "is_summarized" BOOLEAN NOT NULL DEFAULT false,
    "original_message_count" INTEGER,
    "summarized_at" TIMESTAMP(3),
    "session_id" VARCHAR(255),
    "canon_scope" VARCHAR(20),
    "summary_type" VARCHAR(50),
    "channel_id" VARCHAR(20),
    "guild_id" VARCHAR(20),
    "message_ids" TEXT[],
    "senders" TEXT[],
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "legacy_shapes_user_id" UUID,
    "source_system" VARCHAR(50) NOT NULL DEFAULT 'tzurot-v3',
    "type" VARCHAR(20) NOT NULL DEFAULT 'memory',
    "is_locked" BOOLEAN NOT NULL DEFAULT false,
    "visibility" VARCHAR(20) NOT NULL DEFAULT 'normal',
    "pool" VARCHAR(20) NOT NULL DEFAULT 'private',
    "canon_group_id" UUID,
    "is_fiction" BOOLEAN NOT NULL DEFAULT false,
    "chunk_group_id" UUID,
    "chunk_index" INTEGER,
    "total_chunks" INTEGER,
    "assistant_summary" TEXT,
    "summary_status" VARCHAR(10),
    "summary_attempts" INTEGER NOT NULL DEFAULT 0,
    "summary_model" VARCHAR(255),
    "summary_prompt_version" INTEGER,
    "source_content_hash" VARCHAR(64),
    "summary_requested_at" TIMESTAMP(3),
    "summary_completed_at" TIMESTAMP(3),
    "summary_last_error" VARCHAR(40),
    "last_retrieved_at" TIMESTAMP(3),
    "retrieval_count" INTEGER NOT NULL DEFAULT 0,
    "thinking_content" TEXT,
    "facts_extracted_at" TIMESTAMP(3),

    CONSTRAINT "memories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "memory_facts" (
    "id" UUID NOT NULL,
    "personality_id" UUID NOT NULL,
    "persona_id" UUID,
    "pool" VARCHAR(20) NOT NULL DEFAULT 'private',
    "canon_group_id" UUID,
    "is_fiction" BOOLEAN NOT NULL DEFAULT false,
    "visibility" VARCHAR(20) NOT NULL DEFAULT 'normal',
    "is_locked" BOOLEAN NOT NULL DEFAULT false,
    "statement" TEXT NOT NULL,
    "embedding" vector,
    "entity_tags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "salience" DOUBLE PRECISION NOT NULL DEFAULT 0.5,
    "tier" VARCHAR(20) NOT NULL DEFAULT 'observed',
    "valid_from" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "superseded_at" TIMESTAMP(3),
    "superseded_by_id" UUID,
    "forgotten" BOOLEAN NOT NULL DEFAULT false,
    "source_memory_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "extraction_job_id" VARCHAR(255),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "memory_facts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shapes_persona_mappings" (
    "id" UUID NOT NULL,
    "shapes_user_id" UUID NOT NULL,
    "persona_id" UUID NOT NULL,
    "mapped_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "mapped_by" UUID,
    "verification_status" VARCHAR(50) NOT NULL DEFAULT 'unverified',

    CONSTRAINT "shapes_persona_mappings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "job_results" (
    "job_id" VARCHAR(255) NOT NULL,
    "request_id" VARCHAR(255) NOT NULL,
    "user_id" UUID,
    "result" JSONB NOT NULL,
    "status" VARCHAR(50) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMP(3),
    "delivered_at" TIMESTAMP(3),

    CONSTRAINT "job_results_pkey" PRIMARY KEY ("job_id")
);

-- CreateTable
CREATE TABLE "llm_diagnostic_logs" (
    "id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "request_id" VARCHAR(255) NOT NULL,
    "trigger_message_id" VARCHAR(20),
    "response_message_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "personality_id" UUID,
    "user_id" VARCHAR(20) NOT NULL,
    "guild_id" VARCHAR(20),
    "channel_id" VARCHAR(20),
    "model" VARCHAR(255) NOT NULL,
    "provider" VARCHAR(50) NOT NULL,
    "duration_ms" INTEGER NOT NULL,
    "data" JSONB NOT NULL,

    CONSTRAINT "llm_diagnostic_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "command_events" (
    "id" UUID NOT NULL,
    "occurred_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "user_id" VARCHAR(20) NOT NULL,
    "guild_id" VARCHAR(20),
    "channel_kind" VARCHAR(10) NOT NULL,
    "command" VARCHAR(100) NOT NULL,
    "character_id" UUID,
    "outcome" VARCHAR(20) NOT NULL,
    "error_code" VARCHAR(100),
    "latency_ms" INTEGER NOT NULL,
    "context" JSONB,

    CONSTRAINT "command_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "denylisted_entities" (
    "id" UUID NOT NULL,
    "type" VARCHAR(10) NOT NULL,
    "discord_id" VARCHAR(20) NOT NULL,
    "scope" VARCHAR(15) NOT NULL DEFAULT 'BOT',
    "scope_id" VARCHAR(40) NOT NULL DEFAULT '*',
    "mode" VARCHAR(10) NOT NULL DEFAULT 'BLOCK',
    "reason" TEXT,
    "added_by" VARCHAR(20) NOT NULL,
    "added_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "denylisted_entities_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_credentials" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "service" VARCHAR(50) NOT NULL,
    "credential_type" VARCHAR(50) NOT NULL,
    "iv" VARCHAR(32) NOT NULL,
    "content" TEXT NOT NULL,
    "tag" VARCHAR(32) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMP(3),
    "last_used_at" TIMESTAMP(3),

    CONSTRAINT "user_credentials_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "import_jobs" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "personality_id" UUID,
    "source_slug" VARCHAR(255) NOT NULL,
    "source_service" VARCHAR(50) NOT NULL,
    "status" VARCHAR(50) NOT NULL DEFAULT 'pending',
    "import_type" VARCHAR(20) NOT NULL DEFAULT 'full',
    "memories_imported" INTEGER,
    "memories_failed" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "started_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "error_message" TEXT,
    "import_metadata" JSONB,

    CONSTRAINT "import_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "export_jobs" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "source_slug" VARCHAR(255) NOT NULL,
    "source_service" VARCHAR(50) NOT NULL,
    "status" VARCHAR(50) NOT NULL DEFAULT 'pending',
    "format" VARCHAR(20) NOT NULL DEFAULT 'json',
    "file_content" TEXT,
    "file_data" BYTEA,
    "file_name" VARCHAR(255),
    "file_size_bytes" INTEGER,
    "download_token" VARCHAR(64) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "started_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "expires_at" TIMESTAMP(3) NOT NULL,
    "error_message" TEXT,
    "export_metadata" JSONB,

    CONSTRAINT "export_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "release_announcements" (
    "id" UUID NOT NULL,
    "version" VARCHAR(50) NOT NULL,
    "level" "notify_level" NOT NULL,
    "github_release_id" VARCHAR(30) NOT NULL,
    "body" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMP(3),

    CONSTRAINT "release_announcements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "release_delivery_log" (
    "id" UUID NOT NULL,
    "release_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "status" "delivery_status" NOT NULL DEFAULT 'pending',
    "error_code" VARCHAR(50),
    "attempted_at" TIMESTAMP(3),
    "bot_level_retried_at" TIMESTAMP(3),
    "sent_message_id" VARCHAR(30),
    "message_deleted_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "release_delivery_log_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_feedback" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "content" VARCHAR(2000) NOT NULL,
    "content_hash" VARCHAR(64) NOT NULL,
    "status" "feedback_status" NOT NULL DEFAULT 'new',
    "owner_channel_message_id" VARCHAR(30),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_feedback_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "secret_rotations" (
    "name" VARCHAR(50) NOT NULL,
    "rotated_at" TIMESTAMP(3) NOT NULL,
    "interval_days" INTEGER NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "secret_rotations_pkey" PRIMARY KEY ("name")
);

-- CreateTable
CREATE TABLE "user_guild_infos" (
    "user_id" UUID NOT NULL,
    "guild_id" VARCHAR(20) NOT NULL,
    "roles" TEXT[],
    "display_color" VARCHAR(7),
    "joined_at" TIMESTAMP(3),
    "observed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_guild_infos_pkey" PRIMARY KEY ("user_id","guild_id")
);

-- CreateTable
CREATE TABLE "discord_asset_descriptions" (
    "snowflake" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "tier" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "discord_asset_descriptions_pkey" PRIMARY KEY ("snowflake")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_discord_id_key" ON "users"("discord_id");

-- CreateIndex
CREATE INDEX "users_discord_id_idx" ON "users"("discord_id");

-- CreateIndex
CREATE INDEX "users_default_llm_config_id_idx" ON "users"("default_llm_config_id");

-- CreateIndex
CREATE INDEX "users_default_vision_config_id_idx" ON "users"("default_vision_config_id");

-- CreateIndex
CREATE INDEX "users_default_tts_config_id_idx" ON "users"("default_tts_config_id");

-- CreateIndex
CREATE INDEX "users_default_persona_id_idx" ON "users"("default_persona_id");

-- CreateIndex
CREATE INDEX "erased_entity_suppressions_expires_at_idx" ON "erased_entity_suppressions"("expires_at");

-- CreateIndex
CREATE INDEX "usage_logs_user_id_idx" ON "usage_logs"("user_id");

-- CreateIndex
CREATE INDEX "usage_logs_created_at_idx" ON "usage_logs"("created_at");

-- CreateIndex
CREATE INDEX "usage_logs_provider_idx" ON "usage_logs"("provider");

-- CreateIndex
CREATE INDEX "usage_logs_user_id_created_at_idx" ON "usage_logs"("user_id", "created_at");

-- CreateIndex
CREATE INDEX "usage_logs_user_id_provider_idx" ON "usage_logs"("user_id", "provider");

-- CreateIndex
CREATE INDEX "usage_logs_user_id_provider_created_at_idx" ON "usage_logs"("user_id", "provider", "created_at");

-- CreateIndex
CREATE INDEX "usage_logs_personality_id_idx" ON "usage_logs"("personality_id");

-- CreateIndex
CREATE INDEX "user_api_keys_user_id_idx" ON "user_api_keys"("user_id");

-- CreateIndex
CREATE INDEX "user_api_keys_provider_idx" ON "user_api_keys"("provider");

-- CreateIndex
CREATE UNIQUE INDEX "user_api_keys_user_id_provider_key" ON "user_api_keys"("user_id", "provider");

-- CreateIndex
CREATE INDEX "personas_owner_id_idx" ON "personas"("owner_id");

-- CreateIndex
CREATE UNIQUE INDEX "personas_owner_id_name_key" ON "personas"("owner_id", "name");

-- CreateIndex
CREATE INDEX "system_prompts_is_default_idx" ON "system_prompts"("is_default");

-- CreateIndex
CREATE INDEX "llm_configs_owner_id_idx" ON "llm_configs"("owner_id");

-- CreateIndex
CREATE INDEX "llm_configs_is_global_idx" ON "llm_configs"("is_global");

-- CreateIndex
CREATE UNIQUE INDEX "llm_configs_owner_id_name_key" ON "llm_configs"("owner_id", "name");

-- CreateIndex
CREATE INDEX "preset_change_notices_user_id_created_at_idx" ON "preset_change_notices"("user_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "personality_default_configs_personality_id_key" ON "personality_default_configs"("personality_id");

-- CreateIndex
CREATE INDEX "personality_default_configs_llm_config_id_idx" ON "personality_default_configs"("llm_config_id");

-- CreateIndex
CREATE UNIQUE INDEX "personality_vision_default_configs_personality_id_key" ON "personality_vision_default_configs"("personality_id");

-- CreateIndex
CREATE INDEX "personality_vision_default_configs_llm_config_id_idx" ON "personality_vision_default_configs"("llm_config_id");

-- CreateIndex
CREATE INDEX "tts_configs_owner_id_idx" ON "tts_configs"("owner_id");

-- CreateIndex
CREATE INDEX "tts_configs_is_global_idx" ON "tts_configs"("is_global");

-- CreateIndex
CREATE INDEX "tts_configs_is_free_default_idx" ON "tts_configs"("is_free_default");

-- CreateIndex
CREATE UNIQUE INDEX "tts_configs_owner_id_name_key" ON "tts_configs"("owner_id", "name");

-- CreateIndex
CREATE UNIQUE INDEX "personality_default_tts_configs_personality_id_key" ON "personality_default_tts_configs"("personality_id");

-- CreateIndex
CREATE INDEX "personality_default_tts_configs_tts_config_id_idx" ON "personality_default_tts_configs"("tts_config_id");

-- CreateIndex
CREATE UNIQUE INDEX "personalities_slug_key" ON "personalities"("slug");

-- CreateIndex
CREATE INDEX "personalities_slug_idx" ON "personalities"("slug");

-- CreateIndex
CREATE INDEX "personalities_owner_id_idx" ON "personalities"("owner_id");

-- CreateIndex
CREATE INDEX "personality_owners_user_id_idx" ON "personality_owners"("user_id");

-- CreateIndex
CREATE INDEX "personality_owners_personality_id_idx" ON "personality_owners"("personality_id");

-- CreateIndex
CREATE INDEX "personality_aliases_personality_id_idx" ON "personality_aliases"("personality_id");

-- CreateIndex
CREATE INDEX "personality_aliases_user_id_idx" ON "personality_aliases"("user_id");

-- CreateIndex
CREATE INDEX "user_personality_configs_user_id_idx" ON "user_personality_configs"("user_id");

-- CreateIndex
CREATE INDEX "user_personality_configs_personality_id_idx" ON "user_personality_configs"("personality_id");

-- CreateIndex
CREATE UNIQUE INDEX "user_personality_configs_user_id_personality_id_key" ON "user_personality_configs"("user_id", "personality_id");

-- CreateIndex
CREATE INDEX "user_persona_history_configs_user_id_idx" ON "user_persona_history_configs"("user_id");

-- CreateIndex
CREATE INDEX "user_persona_history_configs_personality_id_idx" ON "user_persona_history_configs"("personality_id");

-- CreateIndex
CREATE INDEX "user_persona_history_configs_persona_id_idx" ON "user_persona_history_configs"("persona_id");

-- CreateIndex
CREATE UNIQUE INDEX "user_persona_history_configs_user_id_personality_id_persona_key" ON "user_persona_history_configs"("user_id", "personality_id", "persona_id");

-- CreateIndex
CREATE INDEX "persona_personality_digests_personality_id_idx" ON "persona_personality_digests"("personality_id");

-- CreateIndex
CREATE UNIQUE INDEX "persona_personality_digests_persona_id_personality_id_key" ON "persona_personality_digests"("persona_id", "personality_id");

-- CreateIndex
CREATE INDEX "conversation_history_channel_id_personality_id_created_at_idx" ON "conversation_history"("channel_id", "personality_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "conversation_history_channel_id_created_at_id_idx" ON "conversation_history"("channel_id", "created_at" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "conversation_history_persona_id_personality_id_created_at_idx" ON "conversation_history"("persona_id", "personality_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "conversation_history_discord_message_id_idx" ON "conversation_history"("discord_message_id");

-- CreateIndex
CREATE INDEX "conversation_history_deleted_at_idx" ON "conversation_history"("deleted_at");

-- CreateIndex
CREATE INDEX "sync_tombstones_deleted_at_idx" ON "sync_tombstones"("deleted_at");

-- CreateIndex
CREATE UNIQUE INDEX "pending_memories_conversation_history_id_key" ON "pending_memories"("conversation_history_id");

-- CreateIndex
CREATE INDEX "pending_memories_persona_id_idx" ON "pending_memories"("persona_id");

-- CreateIndex
CREATE INDEX "pending_memories_personality_id_idx" ON "pending_memories"("personality_id");

-- CreateIndex
CREATE INDEX "pending_memories_created_at_idx" ON "pending_memories"("created_at");

-- CreateIndex
CREATE INDEX "pending_memories_attempts_created_at_idx" ON "pending_memories"("attempts", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "channel_settings_channel_id_key" ON "channel_settings"("channel_id");

-- CreateIndex
CREATE INDEX "channel_settings_channel_id_idx" ON "channel_settings"("channel_id");

-- CreateIndex
CREATE INDEX "channel_settings_guild_id_idx" ON "channel_settings"("guild_id");

-- CreateIndex
CREATE INDEX "channel_settings_activated_personality_id_idx" ON "channel_settings"("activated_personality_id");

-- CreateIndex
CREATE INDEX "memories_persona_id_idx" ON "memories"("persona_id");

-- CreateIndex
CREATE INDEX "memories_personality_id_idx" ON "memories"("personality_id");

-- CreateIndex
CREATE INDEX "memories_created_at_idx" ON "memories"("created_at" DESC);

-- CreateIndex
CREATE INDEX "memories_channel_id_idx" ON "memories"("channel_id");

-- CreateIndex
CREATE INDEX "memories_guild_id_idx" ON "memories"("guild_id");

-- CreateIndex
CREATE INDEX "memories_session_id_idx" ON "memories"("session_id");

-- CreateIndex
CREATE INDEX "memories_is_summarized_idx" ON "memories"("is_summarized");

-- CreateIndex
CREATE INDEX "memories_legacy_shapes_user_id_idx" ON "memories"("legacy_shapes_user_id");

-- CreateIndex
CREATE INDEX "memories_source_system_idx" ON "memories"("source_system");

-- CreateIndex
CREATE INDEX "memories_message_ids_idx" ON "memories" USING GIN ("message_ids");

-- CreateIndex
CREATE INDEX "memories_pool_idx" ON "memories"("pool");

-- CreateIndex
CREATE INDEX "memories_is_locked_idx" ON "memories"("is_locked");

-- CreateIndex
CREATE INDEX "memories_visibility_idx" ON "memories"("visibility");

-- CreateIndex
CREATE INDEX "memories_chunk_group_id_idx" ON "memories"("chunk_group_id");

-- CreateIndex
CREATE INDEX "memory_facts_personality_id_persona_id_superseded_at_idx" ON "memory_facts"("personality_id", "persona_id", "superseded_at");

-- CreateIndex
CREATE INDEX "memory_facts_persona_id_idx" ON "memory_facts"("persona_id");

-- CreateIndex
CREATE INDEX "memory_facts_entity_tags_idx" ON "memory_facts" USING GIN ("entity_tags");

-- CreateIndex
CREATE INDEX "memory_facts_source_memory_ids_idx" ON "memory_facts" USING GIN ("source_memory_ids");

-- CreateIndex
CREATE INDEX "memory_facts_superseded_by_id_idx" ON "memory_facts"("superseded_by_id");

-- CreateIndex
CREATE UNIQUE INDEX "shapes_persona_mappings_shapes_user_id_key" ON "shapes_persona_mappings"("shapes_user_id");

-- CreateIndex
CREATE INDEX "shapes_persona_mappings_persona_id_idx" ON "shapes_persona_mappings"("persona_id");

-- CreateIndex
CREATE INDEX "job_results_status_completed_at_idx" ON "job_results"("status", "completed_at");

-- CreateIndex
CREATE INDEX "job_results_user_id_idx" ON "job_results"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "llm_diagnostic_logs_request_id_key" ON "llm_diagnostic_logs"("request_id");

-- CreateIndex
CREATE INDEX "llm_diagnostic_logs_created_at_idx" ON "llm_diagnostic_logs"("created_at");

-- CreateIndex
CREATE INDEX "llm_diagnostic_logs_trigger_message_id_idx" ON "llm_diagnostic_logs"("trigger_message_id");

-- CreateIndex
CREATE INDEX "llm_diagnostic_logs_response_message_ids_idx" ON "llm_diagnostic_logs" USING GIN ("response_message_ids");

-- CreateIndex
CREATE INDEX "llm_diagnostic_logs_personality_id_idx" ON "llm_diagnostic_logs"("personality_id");

-- CreateIndex
CREATE INDEX "llm_diagnostic_logs_user_id_idx" ON "llm_diagnostic_logs"("user_id");

-- CreateIndex
CREATE INDEX "llm_diagnostic_logs_guild_id_idx" ON "llm_diagnostic_logs"("guild_id");

-- CreateIndex
CREATE INDEX "llm_diagnostic_logs_channel_id_idx" ON "llm_diagnostic_logs"("channel_id");

-- CreateIndex
CREATE INDEX "command_events_occurred_at_idx" ON "command_events"("occurred_at");

-- CreateIndex
CREATE INDEX "command_events_user_id_idx" ON "command_events"("user_id");

-- CreateIndex
CREATE INDEX "denylisted_entities_type_discord_id_idx" ON "denylisted_entities"("type", "discord_id");

-- CreateIndex
CREATE INDEX "denylisted_entities_type_added_at_idx" ON "denylisted_entities"("type", "added_at");

-- CreateIndex
CREATE UNIQUE INDEX "denylisted_entities_type_discord_id_scope_scope_id_key" ON "denylisted_entities"("type", "discord_id", "scope", "scope_id");

-- CreateIndex
CREATE INDEX "user_credentials_user_id_idx" ON "user_credentials"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "user_credentials_user_id_service_credential_type_key" ON "user_credentials"("user_id", "service", "credential_type");

-- CreateIndex
CREATE INDEX "import_jobs_user_id_idx" ON "import_jobs"("user_id");

-- CreateIndex
CREATE INDEX "import_jobs_status_idx" ON "import_jobs"("status");

-- CreateIndex
CREATE UNIQUE INDEX "import_jobs_user_id_source_slug_source_service_key" ON "import_jobs"("user_id", "source_slug", "source_service");

-- CreateIndex
CREATE UNIQUE INDEX "export_jobs_download_token_key" ON "export_jobs"("download_token");

-- CreateIndex
CREATE INDEX "export_jobs_user_id_idx" ON "export_jobs"("user_id");

-- CreateIndex
CREATE INDEX "export_jobs_status_idx" ON "export_jobs"("status");

-- CreateIndex
CREATE INDEX "export_jobs_expires_at_idx" ON "export_jobs"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "export_jobs_user_id_source_slug_source_service_format_key" ON "export_jobs"("user_id", "source_slug", "source_service", "format");

-- CreateIndex
CREATE UNIQUE INDEX "release_announcements_version_key" ON "release_announcements"("version");

-- CreateIndex
CREATE INDEX "release_delivery_log_user_id_idx" ON "release_delivery_log"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "release_delivery_log_release_id_user_id_key" ON "release_delivery_log"("release_id", "user_id");

-- CreateIndex
CREATE INDEX "user_feedback_user_id_idx" ON "user_feedback"("user_id");

-- CreateIndex
CREATE INDEX "user_feedback_user_id_content_hash_idx" ON "user_feedback"("user_id", "content_hash");

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "users_default_llm_config_id_fkey" FOREIGN KEY ("default_llm_config_id") REFERENCES "llm_configs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "users_default_vision_config_id_fkey" FOREIGN KEY ("default_vision_config_id") REFERENCES "llm_configs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "users_default_tts_config_id_fkey" FOREIGN KEY ("default_tts_config_id") REFERENCES "tts_configs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "users_default_persona_id_fkey" FOREIGN KEY ("default_persona_id") REFERENCES "personas"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "usage_logs" ADD CONSTRAINT "usage_logs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "usage_logs" ADD CONSTRAINT "usage_logs_personality_id_fkey" FOREIGN KEY ("personality_id") REFERENCES "personalities"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "admin_settings" ADD CONSTRAINT "admin_settings_updated_by_fkey" FOREIGN KEY ("updated_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "admin_settings" ADD CONSTRAINT "admin_settings_global_default_llm_config_id_fkey" FOREIGN KEY ("global_default_llm_config_id") REFERENCES "llm_configs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "admin_settings" ADD CONSTRAINT "admin_settings_global_default_vision_config_id_fkey" FOREIGN KEY ("global_default_vision_config_id") REFERENCES "llm_configs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "admin_settings" ADD CONSTRAINT "admin_settings_free_default_llm_config_id_fkey" FOREIGN KEY ("free_default_llm_config_id") REFERENCES "llm_configs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "admin_settings" ADD CONSTRAINT "admin_settings_free_default_vision_config_id_fkey" FOREIGN KEY ("free_default_vision_config_id") REFERENCES "llm_configs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "admin_settings" ADD CONSTRAINT "admin_settings_global_default_tts_config_id_fkey" FOREIGN KEY ("global_default_tts_config_id") REFERENCES "tts_configs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "admin_settings" ADD CONSTRAINT "admin_settings_free_default_tts_config_id_fkey" FOREIGN KEY ("free_default_tts_config_id") REFERENCES "tts_configs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_api_keys" ADD CONSTRAINT "user_api_keys_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "personas" ADD CONSTRAINT "personas_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "llm_configs" ADD CONSTRAINT "llm_configs_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "preset_change_notices" ADD CONSTRAINT "preset_change_notices_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "preset_change_notices" ADD CONSTRAINT "preset_change_notices_llm_config_id_fkey" FOREIGN KEY ("llm_config_id") REFERENCES "llm_configs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "personality_default_configs" ADD CONSTRAINT "personality_default_configs_llm_config_id_fkey" FOREIGN KEY ("llm_config_id") REFERENCES "llm_configs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "personality_default_configs" ADD CONSTRAINT "personality_default_configs_personality_id_fkey" FOREIGN KEY ("personality_id") REFERENCES "personalities"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "personality_vision_default_configs" ADD CONSTRAINT "personality_vision_default_configs_llm_config_id_fkey" FOREIGN KEY ("llm_config_id") REFERENCES "llm_configs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "personality_vision_default_configs" ADD CONSTRAINT "personality_vision_default_configs_personality_id_fkey" FOREIGN KEY ("personality_id") REFERENCES "personalities"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tts_configs" ADD CONSTRAINT "tts_configs_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "personality_default_tts_configs" ADD CONSTRAINT "personality_default_tts_configs_tts_config_id_fkey" FOREIGN KEY ("tts_config_id") REFERENCES "tts_configs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "personality_default_tts_configs" ADD CONSTRAINT "personality_default_tts_configs_personality_id_fkey" FOREIGN KEY ("personality_id") REFERENCES "personalities"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "personalities" ADD CONSTRAINT "personalities_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "personalities" ADD CONSTRAINT "personalities_system_prompt_id_fkey" FOREIGN KEY ("system_prompt_id") REFERENCES "system_prompts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "personality_owners" ADD CONSTRAINT "personality_owners_personality_id_fkey" FOREIGN KEY ("personality_id") REFERENCES "personalities"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "personality_owners" ADD CONSTRAINT "personality_owners_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "personality_aliases" ADD CONSTRAINT "personality_aliases_personality_id_fkey" FOREIGN KEY ("personality_id") REFERENCES "personalities"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "personality_aliases" ADD CONSTRAINT "personality_aliases_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_personality_configs" ADD CONSTRAINT "user_personality_configs_llm_config_id_fkey" FOREIGN KEY ("llm_config_id") REFERENCES "llm_configs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_personality_configs" ADD CONSTRAINT "user_personality_configs_vision_config_id_fkey" FOREIGN KEY ("vision_config_id") REFERENCES "llm_configs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_personality_configs" ADD CONSTRAINT "user_personality_configs_tts_config_id_fkey" FOREIGN KEY ("tts_config_id") REFERENCES "tts_configs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_personality_configs" ADD CONSTRAINT "user_personality_configs_persona_id_fkey" FOREIGN KEY ("persona_id") REFERENCES "personas"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_personality_configs" ADD CONSTRAINT "user_personality_configs_personality_id_fkey" FOREIGN KEY ("personality_id") REFERENCES "personalities"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_personality_configs" ADD CONSTRAINT "user_personality_configs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_persona_history_configs" ADD CONSTRAINT "user_persona_history_configs_persona_id_fkey" FOREIGN KEY ("persona_id") REFERENCES "personas"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_persona_history_configs" ADD CONSTRAINT "user_persona_history_configs_personality_id_fkey" FOREIGN KEY ("personality_id") REFERENCES "personalities"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_persona_history_configs" ADD CONSTRAINT "user_persona_history_configs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "persona_personality_digests" ADD CONSTRAINT "persona_personality_digests_persona_id_fkey" FOREIGN KEY ("persona_id") REFERENCES "personas"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "persona_personality_digests" ADD CONSTRAINT "persona_personality_digests_personality_id_fkey" FOREIGN KEY ("personality_id") REFERENCES "personalities"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversation_history" ADD CONSTRAINT "conversation_history_persona_id_fkey" FOREIGN KEY ("persona_id") REFERENCES "personas"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversation_history" ADD CONSTRAINT "conversation_history_personality_id_fkey" FOREIGN KEY ("personality_id") REFERENCES "personalities"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pending_memories" ADD CONSTRAINT "pending_memories_conversation_history_id_fkey" FOREIGN KEY ("conversation_history_id") REFERENCES "conversation_history"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "channel_settings" ADD CONSTRAINT "channel_settings_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "channel_settings" ADD CONSTRAINT "channel_settings_activated_personality_id_fkey" FOREIGN KEY ("activated_personality_id") REFERENCES "personalities"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memories" ADD CONSTRAINT "memories_persona_id_fkey" FOREIGN KEY ("persona_id") REFERENCES "personas"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memories" ADD CONSTRAINT "memories_personality_id_fkey" FOREIGN KEY ("personality_id") REFERENCES "personalities"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memory_facts" ADD CONSTRAINT "memory_facts_personality_id_fkey" FOREIGN KEY ("personality_id") REFERENCES "personalities"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memory_facts" ADD CONSTRAINT "memory_facts_persona_id_fkey" FOREIGN KEY ("persona_id") REFERENCES "personas"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memory_facts" ADD CONSTRAINT "memory_facts_superseded_by_id_fkey" FOREIGN KEY ("superseded_by_id") REFERENCES "memory_facts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shapes_persona_mappings" ADD CONSTRAINT "shapes_persona_mappings_persona_id_fkey" FOREIGN KEY ("persona_id") REFERENCES "personas"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "job_results" ADD CONSTRAINT "job_results_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_credentials" ADD CONSTRAINT "user_credentials_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "import_jobs" ADD CONSTRAINT "import_jobs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "import_jobs" ADD CONSTRAINT "import_jobs_personality_id_fkey" FOREIGN KEY ("personality_id") REFERENCES "personalities"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "export_jobs" ADD CONSTRAINT "export_jobs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "release_delivery_log" ADD CONSTRAINT "release_delivery_log_release_id_fkey" FOREIGN KEY ("release_id") REFERENCES "release_announcements"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "release_delivery_log" ADD CONSTRAINT "release_delivery_log_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_feedback" ADD CONSTRAINT "user_feedback_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_guild_infos" ADD CONSTRAINT "user_guild_infos_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- CHECK constraints harvested from prisma/migrations/**/migration.sql
-- (Prisma's schema-diff generator has no CHECK-constraint representation,
-- so they're merged back in here at schema-generation time.)
ALTER TABLE "personalities" ADD CONSTRAINT "valid_birth_month" CHECK ("birth_month" IS NULL OR ("birth_month" >= 1 AND "birth_month" <= 12));
ALTER TABLE "personalities" ADD CONSTRAINT "valid_birth_day" CHECK ("birth_day" IS NULL OR ("birth_day" >= 1 AND "birth_day" <= 31));
ALTER TABLE "personalities" ADD CONSTRAINT "valid_birth_year" CHECK ("birth_year" IS NULL OR ("birth_year" >= 1 AND "birth_year" <= 9999));
ALTER TABLE "personas" ADD CONSTRAINT "personas_name_non_empty" CHECK (LENGTH(TRIM("name")) > 0);
ALTER TABLE "users" ADD CONSTRAINT "valid_default_stt_provider_id" CHECK ("default_stt_provider_id" IS NULL OR "default_stt_provider_id" IN ('mistral', 'elevenlabs', 'voice-engine'));
ALTER TABLE "personas" ADD CONSTRAINT "personas_name_not_snowflake" CHECK ("name" !~ '^\d{17,20}$');

-- Partial-UNIQUE indexes harvested from prisma/migrations/**/migration.sql
-- (Prisma's schema-diff can't represent partial indexes, so they're merged
-- back in here. These enforce per-kind/per-scope uniqueness that PGLite,
-- being real Postgres-in-WASM, applies just like prod.)
CREATE UNIQUE INDEX "tts_configs_free_default_unique" ON "tts_configs"("is_free_default") WHERE "is_free_default" = true;
CREATE UNIQUE INDEX "tts_configs_global_name_unique" ON "tts_configs"("name") WHERE "is_global" = true;
CREATE UNIQUE INDEX "llm_configs_global_name_unique" ON "llm_configs" ("name") WHERE ("is_global" = true);
CREATE UNIQUE INDEX "personality_aliases_global_alias_unique" ON "personality_aliases" (lower("alias")) WHERE "user_id" IS NULL;
CREATE UNIQUE INDEX "personality_aliases_user_alias_unique" ON "personality_aliases" ("user_id", lower("alias")) WHERE "user_id" IS NOT NULL;

-- DEFERRABLE-constraint ALTERs harvested from prisma/migrations/**/migration.sql
-- (Prisma can't express DEFERRABLE in schema.prisma, so the hand-written
-- ALTER CONSTRAINT statements are merged back in here. db-sync relies on
-- SET CONSTRAINTS <named list> DEFERRED for atomic circular-FK inserts.)
ALTER TABLE "users" ALTER CONSTRAINT "users_default_persona_id_fkey" DEFERRABLE INITIALLY IMMEDIATE;
ALTER TABLE "users" ALTER CONSTRAINT "users_default_llm_config_id_fkey" DEFERRABLE INITIALLY IMMEDIATE;
ALTER TABLE "personas" ALTER CONSTRAINT "personas_owner_id_fkey" DEFERRABLE INITIALLY IMMEDIATE;
ALTER TABLE "llm_configs" ALTER CONSTRAINT "llm_configs_owner_id_fkey" DEFERRABLE INITIALLY IMMEDIATE;
ALTER TABLE "users" ALTER CONSTRAINT "users_default_tts_config_id_fkey" DEFERRABLE INITIALLY IMMEDIATE;
ALTER TABLE "users" ALTER CONSTRAINT "users_default_vision_config_id_fkey" DEFERRABLE INITIALLY IMMEDIATE;
ALTER TABLE "memory_facts" ALTER CONSTRAINT "memory_facts_superseded_by_id_fkey" DEFERRABLE INITIALLY IMMEDIATE;

-- plpgsql functions + triggers harvested from prisma/migrations/**/migration.sql
-- (Prisma's migrate diff cannot see functions or triggers at all, so the
-- hand-written ones are merged back in here. sync_tombstone_capture backs
-- db-sync's deletion propagation; the cache-invalidation triggers' pg_notify
-- calls are listener-less no-ops under PGLite.)
CREATE OR REPLACE FUNCTION notify_personality_cache_invalidation()
RETURNS TRIGGER AS $$
DECLARE
  personality_ids UUID[];
  pid UUID;
BEGIN
  -- Determine which personalities are affected based on the table
  IF TG_TABLE_NAME = 'personalities' THEN
    personality_ids := ARRAY[COALESCE(NEW.id, OLD.id)];

  ELSIF TG_TABLE_NAME = 'llm_configs' THEN
    -- When llm_configs change, send single "all" event instead of N individual events
    -- This prevents notification storms when bulk operations occur
    PERFORM pg_notify(
      'cache_invalidation',
      json_build_object('type', 'all')::text
    );
    RETURN NULL; -- Exit early - already sent notification

  ELSIF TG_TABLE_NAME = 'personality_default_configs' THEN
    personality_ids := ARRAY[COALESCE(NEW.personality_id, OLD.personality_id)];

  ELSIF TG_TABLE_NAME = 'user_personality_configs' THEN
    personality_ids := ARRAY[COALESCE(NEW.personality_id, OLD.personality_id)];
  END IF;

  -- Send NOTIFY for each affected personality
  IF personality_ids IS NOT NULL THEN
    FOREACH pid IN ARRAY personality_ids
    LOOP
      IF pid IS NOT NULL THEN
        PERFORM pg_notify(
          'cache_invalidation',
          json_build_object('type', 'personality', 'personalityId', pid::text)::text
        );
      END IF;
    END LOOP;
  END IF;

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION sync_tombstone_capture() RETURNS trigger AS $$
DECLARE
  pk text := '';
  col text;
BEGIN
  FOREACH col IN ARRAY TG_ARGV LOOP
    IF pk <> '' THEN
      pk := pk || '|';
    END IF;
    pk := pk || COALESCE(to_jsonb(OLD) ->> col, '');
  END LOOP;
  INSERT INTO sync_tombstones (table_name, row_pk, deleted_at)
  VALUES (TG_TABLE_NAME, pk, NOW())
  ON CONFLICT (table_name, row_pk) DO UPDATE SET deleted_at = EXCLUDED.deleted_at;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trigger_personality_cache_invalidation
  AFTER UPDATE ON personalities
  FOR EACH ROW
  WHEN (OLD.updated_at IS DISTINCT FROM NEW.updated_at)
  EXECUTE FUNCTION notify_personality_cache_invalidation();

CREATE TRIGGER trigger_llm_config_cache_invalidation
  AFTER UPDATE ON llm_configs
  FOR EACH ROW
  WHEN (OLD.updated_at IS DISTINCT FROM NEW.updated_at)
  EXECUTE FUNCTION notify_personality_cache_invalidation();

CREATE TRIGGER trigger_personality_default_config_cache_invalidation
  AFTER INSERT OR UPDATE OR DELETE ON personality_default_configs
  FOR EACH ROW
  EXECUTE FUNCTION notify_personality_cache_invalidation();

CREATE TRIGGER trigger_user_personality_config_cache_invalidation
  AFTER INSERT OR UPDATE OR DELETE ON user_personality_configs
  FOR EACH ROW
  EXECUTE FUNCTION notify_personality_cache_invalidation();

CREATE TRIGGER sync_tombstone_users AFTER DELETE ON "users" FOR EACH ROW EXECUTE FUNCTION sync_tombstone_capture('id');

CREATE TRIGGER sync_tombstone_personas AFTER DELETE ON "personas" FOR EACH ROW EXECUTE FUNCTION sync_tombstone_capture('id');

CREATE TRIGGER sync_tombstone_system_prompts AFTER DELETE ON "system_prompts" FOR EACH ROW EXECUTE FUNCTION sync_tombstone_capture('id');

CREATE TRIGGER sync_tombstone_llm_configs AFTER DELETE ON "llm_configs" FOR EACH ROW EXECUTE FUNCTION sync_tombstone_capture('id');

CREATE TRIGGER sync_tombstone_tts_configs AFTER DELETE ON "tts_configs" FOR EACH ROW EXECUTE FUNCTION sync_tombstone_capture('id');

CREATE TRIGGER sync_tombstone_personalities AFTER DELETE ON "personalities" FOR EACH ROW EXECUTE FUNCTION sync_tombstone_capture('id');

CREATE TRIGGER sync_tombstone_personality_owners AFTER DELETE ON "personality_owners" FOR EACH ROW EXECUTE FUNCTION sync_tombstone_capture('personality_id', 'user_id');

CREATE TRIGGER sync_tombstone_personality_aliases AFTER DELETE ON "personality_aliases" FOR EACH ROW EXECUTE FUNCTION sync_tombstone_capture('id');

CREATE TRIGGER sync_tombstone_user_personality_configs AFTER DELETE ON "user_personality_configs" FOR EACH ROW EXECUTE FUNCTION sync_tombstone_capture('user_id', 'personality_id');

CREATE TRIGGER sync_tombstone_user_persona_history_configs AFTER DELETE ON "user_persona_history_configs" FOR EACH ROW EXECUTE FUNCTION sync_tombstone_capture('id');

CREATE TRIGGER sync_tombstone_memories AFTER DELETE ON "memories" FOR EACH ROW EXECUTE FUNCTION sync_tombstone_capture('id');

CREATE TRIGGER sync_tombstone_memory_facts AFTER DELETE ON "memory_facts" FOR EACH ROW EXECUTE FUNCTION sync_tombstone_capture('id');

CREATE TRIGGER sync_tombstone_shapes_persona_mappings AFTER DELETE ON "shapes_persona_mappings" FOR EACH ROW EXECUTE FUNCTION sync_tombstone_capture('id');

CREATE TRIGGER sync_tombstone_conversation_history AFTER DELETE ON "conversation_history" FOR EACH ROW EXECUTE FUNCTION sync_tombstone_capture('id');
