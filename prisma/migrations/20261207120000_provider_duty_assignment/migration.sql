-- CreateEnum
CREATE TYPE "DutyActor" AS ENUM ('PROVIDER', 'ADMIN', 'AUTO');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "ComplaintLogEvent" ADD VALUE 'ASSIGNMENT_OFFER_EXPIRED';
ALTER TYPE "ComplaintLogEvent" ADD VALUE 'ASSIGNMENT_OFFER_WITHDRAWN';
ALTER TYPE "ComplaintLogEvent" ADD VALUE 'ASSIGNMENT_WAITING';

-- AlterTable
ALTER TABLE "ProviderProfile" ADD COLUMN     "consecutiveMissedOffers" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "dutyChangedAt" TIMESTAMP(3),
ADD COLUMN     "isOnDuty" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "Complaint" ADD COLUMN     "waitingSince" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "ProviderDutySession" (
    "id" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMP(3),
    "startedBy" "DutyActor" NOT NULL,
    "endedBy" "DutyActor",
    "startedByActorId" TEXT,
    "endedByActorId" TEXT,
    "isDeleted" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProviderDutySession_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ProviderDutySession_providerId_startedAt_idx" ON "ProviderDutySession"("providerId", "startedAt");

-- CreateIndex
CREATE INDEX "ProviderDutySession_providerId_endedAt_idx" ON "ProviderDutySession"("providerId", "endedAt");

-- CreateIndex
CREATE INDEX "ProviderProfile_isOnDuty_idx" ON "ProviderProfile"("isOnDuty");

-- CreateIndex
CREATE INDEX "Complaint_providerAccepted_assignmentDeadline_idx" ON "Complaint"("providerAccepted", "assignmentDeadline");

-- CreateIndex
CREATE INDEX "Complaint_waitingSince_idx" ON "Complaint"("waitingSince");

-- AddForeignKey
ALTER TABLE "ProviderDutySession" ADD CONSTRAINT "ProviderDutySession_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ─── Data: release-day duty state ────────────────────────────────────────────
-- Every currently active provider starts ON duty, with an open duty session, so
-- auto-assignment keeps working the moment this ships. Providers switch off
-- themselves from radix afterwards.
UPDATE "ProviderProfile" pp
SET "isOnDuty" = true, "dutyChangedAt" = CURRENT_TIMESTAMP
FROM "User" u
WHERE u."id" = pp."userId" AND u."role" = 'PROVIDER' AND u."isActive" = true AND u."isDeleted" = false;

INSERT INTO "ProviderDutySession" ("id", "providerId", "startedAt", "startedBy", "updatedAt")
SELECT gen_random_uuid()::text, pp."userId", CURRENT_TIMESTAMP, 'AUTO', CURRENT_TIMESTAMP
FROM "ProviderProfile" pp
WHERE pp."isOnDuty" = true;

-- Offers already out when this ships get the normal timeout from now, instead
-- of waiting forever (daytime offers used to have no deadline).
UPDATE "Complaint"
SET "assignmentDeadline" = CURRENT_TIMESTAMP + INTERVAL '5 minutes'
WHERE "providerId" IS NOT NULL AND "providerAccepted" = false AND "assignmentDeadline" IS NULL
  AND "isDeleted" = false AND "stage" = 'ENTRANCE';
