-- Schema hardening (2026-11-27). Hand-written so existing data is converted,
-- not dropped. Runs in one transaction: if any step fails, nothing changes.
--   1. Money columns: Float -> Decimal(12,2)
--   2. Free-text purpose / log event -> enums (fails loudly on unknown values)
--   3. RefreshToken stores a SHA-256 hash; existing sessions keep working
--   4. Address latitude/longitude: text -> double precision
--   5. Complaint.rejectedProviderIds[] -> ComplaintRejection rows
--   6. SubscriptionService.complaintId becomes a real foreign key
--   7. Subscription.servicesUsed dropped (now counted from visits)
--   8. WalletLedger / ComplaintLog / NotificationEvent become append-only
--   9. Duplicate indexes (already covered by a unique index) dropped

BEGIN;

-- ─── 0. Pre-flight: refuse to run on values the new enums can't hold ─────────
DO $$
DECLARE bad TEXT;
BEGIN
  SELECT string_agg(DISTINCT event, ', ') INTO bad FROM "ComplaintLog"
   WHERE event NOT IN ('CREATED','STAGE_CHANGED','PROVIDER_ASSIGNED','ASSIGNMENT_POPUP_DELIVERED',
     'ASSIGNMENT_EXPIRED_REASSIGNING','PROVIDER_ACCEPTED','PROVIDER_REJECTED','QUOTE_ADDED',
     'QUOTE_UPDATED','QUOTE_APPROVED','QUOTE_REJECTED','REOPENED','WHATSAPP_NUDGE_SENT');
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'ComplaintLog.event has values missing from ComplaintLogEvent: %', bad; END IF;

  SELECT string_agg(DISTINCT purpose, ', ') INTO bad FROM (
    SELECT purpose FROM "PaymentOrder" UNION ALL SELECT purpose FROM "PaymentSession") p
   WHERE purpose NOT IN ('subscription','recharge','complaint_payment','complaint_settlement');
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'purpose has values missing from PaymentPurpose: %', bad; END IF;

  SELECT string_agg(id, ', ') INTO bad FROM "Address"
   WHERE (latitude  IS NOT NULL AND btrim(latitude)  <> '' AND latitude  !~ '^\s*-?[0-9]+(\.[0-9]+)?\s*$')
      OR (longitude IS NOT NULL AND btrim(longitude) <> '' AND longitude !~ '^\s*-?[0-9]+(\.[0-9]+)?\s*$');
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'Address rows with non-numeric latitude/longitude: %', bad; END IF;
END $$;

-- ─── 1. Money: Float -> Decimal(12,2) ────────────────────────────────────────
ALTER TABLE "ServicePartTierPricing"
  ALTER COLUMN "salesPrice"  SET DATA TYPE DECIMAL(12,2) USING round("salesPrice"::numeric, 2),
  ALTER COLUMN "expense"     SET DATA TYPE DECIMAL(12,2) USING round("expense"::numeric, 2),
  ALTER COLUMN "labour"      SET DATA TYPE DECIMAL(12,2) USING round("labour"::numeric, 2),
  ALTER COLUMN "maxDiscount" SET DATA TYPE DECIMAL(12,2) USING round("maxDiscount"::numeric, 2);
ALTER TABLE "Quote"         ALTER COLUMN "totalAmount" SET DATA TYPE DECIMAL(12,2) USING round("totalAmount"::numeric, 2);
ALTER TABLE "Wallet"        ALTER COLUMN "balance"     SET DATA TYPE DECIMAL(12,2) USING round("balance"::numeric, 2);
ALTER TABLE "PayoutRequest" ALTER COLUMN "amount"      SET DATA TYPE DECIMAL(12,2) USING round("amount"::numeric, 2);
ALTER TABLE "Subscription"
  ALTER COLUMN "planPrice"   SET DATA TYPE DECIMAL(12,2) USING round("planPrice"::numeric, 2),
  ALTER COLUMN "totalAmount" SET DATA TYPE DECIMAL(12,2) USING round("totalAmount"::numeric, 2);
ALTER TABLE "WalletLedger"
  ALTER COLUMN "amount"         SET DATA TYPE DECIMAL(12,2) USING round("amount"::numeric, 2),
  ALTER COLUMN "openingBalance" SET DATA TYPE DECIMAL(12,2) USING round("openingBalance"::numeric, 2),
  ALTER COLUMN "closingBalance" SET DATA TYPE DECIMAL(12,2) USING round("closingBalance"::numeric, 2);

-- ─── 2. Enums ────────────────────────────────────────────────────────────────
CREATE TYPE "ComplaintLogEvent" AS ENUM ('CREATED', 'STAGE_CHANGED', 'PROVIDER_ASSIGNED', 'ASSIGNMENT_POPUP_DELIVERED', 'ASSIGNMENT_EXPIRED_REASSIGNING', 'PROVIDER_ACCEPTED', 'PROVIDER_REJECTED', 'QUOTE_ADDED', 'QUOTE_UPDATED', 'QUOTE_APPROVED', 'QUOTE_REJECTED', 'REOPENED', 'WHATSAPP_NUDGE_SENT');
CREATE TYPE "PaymentPurpose" AS ENUM ('subscription', 'recharge', 'complaint_payment', 'complaint_settlement');

ALTER TABLE "ComplaintLog"   ALTER COLUMN "event"   SET DATA TYPE "ComplaintLogEvent" USING "event"::"ComplaintLogEvent";
ALTER TABLE "PaymentOrder"   ALTER COLUMN "purpose" SET DATA TYPE "PaymentPurpose"    USING "purpose"::"PaymentPurpose";
ALTER TABLE "PaymentSession" ALTER COLUMN "purpose" SET DATA TYPE "PaymentPurpose"    USING "purpose"::"PaymentPurpose";

