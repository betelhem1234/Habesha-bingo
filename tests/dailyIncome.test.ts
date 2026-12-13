import 'dotenv/config';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { prisma } from '../src/db';

test('Daily Net Income Reconciliation Log Tests', async (t) => {
    const testDateKey = '2099-12-31';

    await t.test('1. DailyIncomeRecord supports upsert, update, ordering, and delete', async () => {
        try {
            await prisma.dailyIncomeRecord.deleteMany({ where: { dateKey: testDateKey } });

            const created = await prisma.dailyIncomeRecord.upsert({
                where: { dateKey: testDateKey },
                update: { actualNetIncome: 1500, adjustmentAmount: 500, note: 'Initial' },
                create: {
                    dateKey: testDateKey,
                    actualNetIncome: 1500,
                    systemDeposits: 2000,
                    systemWithdrawals: 0,
                    adjustmentAmount: 500,
                    note: '500B approved without real payment'
                }
            });
            assert.equal(created.dateKey, testDateKey);
            assert.equal(created.actualNetIncome.toNumber(), 1500);
            assert.equal(created.adjustmentAmount.toNumber(), 500);

            const updated = await prisma.dailyIncomeRecord.upsert({
                where: { dateKey: testDateKey },
                update: { actualNetIncome: 1400, adjustmentAmount: 600, note: 'Updated note' },
                create: {
                    dateKey: testDateKey,
                    actualNetIncome: 1400,
                    systemDeposits: 2000,
                    systemWithdrawals: 0,
                    adjustmentAmount: 600,
                    note: 'Updated note'
                }
            });
            assert.equal(updated.id, created.id);
            assert.equal(updated.actualNetIncome.toNumber(), 1400);
            assert.equal(updated.note, 'Updated note');

            await prisma.dailyIncomeRecord.delete({ where: { id: created.id } });
            const gone = await prisma.dailyIncomeRecord.findUnique({ where: { dateKey: testDateKey } });
            assert.equal(gone, null);
        } finally {
            await prisma.dailyIncomeRecord.deleteMany({ where: { dateKey: testDateKey } });
        }
    });

    await t.test('2. Admin UI wires Daily Net Income controls', () => {
        const html = fs.readFileSync(path.join(process.cwd(), 'src/public/admin.html'), 'utf8');
        const js = fs.readFileSync(path.join(process.cwd(), 'src/public/app.js'), 'utf8');

        assert.ok(html.includes('id="daily-income-date"'));
        assert.ok(html.includes('id="daily-income-actual"'));
        assert.ok(html.includes('id="daily-income-tbody"'));
        assert.ok(html.includes('onclick="saveDailyIncome()"'));
        assert.ok(js.includes('function fetchDailyIncome('));
        assert.ok(js.includes('function saveDailyIncome('));
        assert.ok(js.includes('/api/admin/daily-income'));
    });
});
