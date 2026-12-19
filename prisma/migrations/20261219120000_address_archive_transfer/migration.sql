-- Address archive + move house (same customer), and frozen addresses on closed
-- complaints. Additive only: existing rows and older app versions keep working.

-- CreateEnum
CREATE TYPE "AddressArchiveReason" AS ENUM ('MOVED', 'ARCHIVED', 'DELETED');

-- AlterTable
ALTER TABLE "Address" ADD COLUMN     "archiveReason" "AddressArchiveReason",
ADD COLUMN     "archivedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "Complaint" ADD COLUMN     "addressSnapshot" JSONB;

-- CreateTable
CREATE TABLE "AddressTransfer" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "fromAddressId" TEXT NOT NULL,
    "toAddressId" TEXT NOT NULL,
    "deviceIds" TEXT[],
    "actorId" TEXT NOT NULL,
    "actorRole" "Role" NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AddressTransfer_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AddressTransfer_userId_createdAt_idx" ON "AddressTransfer"("userId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "AddressTransfer_fromAddressId_idx" ON "AddressTransfer"("fromAddressId");

-- CreateIndex
CREATE INDEX "AddressTransfer_toAddressId_idx" ON "AddressTransfer"("toAddressId");

-- AddForeignKey
ALTER TABLE "AddressTransfer" ADD CONSTRAINT "AddressTransfer_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AddressTransfer" ADD CONSTRAINT "AddressTransfer_fromAddressId_fkey" FOREIGN KEY ("fromAddressId") REFERENCES "Address"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AddressTransfer" ADD CONSTRAINT "AddressTransfer_toAddressId_fkey" FOREIGN KEY ("toAddressId") REFERENCES "Address"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddressTransfer is append-only (function from 20261127120000_schema_hardening).
CREATE TRIGGER "AddressTransfer_append_only" BEFORE UPDATE ON "AddressTransfer" FOR EACH ROW EXECUTE FUNCTION forbid_update_append_only();

-- ─── Frozen address on closed complaints ─────────────────────────────────────
-- The address fields a complaint shows. Keep in step with
-- ADDRESS_SNAPSHOT_FIELDS in src/services/prisma.service.ts.
CREATE OR REPLACE FUNCTION complaint_address_snapshot(address_id TEXT) RETURNS JSONB AS $$
  SELECT jsonb_build_object(
    'id',             a."id",
    'title',          a."title",
    'houseNo',        a."houseNo",
    'societyName',    a."societyName",
    'addressLineOne', a."addressLineOne",
    'addressLineTwo', a."addressLineTwo",
    'area',           a."area",
    'pinCode',        a."pinCode",
    'city',           a."city",
    'state',          a."state",
    'country',        a."country",
    'latitude',       a."latitude",
    'longitude',      a."longitude",
    'directionNote',  a."directionNote"
  )
  FROM "Address" a
  WHERE a."id" = address_id;
$$ LANGUAGE sql STABLE;

-- Backfill: every already-closed complaint gets the address as it is today.
-- Edits made before this migration can't be recovered.
UPDATE "Complaint"
SET "addressSnapshot" = complaint_address_snapshot("addressId")
WHERE "stage" IN ('COMPLETED', 'REJECTED') AND "addressSnapshot" IS NULL;

-- Freeze on close. A trigger rather than service code because a complaint
-- closes from five places (cancel, quote rejected, zero-amount quote approved,
-- advance PAYMENT → COMPLETED, payment settlement) — none can forget it.
-- Written once: a snapshot already present is never replaced.
CREATE OR REPLACE FUNCTION complaint_freeze_address() RETURNS trigger AS $$
BEGIN
  IF NEW."stage" IN ('COMPLETED', 'REJECTED') AND NEW."addressSnapshot" IS NULL THEN
    NEW."addressSnapshot" := complaint_address_snapshot(NEW."addressId");
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "Complaint_freeze_address"
  BEFORE INSERT OR UPDATE OF "stage" ON "Complaint"
  FOR EACH ROW EXECUTE FUNCTION complaint_freeze_address();
