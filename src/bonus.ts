import { prisma } from './db';
import {
    getNewUserBonus as getNewUserBonusSetting,
    getReferralBonus as getReferralBonusSetting,
    setBonusSettings as setBonusSettingsHelper,
    getDepositBonusConfig
} from './settings';

export interface DeductResult {
    success: boolean;
    bonusUsed: number;
    withdrawableUsed: number;
}

export let NEW_USER_BONUS = 10;
export let REFERRAL_BONUS = 5;

export function getNewUserBonus(): number {
    return getNewUserBonusSetting();
}

export function getReferralBonus(): number {
    return getReferralBonusSetting();
}

export function setBonusSettings(newUserBonus: number, referralBonus: number): { newUserBonus: number; referralBonus: number } {
    const res = setBonusSettingsHelper(newUserBonus, referralBonus);
    NEW_USER_BONUS = res.newUserBonus;
    REFERRAL_BONUS = res.referralBonus;
    return res;
}

/**
 * Computes fixed-amount deposit bonus from configured tiers.
 * Picks the highest tier with minAmount <= depositAmount (never percentage-based).
 */
export function calculateDepositBonus(depositAmount: number): number {
    if (!depositAmount || isNaN(depositAmount) || depositAmount <= 0) return 0;
    const { enabled, tiers } = getDepositBonusConfig();
    if (!enabled || !tiers.length) return 0;

    const sortedDesc = [...tiers].sort((a, b) => b.minAmount - a.minAmount);
    for (const tier of sortedDesc) {
        if (depositAmount >= tier.minAmount && tier.bonusAmount > 0) {
            return tier.bonusAmount;
        }
    }
    return 0;
}

export interface ApproveDepositParams {
    requestId: number;
    actorName: string;
    actorAdminId: number | null;
    collectAdminId: number | null;
    actionTime?: Date;
}

export interface ApproveDepositResult {
    approved: boolean;
    alreadyProcessed?: boolean;
    amount: number;
    bonusAwarded: number;
    userId: bigint;
}

/**
 * Atomically approves a PENDING deposit request, credits real cash to User.balance,
 * credits any matching fixed deposit-tier bonus to User.bonus, and updates collectedDeposits.
 */
export async function approveDepositRequest(params: ApproveDepositParams): Promise<ApproveDepositResult> {
    const { requestId, actorName, actorAdminId, collectAdminId, actionTime = new Date() } = params;

    return prisma.$transaction(async (tx) => {
        const req = await tx.transactionRequest.findUnique({ where: { id: requestId } });
        if (!req || req.type !== 'deposit') {
            throw new Error('REQUEST_NOT_FOUND');
        }
        if (req.status !== 'PENDING') {
            return {
                approved: false,
                alreadyProcessed: true,
                amount: req.amount.toNumber(),
                bonusAwarded: 0,
                userId: req.userId
            };
        }

        const amountNum = req.amount.toNumber();
        const bonusAwarded = calculateDepositBonus(amountNum);

        const updated = await tx.transactionRequest.updateMany({
            where: { id: requestId, status: 'PENDING' },
            data: {
                status: 'APPROVED',
                processedByName: actorName,
                processedByAdminId: actorAdminId,
                actionAt: actionTime,
                bonusAwarded
            }
        });
        if (updated.count === 0) {
            return {
                approved: false,
                alreadyProcessed: true,
                amount: amountNum,
                bonusAwarded: 0,
                userId: req.userId
            };
        }

        await tx.user.update({
            where: { id: req.userId },
            data: {
                balance: { increment: req.amount },
                ...(bonusAwarded > 0 ? { bonus: { increment: bonusAwarded } } : {})
            }
        });

        if (collectAdminId) {
            await tx.adminProfile.update({
                where: { id: collectAdminId },
                data: { collectedDeposits: { increment: req.amount } }
            });
        }

        return {
            approved: true,
            amount: amountNum,
            bonusAwarded,
            userId: req.userId
        };
    });
}

/**
 * Claims any currently active scheduled stake-join promo bonus for a real player.
 * Protected by PromoBonusClaim(@@unique([campaignId, userId])) so leaving and re-joining
 * never awards a campaign bonus more than once.
 */
