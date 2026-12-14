-- Provider app heartbeat, for off-hours "online only" offers (docs/complaint-assignment-algorithm.md §3.6).

-- AlterTable
ALTER TABLE "ProviderProfile" ADD COLUMN     "lastSeenAt" TIMESTAMP(3);
