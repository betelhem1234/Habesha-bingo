-- CreateTable
CREATE TABLE IF NOT EXISTS "DailyIncomeRecord" (
    "id" SERIAL NOT NULL,
    "dateKey" TEXT NOT NULL,
    "actualNetIncome" DECIMAL(65,30) NOT NULL,
    "systemDeposits" DECIMAL(65,30) NOT NULL DEFAULT 0.0,
    "systemWithdrawals" DECIMAL(65,30) NOT NULL DEFAULT 0.0,
    "adjustmentAmount" DECIMAL(65,30) NOT NULL DEFAULT 0.0,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DailyIncomeRecord_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "DailyIncomeRecord_dateKey_key" ON "DailyIncomeRecord"("dateKey");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "DailyIncomeRecord_dateKey_idx" ON "DailyIncomeRecord"("dateKey");
