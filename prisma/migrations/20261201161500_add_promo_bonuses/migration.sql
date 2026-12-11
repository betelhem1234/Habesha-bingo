-- AlterTable
ALTER TABLE "TransactionRequest" ADD COLUMN IF NOT EXISTS "bonusAwarded" DECIMAL(65,30) NOT NULL DEFAULT 0.0;

-- CreateTable
CREATE TABLE IF NOT EXISTS "PromoCampaign" (
    "id" SERIAL NOT NULL,
    "title" TEXT NOT NULL,
    "bonusAmount" DECIMAL(65,30) NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "stakeFilter" INTEGER,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PromoCampaign_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "PromoBonusClaim" (
    "id" SERIAL NOT NULL,
    "campaignId" INTEGER NOT NULL,
    "userId" BIGINT NOT NULL,
    "amount" DECIMAL(65,30) NOT NULL,
    "claimedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PromoBonusClaim_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "PromoCampaign_isActive_startsAt_endsAt_idx" ON "PromoCampaign"("isActive", "startsAt", "endsAt");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "PromoBonusClaim_campaignId_userId_key" ON "PromoBonusClaim"("campaignId", "userId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "PromoBonusClaim_userId_idx" ON "PromoBonusClaim"("userId");

-- AddForeignKey
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PromoBonusClaim_campaignId_fkey') THEN
        ALTER TABLE "PromoBonusClaim" ADD CONSTRAINT "PromoBonusClaim_campaignId_fkey"
            FOREIGN KEY ("campaignId") REFERENCES "PromoCampaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;
