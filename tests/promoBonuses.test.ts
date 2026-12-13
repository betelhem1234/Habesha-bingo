import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { prisma } from '../src/db';
import {
    getDepositBonusConfig,
    setDepositBonusConfig
} from '../src/settings';
import {
    calculateDepositBonus,
    approveDepositRequest,
    claimActiveStakePromoBonus,
    deductFee
} from '../src/bonus';
import { GameManager } from '../src/game/GameManager';

test('Tiered Deposit Bonuses & Scheduled Stake-Join Event Bonuses', async (t) => {
    const initialDepositConfig = getDepositBonusConfig();

    await t.test('1. calculateDepositBonus uses fixed amount thresholds (not percentage)', () => {
        setDepositBonusConfig(true, [
            { minAmount: 500, bonusAmount: 100 },
            { minAmount: 1000, bonusAmount: 200 }
        ]);

        assert.equal(calculateDepositBonus(0), 0);
        assert.equal(calculateDepositBonus(499), 0);
        assert.equal(calculateDepositBonus(500), 100);
        assert.equal(calculateDepositBonus(700), 100, '700 must match 500-tier fixed bonus 100');
        assert.equal(calculateDepositBonus(999), 100);
        assert.equal(calculateDepositBonus(1000), 200);
        assert.equal(calculateDepositBonus(1700), 200, '1700 must match 1000-tier fixed bonus 200');

        setDepositBonusConfig(false, [
            { minAmount: 500, bonusAmount: 100 },
            { minAmount: 1000, bonusAmount: 200 }
        ]);
        assert.equal(calculateDepositBonus(1000), 0, 'Disabled config must return 0');

        setDepositBonusConfig(initialDepositConfig.enabled, initialDepositConfig.tiers);
    });

    await t.test('2. approveDepositRequest credits balance + non-withdrawable bonus and prevents double approval', async () => {
        setDepositBonusConfig(true, [
            { minAmount: 500, bonusAmount: 100 },
            { minAmount: 1000, bonusAmount: 200 }
        ]);

        const testUserId = 999888777666n;
        let reqId: number | null = null;
        try {
            await prisma.user.deleteMany({ where: { id: testUserId } });
            await prisma.user.create({
                data: {
                    id: testUserId,
                    firstName: 'TestPromoDep',
                    balance: 0,
                    bonus: 0,
                    withdrawableBalance: 0
                }
            });

            const req = await prisma.transactionRequest.create({
                data: {
                    userId: testUserId,
                    type: 'deposit',
                    amount: 700,
                    status: 'PENDING'
                }
            });
            reqId = req.id;

            const res1 = await approveDepositRequest({
                requestId: req.id,
                actorName: 'Super Admin',
                actorAdminId: null,
                collectAdminId: null
            });

            assert.equal(res1.approved, true);
            assert.equal(res1.amount, 700);
            assert.equal(res1.bonusAwarded, 100);

            const updatedUser = await prisma.user.findUnique({ where: { id: testUserId } });
            assert.equal(updatedUser?.balance.toNumber(), 700, 'Real deposit credited to balance');
            assert.equal(updatedUser?.bonus.toNumber(), 100, 'Tier bonus credited to non-withdrawable bonus');
            assert.equal(updatedUser?.withdrawableBalance.toNumber(), 0, 'Deposit & bonus must not become withdrawable');

            const updatedReq = await prisma.transactionRequest.findUnique({ where: { id: req.id } });
            assert.equal(updatedReq?.status, 'APPROVED');
            assert.equal(updatedReq?.bonusAwarded.toNumber(), 100);

            // Second approval attempt is safely rejected
            const res2 = await approveDepositRequest({
                requestId: req.id,
                actorName: 'Super Admin',
                actorAdminId: null,
                collectAdminId: null
            });
            assert.equal(res2.approved, false);
            assert.equal(res2.alreadyProcessed, true);
        } finally {
            if (reqId !== null) {
                await prisma.transactionRequest.deleteMany({ where: { id: reqId } });
            }
            await prisma.user.deleteMany({ where: { id: testUserId } });
            setDepositBonusConfig(initialDepositConfig.enabled, initialDepositConfig.tiers);
        }
    });

    await t.test('3. Scheduled stake-join event bonus awards once per campaign even after leave and rejoin', async () => {
        const testUserId = 999888777555n;
        let activeCampaignId: number | null = null;
        let futureCampaignId: number | null = null;
        let stake20CampaignId: number | null = null;

        try {
            await prisma.user.deleteMany({ where: { id: testUserId } });
            await prisma.user.create({
                data: {
                    id: testUserId,
                    firstName: 'TestEventJoin',
                    balance: 0,
                    bonus: 0,
                    withdrawableBalance: 0
                }
            });

            const now = new Date();
            const activeCamp = await prisma.promoCampaign.create({
                data: {
                    title: 'Test Monday Event',
                    bonusAmount: 50,
                    startsAt: new Date(now.getTime() - 10 * 60 * 1000),
                    endsAt: new Date(now.getTime() + 20 * 60 * 1000),
                    stakeFilter: null,
                    isActive: true
                }
            });
            activeCampaignId = activeCamp.id;

            const futureCamp = await prisma.promoCampaign.create({
                data: {
                    title: 'Future Event',
                    bonusAmount: 75,
                    startsAt: new Date(now.getTime() + 60 * 60 * 1000),
                    endsAt: new Date(now.getTime() + 120 * 60 * 1000),
                    stakeFilter: null,
                    isActive: true
                }
            });
            futureCampaignId = futureCamp.id;

            const stake20Camp = await prisma.promoCampaign.create({
                data: {
                    title: '20 Birr Only Event',
                    bonusAmount: 30,
                    startsAt: new Date(now.getTime() - 5 * 60 * 1000),
                    endsAt: new Date(now.getTime() + 25 * 60 * 1000),
                    stakeFilter: 20,
                    isActive: true
                }
            });
            stake20CampaignId = stake20Camp.id;

            // Virtual bots never claim
            const botClaim = await claimActiveStakePromoBonus(-55523n, 10, now);
            assert.equal(botClaim.awarded, 0);

            // Player selects 10 Birr stake -> gets 50 from activeCamp (not 75 future, not 30 stake-20)
            const firstClaim = await claimActiveStakePromoBonus(testUserId, 10, now);
            assert.equal(firstClaim.awarded, 50);

            let u = await prisma.user.findUnique({ where: { id: testUserId } });
            assert.equal(u?.bonus.toNumber(), 50);

            // Re-opening boards.html / re-claiming gives 0
            const duplicateClaim = await claimActiveStakePromoBonus(testUserId, 10, now);
            assert.equal(duplicateClaim.awarded, 0);

            // Joining lobby deducts 10 Birr from bonus (50 -> 40), leaves -> restores 10 (40 -> 50), rejoins -> deducts 10 (50 -> 40), NO extra 50!
            const mockBot: any = { api: { sendMessage: async () => ({ message_id: 1 }) } };
            const gm = new GameManager(mockBot, undefined, 10, 99);

            const join1 = await gm.selectBoards(testUserId, [1], 10);
            assert.equal(join1.success, true);
            assert.equal(join1.eventBonusAwarded, undefined);
            u = await prisma.user.findUnique({ where: { id: testUserId } });
            assert.equal(u?.bonus.toNumber(), 40);

            const leave1 = await gm.selectBoards(testUserId, [], 10);
            assert.equal(leave1.success, true);
            u = await prisma.user.findUnique({ where: { id: testUserId } });
            assert.equal(u?.bonus.toNumber(), 50);

            const rejoin = await gm.selectBoards(testUserId, [2], 10);
            assert.equal(rejoin.success, true);
            assert.equal(rejoin.eventBonusAwarded, undefined);
            u = await prisma.user.findUnique({ where: { id: testUserId } });
            assert.equal(u?.bonus.toNumber(), 40, 'Leaving and rejoining must NOT grant another 50 Birr bonus');
            assert.equal(u?.balance.toNumber(), 0);

            // Clean up lobby timer cleanly
            await gm.selectBoards(testUserId, [], 10);
            if ((gm as any).lobbyInterval) {
                clearInterval((gm as any).lobbyInterval);
                (gm as any).lobbyInterval = null;
            }
            if ((gm as any).lobbyResetTimeout) {
                clearTimeout((gm as any).lobbyResetTimeout);
                (gm as any).lobbyResetTimeout = null;
            }
        } finally {
            for (const cid of [activeCampaignId, futureCampaignId, stake20CampaignId]) {
                if (cid !== null) {
                    await prisma.promoBonusClaim.deleteMany({ where: { campaignId: cid } });
                    await prisma.promoCampaign.deleteMany({ where: { id: cid } });
                }
            }
            await prisma.user.deleteMany({ where: { id: testUserId } });
        }
    });

    await t.test('4. Frontend admin & player pages wire new bonus controls with valid JS syntax', () => {
        const appJsPath = path.join(process.cwd(), 'src/public/app.js');
        execSync(`node -c "${appJsPath}"`);

        const adminHtml = fs.readFileSync(path.join(process.cwd(), 'src/public/admin.html'), 'utf8');
        const boardsHtml = fs.readFileSync(path.join(process.cwd(), 'src/public/boards.html'), 'utf8');
        const depositHtml = fs.readFileSync(path.join(process.cwd(), 'src/public/deposit.html'), 'utf8');

        assert.ok(adminHtml.includes('saveDepositBonusTiers()'));
        assert.ok(adminHtml.includes('createPromoCampaign()'));
        assert.ok(adminHtml.includes('datetime-local'));
        assert.ok(boardsHtml.includes('/api/promo/claim'));
        assert.ok(depositHtml.includes('/deposit-bonus-tiers'));
    });

    await t.test('5. Already-joined player receives event bonus once on startGame() when campaign starts and never twice on rejoin', async () => {
        const testUserId = 99988877702n;
        let campId: number | null = null;
        const sentMessages: string[] = [];

        try {
            await prisma.user.upsert({
                where: { id: testUserId },
                update: { balance: 100, bonus: 0, banned: false },
                create: { id: testUserId, firstName: 'EarlyJoiner', balance: 100, bonus: 0, withdrawableBalance: 0 }
            });

            const mockBot = {
                api: {
                    sendMessage: async (_id: number, text: string) => {
                        sentMessages.push(text);
                    },
                    editMessageText: async () => {}
                }
            } as any;

            const gm = new GameManager(mockBot, undefined, 10, 98);
            const joinRes = await gm.selectBoards(testUserId, [3], 10);
            assert.equal(joinRes.success, true);
            assert.equal(joinRes.eventBonusAwarded, undefined);

            // Now activate a Happy Hour campaign while the player is already in the room
            const now = new Date();
            const camp = await prisma.promoCampaign.create({
                data: {
                    title: 'Mid-Wait Happy Hour',
                    bonusAmount: 30,
                    startsAt: new Date(now.getTime() - 1000),
                    endsAt: new Date(now.getTime() + 60 * 60 * 1000),
                    stakeFilter: 10,
                    isActive: true
                }
            });
            campId = camp.id;

            await gm.startGame();
            // Allow non-blocking awardActivePlayersPromoBonus to settle
            await new Promise(r => setTimeout(r, 150));

            let u = await prisma.user.findUnique({ where: { id: testUserId } });
            assert.equal(u?.bonus.toNumber(), 30, 'Player already in room must receive 30 Birr bonus when event starts');
            assert.equal(sentMessages.length, 1, 'Telegram notification must be sent');

            // End game, leave, and rejoin — must NOT receive the bonus again
            await gm.endGame(null);
            await new Promise(r => setTimeout(r, 100));
            const rejoin = await gm.selectBoards(testUserId, [4], 10);
            assert.equal(rejoin.eventBonusAwarded, undefined);

            u = await prisma.user.findUnique({ where: { id: testUserId } });
            assert.equal(u?.bonus.toNumber(), 20, 'Rejoining must deduct 10B fee from the 30B bonus and NOT grant the same campaign bonus twice');

            // Clean up timers
            await gm.selectBoards(testUserId, [], 10);
            for (const timerKey of ['lobbyInterval', 'lobbyResetTimeout', 'startTimeout', 'gameLoopTimeout', 'gameLoopInterval', 'resolutionTimeout']) {
                if ((gm as any)[timerKey]) {
                    clearTimeout((gm as any)[timerKey]);
                    clearInterval((gm as any)[timerKey]);
                    (gm as any)[timerKey] = null;
                }
            }
        } finally {
            if (campId !== null) {
                await prisma.promoBonusClaim.deleteMany({ where: { campaignId: campId } });
                await prisma.promoCampaign.deleteMany({ where: { id: campId } });
            }
            await prisma.user.deleteMany({ where: { id: testUserId } });
        }
    });
});
