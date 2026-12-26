-- CreateTable
CREATE TABLE "StaticOtp" (
    "id" TEXT NOT NULL,
    "phoneNo" TEXT NOT NULL,
    "otp" TEXT NOT NULL,
    "label" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "isDeleted" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StaticOtp_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "StaticOtp_phoneNo_key" ON "StaticOtp"("phoneNo");

-- The numbers that were hard-coded in auth.service.ts (TEST_PHONES), so they keep working.
INSERT INTO "StaticOtp" ("id", "phoneNo", "otp", "label", "updatedAt")
SELECT gen_random_uuid()::text, p, '123456', 'Moved from code', CURRENT_TIMESTAMP
FROM unnest(ARRAY['1234567890', '9112345678', '9101234567', '7016301968', '9824157811']) AS p;
