-- How much of the approved quote the customer has already paid from their
-- Serwise wallet. The rest (quote total minus this) is what UPI / cash collects.
ALTER TABLE "Complaint" ADD COLUMN "walletPaidAmount" DECIMAL(12,2) NOT NULL DEFAULT 0;

-- AlterEnum
ALTER TYPE "ComplaintLogEvent" ADD VALUE 'WALLET_PAYMENT_RECEIVED';
