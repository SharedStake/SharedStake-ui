-- AlterTable
ALTER TABLE "SyncCursor" ADD COLUMN "lastProcessedHash" TEXT;

-- AlterTable
ALTER TABLE "OnchainReferralEvent" ADD COLUMN "blockHash" TEXT;
