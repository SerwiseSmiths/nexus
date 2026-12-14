-- Assignment rounds + daily pool release (docs/complaint-assignment-algorithm.md §7).

-- AlterEnum
ALTER TYPE "ComplaintLogEvent" ADD VALUE 'ASSIGNMENT_ROUND_STARTED';

-- AlterTable
ALTER TABLE "Complaint" ADD COLUMN     "assignmentRound" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "assignmentRoundStartedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "ComplaintRejection" ADD COLUMN     "round" INTEGER NOT NULL DEFAULT 1;
