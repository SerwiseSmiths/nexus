-- Address module gaps (2026-12-19): device move history + labels for old archived addresses.

-- A device's service history records when it moved to another address.
-- AlterEnum
ALTER TYPE "WorkHistoryEvent" ADD VALUE 'RELOCATED';

-- Addresses archived before archive reasons existed (20261219120000) have no
-- reason. Ones that ever had a complaint were a real home: list them among the
-- customer's previous addresses (ARCHIVED). The rest were most likely saved by
-- mistake: keep them hidden from the customer (DELETED). archivedAt is
-- approximated by the row's last update.
UPDATE "Address" a
SET "archiveReason" = CASE
      WHEN EXISTS (SELECT 1 FROM "Complaint" c WHERE c."addressId" = a."id")
      THEN 'ARCHIVED'::"AddressArchiveReason"
      ELSE 'DELETED'::"AddressArchiveReason"
    END,
    "archivedAt" = a."updatedAt"
WHERE a."isDeleted" = true AND a."archiveReason" IS NULL;