-- ─── 3. RefreshToken: store SHA-256 hex of the token ─────────────────────────
-- Existing rows are hashed in place, so nobody is logged out by this change.
ALTER TABLE "RefreshToken" ADD COLUMN "tokenHash" TEXT;
UPDATE "RefreshToken" SET "tokenHash" = encode(sha256(convert_to("token", 'UTF8')), 'hex');
ALTER TABLE "RefreshToken" ALTER COLUMN "tokenHash" SET NOT NULL;
DROP INDEX "RefreshToken_token_key";
ALTER TABLE "RefreshToken" DROP COLUMN "token";
CREATE UNIQUE INDEX "RefreshToken_tokenHash_key" ON "RefreshToken"("tokenHash");

-- ─── 4. Address coordinates: text -> double precision ────────────────────────
ALTER TABLE "Address"
  ALTER COLUMN "latitude"  SET DATA TYPE DOUBLE PRECISION USING NULLIF(btrim("latitude"), '')::double precision,
  ALTER COLUMN "longitude" SET DATA TYPE DOUBLE PRECISION USING NULLIF(btrim("longitude"), '')::double precision;

-- ─── 5. ComplaintRejection replaces Complaint.rejectedProviderIds ────────────
CREATE TABLE "ComplaintRejection" (
    "id" TEXT NOT NULL,
    "complaintId" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "isDeleted" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ComplaintRejection_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ComplaintRejection_complaintId_providerId_key" ON "ComplaintRejection"("complaintId", "providerId");
CREATE INDEX "ComplaintRejection_providerId_idx" ON "ComplaintRejection"("providerId");
ALTER TABLE "ComplaintRejection" ADD CONSTRAINT "ComplaintRejection_complaintId_fkey" FOREIGN KEY ("complaintId") REFERENCES "Complaint"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ComplaintRejection" ADD CONSTRAINT "ComplaintRejection_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- The array kept no timestamps; the complaint's updatedAt is the best available.
-- IDs that no longer match a user are skipped (the foreign key would reject them).
INSERT INTO "ComplaintRejection" ("id", "complaintId", "providerId", "createdAt", "updatedAt")
SELECT gen_random_uuid()::text, r."complaintId", r."providerId", r."updatedAt", r."updatedAt"
FROM (
  SELECT DISTINCT c."id" AS "complaintId", p AS "providerId", c."updatedAt"
  FROM "Complaint" c, unnest(c."rejectedProviderIds") AS p
) r
WHERE EXISTS (SELECT 1 FROM "User" u WHERE u."id" = r."providerId");

ALTER TABLE "Complaint" DROP COLUMN "rejectedProviderIds";

-- ─── 6. SubscriptionService.complaintId -> Complaint ─────────────────────────
UPDATE "SubscriptionService" s SET "complaintId" = NULL
 WHERE "complaintId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "Complaint" c WHERE c."id" = s."complaintId");
CREATE INDEX "SubscriptionService_complaintId_idx" ON "SubscriptionService"("complaintId");
ALTER TABLE "SubscriptionService" ADD CONSTRAINT "SubscriptionService_complaintId_fkey" FOREIGN KEY ("complaintId") REFERENCES "Complaint"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ─── 7. Subscription.servicesUsed is now counted from visits ─────────────────
ALTER TABLE "Subscription" DROP COLUMN "servicesUsed";

-- ─── 8. Append-only tables ───────────────────────────────────────────────────
DROP INDEX "ComplaintLog_complaintId_isDeleted_idx";
ALTER TABLE "ComplaintLog"      DROP COLUMN "isDeleted", DROP COLUMN "updatedAt";
CREATE INDEX "ComplaintLog_complaintId_createdAt_idx" ON "ComplaintLog"("complaintId", "createdAt");
ALTER TABLE "WalletLedger"      DROP COLUMN "isDeleted", DROP COLUMN "updatedAt";
ALTER TABLE "NotificationEvent" DROP COLUMN "isDeleted", DROP COLUMN "updatedAt";

-- UPDATE is rejected. DELETE stays possible for maintenance scripts and test
-- cleanup; the app never deletes from these tables.
CREATE OR REPLACE FUNCTION forbid_update_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: rows cannot be updated (write a new row instead)', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "WalletLedger_append_only"      BEFORE UPDATE ON "WalletLedger"      FOR EACH ROW EXECUTE FUNCTION forbid_update_append_only();
CREATE TRIGGER "ComplaintLog_append_only"      BEFORE UPDATE ON "ComplaintLog"      FOR EACH ROW EXECUTE FUNCTION forbid_update_append_only();
CREATE TRIGGER "NotificationEvent_append_only" BEFORE UPDATE ON "NotificationEvent" FOR EACH ROW EXECUTE FUNCTION forbid_update_append_only();

-- ─── 9. Duplicate indexes ────────────────────────────────────────────────────
DROP INDEX "ProviderProfile_userId_idx";
DROP INDEX "ServicePartTierPricing_servicePartId_idx";
DROP INDEX "ProviderBankAccount_providerProfileId_idx";
DROP INDEX "Otp_phoneNo_idx";
DROP INDEX "Complaint_entryQrToken_idx";
DROP INDEX "Quote_complaintId_idx";
DROP INDEX "Wallet_userId_idx";
DROP INDEX "DeviceToken_token_idx";
DROP INDEX "PaymentOrder_razorpayOrderId_idx";

COMMIT;