export async function claimActiveStakePromoBonus(
    userId: bigint,
    stakeFee?: number,
    now: Date = new Date()
): Promise<{ awarded: number; campaignTitle?: string }> {
    // Virtual bots use negative IDs and must never claim promo bonuses
    if (!userId || userId <= 0n) return { awarded: 0 };

    const activeCampaigns = await prisma.promoCampaign.findMany({
        where: {
            isActive: true,
            startsAt: { lte: now },
            endsAt: { gte: now },
            OR: [
                { stakeFilter: null },
                ...(stakeFee !== undefined ? [{ stakeFilter: stakeFee }] : [])
            ]
        },
        orderBy: { id: 'asc' }
    });

    if (activeCampaigns.length === 0) return { awarded: 0 };

    let totalAwarded = 0;
    const titles: string[] = [];

    for (const campaign of activeCampaigns) {
        const bonusNum = campaign.bonusAmount ? campaign.bonusAmount.toNumber() : 0;
        if (bonusNum <= 0) continue;

        const existing = await prisma.promoBonusClaim.findUnique({
            where: {
                campaignId_userId: {
                    campaignId: campaign.id,
                    userId
                }
            }
        });
        if (existing) continue;

        try {
            const claimed = await prisma.$transaction(async (tx) => {
                const user = await tx.user.findUnique({
                    where: { id: userId },
                    select: { id: true, banned: true }
                });
                if (!user || user.banned) return false;

                await tx.promoBonusClaim.create({
                    data: {
                        campaignId: campaign.id,
                        userId,
                        amount: bonusNum
                    }
                });

                await tx.user.update({
                    where: { id: userId },
                    data: { bonus: { increment: bonusNum } }
                });
                return true;
            });

            if (claimed) {
                totalAwarded += bonusNum;
                titles.push(campaign.title);
            }
        } catch (err: any) {
            // P2002 = unique constraint violation (concurrent double-tap or rejoin) -> ignore safely
            if (err?.code !== 'P2002') {
                console.error(`[PromoBonus] Claim error for campaign #${campaign.id} user ${userId}:`, err);
            }
        }
    }

    return totalAwarded > 0
        ? { awarded: totalAwarded, campaignTitle: titles.join(', ') }
        : { awarded: 0 };
}

/**
 * Formats the Telegram notification sent to a player when a scheduled event bonus is awarded.
 */
export function formatEventBonusTelegramMessage(awarded: number, campaignTitle?: string | null): string {
    const safeTitle = campaignTitle ? campaignTitle.replace(/([*_`\[])/g, '\\$1') : '';
    const label = safeTitle ? ` (${safeTitle})` : '';
    return `🎁 *Event Bonus${label}:* +${awarded} Birr added to your bonus balance!`;
}

// Deducts an entry fee preferring the user's bonus first, then their balance.
// New users get a welcome bonus which is consumed on their first paid game,
// after which normal balance is used. Demo (fee <= 0) is always free.
export async function deductFee(userId: bigint, fee: number): Promise<DeductResult> {
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return { success: false, bonusUsed: 0, withdrawableUsed: 0 };

    if (fee <= 0) return { success: true, bonusUsed: 0, withdrawableUsed: 0 };

    const bonus = user.bonus.toNumber();
    const balance = user.balance.toNumber();
    if (balance + bonus < fee) return { success: false, bonusUsed: 0, withdrawableUsed: 0 };

    const bonusUsed = Math.min(bonus, fee);
    const fromBalance = fee - bonusUsed;

    const currentWithdrawable = user.withdrawableBalance ? user.withdrawableBalance.toNumber() : 0;
    const newBalance = Math.max(0, balance - fromBalance);
    const newWithdrawable = Math.max(0, Math.min(newBalance, currentWithdrawable));
    const withdrawableUsed = Math.max(0, currentWithdrawable - newWithdrawable);

    await prisma.user.update({
        where: { id: userId },
        data: {
            balance: { decrement: fromBalance },
            bonus: { decrement: bonusUsed },
            withdrawableBalance: { set: newWithdrawable }
        }
    });

    return { success: true, bonusUsed, withdrawableUsed };
}
