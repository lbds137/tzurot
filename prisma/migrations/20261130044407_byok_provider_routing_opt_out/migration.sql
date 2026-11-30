-- AlterTable
ALTER TABLE "user_api_keys" ADD COLUMN     "provider_routing_opt_out" BOOLEAN NOT NULL DEFAULT false;
