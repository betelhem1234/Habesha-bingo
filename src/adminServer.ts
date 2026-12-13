import fs from 'fs';
import path from 'path';
import express from 'express';
import compression from 'compression';
import cors from 'cors';
import multer from 'multer';
import { Bot, InputFile, InlineKeyboard } from 'grammy';
import { prisma, getBalancedActiveAdminId } from './db';
import { UPLOADS_DIR, proofPath, proofUrl } from './uploads';
import { GameRooms } from './game/GameRooms';
import { config, formatEthioTime } from './config';
import {
    isValidAdminToken,
    generateAdminToken,
    revokeAdminToken,
    verifyMasterPassword,
    createPendingLogin,
    getPendingLogin,
    approvePendingLogin,
    rejectPendingLogin
} from './auth';
import { threatDetector } from './security/threatDetector';
import { honeypotMiddleware } from './security/honeypot';
import { adminLoginLimiter, financialLimiter, generalApiLimiter } from './rateLimiter';
import { requirePlayerOwnership, authenticateCaller } from './playerAuth';
import { monitorEventLoopDelay } from 'perf_hooks';
import { getNewUserBonus, getReferralBonus, setBonusSettings, approveDepositRequest, claimActiveStakePromoBonus, formatEventBonusTelegramMessage } from './bonus';
import { syncTelegramRequestNotification } from './bot';
import { generateDatabaseBackup, getLatestBackupInfo } from './dbBackup';
import { getBoardShuffleSeed, reshuffleBoards, setAutoReshuffleSetting, getBoardShuffleStatus, getDepositBonusConfig, setDepositBonusConfig, WINNER_SELECTION_MODES } from './settings';

const loopDelayHistogram = monitorEventLoopDelay({ resolution: 20 });
loopDelayHistogram.enable();

const upload = multer({
    storage: multer.diskStorage({
        destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
        filename: (_req, file, cb) => {
            const safe = file.originalname.toLowerCase().replace(/[^a-z0-9.\-_]/g, '_');
            cb(null, `dep-${Date.now()}-${Math.round(Math.random() * 1e6)}-${safe}`);
        }
    }),
    limits: { fileSize: 10 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        const allowedExts = ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.pdf'];
        const allowedMimes = /^image\/(jpeg|jpg|png|webp|gif)$/.test(file.mimetype) || file.mimetype === 'application/pdf';
        if (allowedExts.includes(ext) && allowedMimes) cb(null, true);
        else cb(new Error('Only valid image (JPG, PNG, WEBP, GIF) or PDF files are allowed.') as any, false);
    }
});

export function startAdminServer(gameRooms: GameRooms, bot: Bot) {
    const app = express();

    // Enable gzip/deflate compression for responses, strictly excluding SSE streams
    app.use(compression({
        threshold: 1024,
        filter: (req, res) => {
            const accept = req.headers.accept || '';
            const path = req.path || '';
            if (accept.includes('text/event-stream') || path.includes('/game-stream') || path.includes('/events')) {
                return false;
            }
            return compression.filter(req, res);
        }
    }));

    // 1. Health & monitoring endpoint
    app.get('/healthz', (_req, res) => res.status(200).send('OK'));
    app.get('/api/health', async (_req, res) => {
        const mem = process.memoryUsage();
        let dbStatus = 'ok';
        try {
            await prisma.$queryRaw`SELECT 1`;
        } catch (e: any) {
            dbStatus = 'error: ' + (e?.message || 'connection failed');
        }

        const roomsInfo = gameRooms.roomsList().map(gm => ({
            room: gm.room,
            fee: gm.fee,
            state: gm.state,
            players: gm.players.length,
            boards: gm.getTotalBoards(),
            sseClients: gm.sseClients.size
        }));

        const totalSseClients = roomsInfo.reduce((sum, r) => sum + r.sseClients, 0);

        const lagMeanMs = Number((loopDelayHistogram.mean / 1e6).toFixed(2));
        const lagP99Ms = Number((loopDelayHistogram.percentile(99) / 1e6).toFixed(2));

        const isHealthy = dbStatus === 'ok' && lagP99Ms < 1000;

        res.status(isHealthy ? 200 : 503).json({
            status: isHealthy ? 'healthy' : 'degraded',
            uptimeSeconds: Math.floor(process.uptime()),
            timestamp: new Date().toISOString(),
            memory: {
                heapUsedMB: Number((mem.heapUsed / 1024 / 1024).toFixed(2)),
                heapTotalMB: Number((mem.heapTotal / 1024 / 1024).toFixed(2)),
                rssMB: Number((mem.rss / 1024 / 1024).toFixed(2))
            },
            eventLoopLagMs: {
                mean: lagMeanMs,
                p99: lagP99Ms
            },
            database: dbStatus,
            totalSseClients,
            rooms: roomsInfo
        });
    });

    // 2. Connect bot to ThreatDetector for real-time Telegram alerts
    if (bot) {
        threatDetector.setBot(bot);
    }

    // 3. Security Fortress Middlewares (Top of pipeline for all routes)
    app.use(threatDetector.ipJailMiddleware);
    app.use(honeypotMiddleware);

    app.use(cors());
    app.use(express.json());

    app.use('/api', generalApiLimiter);

    async function notifyAdminNewRequest(id: number, type: string, amount: number, userId: bigint, proof?: string | null, accountText?: string, accountId?: number | null) {
        try {
            const u = await prisma.user.findUnique({ where: { id: userId } });
            const icon = type === 'deposit' ? '💳 DEPOSIT' : '⬆️ WITHDRAW';
            const safeFirstName = String(u?.firstName || 'Player').replace(/[*_`[\]]/g, '');
            const userHandle = u?.username ? `@\`${u.username}\`` : `ID: \`${userId}\``;
            const text =
                `🔔 New **${icon}** request **#${id}**\n\n` +
                `👤 ${safeFirstName} (${userHandle})\n` +
                `💰 Amount: *${amount} Birr*\n` +
                (accountText ? `🏦 ${type === 'withdraw' ? 'Send to' : 'Paid to'}: *${accountText}*\n` : '') +
                `\nTap below to approve or reject:`;

            const replyMarkup = new InlineKeyboard()
                .text('✅ Approve', `req_approve_${id}`)
                .text('❌ Reject', `req_reject_${id}`);

            let targetAdminChatId: number | null = null;
            let targetAdminProf: any = null;
            if (type === 'withdraw') {
                const dutyWithdrawalAdmin = await prisma.adminProfile.findFirst({
                    where: { isWithdrawalAdmin: true, isActive: true }
                });
                if (dutyWithdrawalAdmin?.userId) {
                    targetAdminChatId = Number(dutyWithdrawalAdmin.userId);
                }
            } else {
                if (accountId) {
                    const acct = await prisma.paymentAccount.findUnique({
                        where: { id: accountId },
                        include: { admin: true }
                    });
                    if (acct?.admin?.userId && acct.admin.isActive) {
                        targetAdminChatId = Number(acct.admin.userId);
                        targetAdminProf = acct.admin;
                    }
                }
                if (!targetAdminChatId && u?.assignedAdminId) {
                    const adminProf = await prisma.adminProfile.findUnique({
                        where: { id: u.assignedAdminId }
                    });
                    if (adminProf?.userId && adminProf.isActive) {
                        targetAdminChatId = Number(adminProf.userId);
                        targetAdminProf = adminProf;
                    }
                }
            }

            const masterChatId = Number(config.ADMIN_USER_ID);
            const targetChatIds = new Set<number>();
            if (!isNaN(masterChatId) && masterChatId > 0) targetChatIds.add(masterChatId);
            if (targetAdminChatId && !isNaN(targetAdminChatId) && targetAdminChatId > 0) targetChatIds.add(targetAdminChatId);

            const url = proof ? proofUrl(proof) : null;
            const sentNotifications: Array<{ c: number; m: number; p: number; t?: string }> = [];

            for (const chatId of targetChatIds) {
                try {
                    let msgText = text;
                    if (chatId === targetAdminChatId && targetAdminProf && type === 'deposit') {
                        const cur = targetAdminProf.collectedDeposits ? Number(targetAdminProf.collectedDeposits) : 0;
                        const lim = targetAdminProf.depositLimit ? Number(targetAdminProf.depositLimit) : 3000;
                        if (cur >= lim) {
                            msgText += `\n\n⚠️ *APPROVAL PAUSED:* You have approved ${cur.toFixed(0)}/${lim.toFixed(0)} Birr (Limit Reached). Remit collected funds to Super Admin to enable approval.`;
                        }
                    }

                    if (type === 'deposit' && proof) {
                        try {
                            const file = fs.readFileSync(proofPath(proof));
                            const sent = await bot.api.sendPhoto(chatId, new InputFile(file), {
                                caption: msgText,
                                parse_mode: 'Markdown',
                                reply_markup: replyMarkup
                            });
                            sentNotifications.push({ c: chatId, m: sent.message_id, p: 1, t: msgText });
                            continue;
                        } catch (e) {
                            console.error(`sendProofPhoto to ${chatId} failed:`, e);
                        }
                    }
                    const sent = await bot.api.sendMessage(
                        chatId,
                        proof && type === 'deposit' ? `${msgText}\n📎 Proof: ${url}` : msgText,
                        { parse_mode: 'Markdown', reply_markup: replyMarkup }
                    );
                    sentNotifications.push({ c: chatId, m: sent.message_id, p: 0, t: msgText });
                } catch (sendErr) {
                    console.error(`notifyAdminNewRequest delivery to ${chatId} failed:`, sendErr);
                }
            }

            if (sentNotifications.length > 0) {
                await prisma.transactionRequest.update({
                    where: { id },
                    data: { tgNotifications: JSON.stringify(sentNotifications) }
                }).catch(err => console.error('Failed to save tgNotifications:', err));
            }
        } catch (e) { console.error('notifyAdminNewRequest failed', e); }
    }

    // Skip ngrok's browser warning page for all requests
    app.use((req, res, next) => {
        res.setHeader('ngrok-skip-browser-warning', '1');
        next();
    });
    app.use((req, res, next) => {
        res.setHeader('ngrok-skip-browser-warning', '1');
        next();
    });
    
    // Serve static files from public directory with optimized caching
    app.use(express.static(path.join(__dirname, 'public'), {
        etag: true,
        lastModified: true,
        setHeaders: (res, filePath) => {
            if (filePath.endsWith('.html')) {
                // HTML files revalidate with ETag to ensure latest updates without downloading full payload when unchanged
                res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
            } else if (filePath.endsWith('.js') || filePath.endsWith('.css')) {
                // Scripts and stylesheets cached for 1 hour with revalidation
                res.setHeader('Cache-Control', 'public, max-age=3600, must-revalidate');
            } else if (/\.(png|jpe?g|webp|svg|ico|mp3|wav|ogg|woff2?|ttf)$/i.test(filePath)) {
                // Media and audio assets cached aggressively for 30 days immutable to preserve Render free-tier bandwidth
                res.setHeader('Cache-Control', 'public, max-age=2592000, immutable');
            } else {
                res.setHeader('Cache-Control', 'public, max-age=86400');
            }
        }
    }));

    // Serve uploaded deposit proofs with long-term immutable caching
    app.use('/uploads', express.static(UPLOADS_DIR, {
        setHeaders: (res) => {
            res.setHeader('Cache-Control', 'public, max-age=86400, immutable');
        }
    }));

    
    // Admin Auth Middleware
    function adminAuthMiddleware(req: express.Request, res: express.Response, next: express.NextFunction) {
        const authHeader = req.headers['authorization'];
        const bearerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
        const queryToken = typeof req.query.token === 'string' ? req.query.token : (typeof req.query.adminToken === 'string' ? req.query.adminToken : null);
        const customToken = req.headers['x-admin-token'] as string | undefined;

        const token = bearerToken || queryToken || customToken;

        if (isValidAdminToken(token)) {
            return next();
        }

        return res.status(401).json({
            success: false,
            error: 'Unauthorized: Admin authentication required',
            loginRequired: true
        });
    }

    // Admin Auth Endpoints
    app.post('/api/admin/login', adminLoginLimiter, async (req, res) => {
        const ip = threatDetector.extractClientIp(req);
        const userAgent = (req.headers['user-agent'] || 'Unknown').slice(0, 100);
        const { password, require2fa } = req.body || {};

        if (!password || !verifyMasterPassword(password)) {
            threatDetector.recordThreat({
                ip,
                type: 'ADMIN_BRUTE_FORCE',
                points: 35, // 3 failed attempts = 105 points -> Auto-jail!
                details: `Failed admin login attempt (UA: ${userAgent})`,
                path: '/api/admin/login'
            });
            return res.status(401).json({ success: false, msg: 'Invalid admin password.' });
        }

        // If 2FA is required (via body flag or ADMIN_REQUIRE_2FA=true)
        const is2FaEnforced = require2fa === true || process.env.ADMIN_REQUIRE_2FA === 'true';
        if (is2FaEnforced && bot && config.ADMIN_USER_ID) {
            const pending = createPendingLogin(ip, userAgent);
            const promptText =
                `🔐 *Admin Login Approval Requested*\n\n` +
                `📍 *IP:* \`${ip}\`\n` +
                `🖥 *Device:* ${userAgent}\n` +
                `⏰ *Time:* ${formatEthioTime()}\n\n` +
                `Did you attempt to log in to the admin dashboard?`;

            const kb = new InlineKeyboard()
                .text('✅ Approve Login', `2fa_approve_${pending.id}`)
                .text('❌ Reject', `2fa_reject_${pending.id}`);

            try {
                await bot.api.sendMessage(Number(config.ADMIN_USER_ID), promptText, {
                    parse_mode: 'Markdown',
                    reply_markup: kb
                });
            } catch (err: any) {
                console.error('[Admin] Failed to send 2FA prompt to Telegram:', err?.message);
            }

            return res.json({
                success: true,
                pending2fa: true,
                loginId: pending.id,
                msg: '2FA approval requested. Please tap Approve on your Telegram.'
            });
        }

        // Direct login with sliding session
        const token = generateAdminToken(ip, userAgent);

        // Notify admin via Telegram of successful login
        if (bot && config.ADMIN_USER_ID) {
            try {
                bot.api.sendMessage(Number(config.ADMIN_USER_ID),
                    `ℹ️ *Admin Dashboard Unlocked*\n` +
                    `📍 *IP:* \`${ip}\`\n` +
                    `⏰ *Time:* ${formatEthioTime()}`,
                    { parse_mode: 'Markdown' }
                ).catch(() => {});
            } catch {}
        }

        res.json({ success: true, token, msg: 'Login successful.' });
    });

    app.get('/api/admin/login-status/:id', (req, res) => {
        const { id } = req.params;
        const pending = getPendingLogin(id);
        if (!pending) {
            return res.status(404).json({ success: false, msg: 'Login request expired or not found.' });
        }
        res.json({
            success: true,
            status: pending.status,
            token: pending.token || null
        });
    });

    app.get('/api/admin/verify', (req, res) => {
        const authHeader = req.headers['authorization'];
        const bearerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
        const queryToken = typeof req.query.token === 'string' ? req.query.token : null;
        const token = bearerToken || queryToken || (req.headers['x-admin-token'] as string);

        if (isValidAdminToken(token)) {
            return res.json({ success: true, authenticated: true });
        }
        return res.status(401).json({ success: false, authenticated: false });
    });

    app.post('/api/admin/logout', (req, res) => {
        const authHeader = req.headers['authorization'];
        const bearerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
        const token = bearerToken || (req.headers['x-admin-token'] as string);
        if (token) revokeAdminToken(token);
        res.json({ success: true, msg: 'Logged out successfully.' });
    });

    // Security Management API
    app.get('/api/admin/security/stats', adminAuthMiddleware, (_req, res) => {
        res.json({
            success: true,
            stats: threatDetector.getStats()
        });
    });

    app.post('/api/admin/security/unban', adminAuthMiddleware, (req, res) => {
        const { ip } = req.body || {};
        if (!ip || typeof ip !== 'string') {
            return res.status(400).json({ success: false, msg: 'Valid IP is required' });
        }
        const removed = threatDetector.unbanIp(ip);
        res.json({ success: true, unbanned: removed, ip });
    });

    app.post('/api/admin/security/ban', adminAuthMiddleware, (req, res) => {
        const { ip, reason = 'Manual admin ban', durationMinutes = 120 } = req.body || {};
        if (!ip || typeof ip !== 'string') {
            return res.status(400).json({ success: false, msg: 'Valid IP is required' });
        }
        threatDetector.jailIp(ip, reason, durationMinutes * 60 * 1000);
        res.json({ success: true, banned: true, ip, durationMinutes });
    });

    // Admin stats (Protected - optimized with native DB sum aggregation to preserve bandwidth)
    app.get('/api/stats', adminAuthMiddleware, async (req, res) => {
        const [usersCount, balanceAgg] = await Promise.all([
            prisma.user.count(),
            prisma.user.aggregate({ _sum: { balance: true } })
        ]);
        const totalBalance = balanceAgg._sum.balance ? balanceAgg._sum.balance.toNumber() : 0;
        const admin = gameRooms.getAdminStats();
        
        res.json({
            users: usersCount,
            balance: totalBalance,
            activePlayers: admin.activePlayers,
            gameState: admin.gameState,
            pot: admin.pot,
            drawnCount: admin.drawnCount,
            rooms: admin.rooms
        });
    });

    // Detailed Active Players list across all rooms (Protected)
    app.get('/api/admin/active-players', adminAuthMiddleware, async (_req, res) => {
        try {
            const rawList = gameRooms.getActivePlayersDetails();
            if (rawList.length === 0) {
                return res.json({ total: 0, players: [] });
            }
            const userIds = Array.from(new Set(rawList.map(r => BigInt(r.player.userId))));
            const dbUsers = await prisma.user.findMany({
                where: { id: { in: userIds } },
                select: { id: true, firstName: true, username: true, phone: true, balance: true, bonus: true }
            });
            const userMap = new Map(dbUsers.map(u => [u.id.toString(), u]));

            const enriched = rawList.map(item => {
                const dbU = userMap.get(item.player.userId);
                const idleSecs = Math.max(0, Math.floor((Date.now() - item.player.lastSeen) / 1000));
                return {
                    ...item,
                    player: {
                        ...item.player,
                        firstName: dbU?.firstName || item.player.firstName || 'Player',
                        username: dbU?.username || item.player.username || null,
                        phone: dbU?.phone || null,
                        balance: dbU ? dbU.balance.toNumber() : 0,
                        bonus: dbU ? dbU.bonus.toNumber() : 0,
                        idleSeconds: idleSecs,
                        isBot: !!item.player.isBot
                    }
                };
            });

            res.json({ total: enriched.length, players: enriched });
        } catch (e: any) {
            console.error('Fetch active players error:', e);
            res.status(500).json({ error: e?.message || 'Failed to fetch active players' });
        }
    });

    // Kick/evict a player from a room lobby (Protected)
    app.post('/api/admin/kick-player', adminAuthMiddleware, async (req, res) => {
        try {
            const { userId, fee, room } = req.body;
            if (!userId) {
                return res.status(400).json({ success: false, msg: 'userId is required' });
            }
            const gm = gameRooms.findPlayer(BigInt(userId)) || gameRooms.getRoom(Number(fee || 10), Number(room || 1));
            const result = await gm.leaveGame(BigInt(userId));
            res.json(result);
        } catch (e: any) {
            console.error('Kick player error:', e);
            res.status(500).json({ success: false, msg: e?.message || 'Failed to kick player' });
        }
    });
    
    // Users management list (Protected)
    const handleGetUsers = async (req: any, res: any) => {
        try {
            const search = req.query.search ? String(req.query.search).trim() : '';
            const where: any = {};
            if (search) {
                const numericId = /^\d+$/.test(search) ? BigInt(search) : null;
                where.OR = [
                    { username: { contains: search, mode: 'insensitive' } },
                    { firstName: { contains: search, mode: 'insensitive' } },
                    { phone: { contains: search } }
                ];
                if (numericId !== null) {
                    where.OR.push({ id: numericId });
                }
            }

            // Compact mode for user pickers (e.g. Add Administrator dropdown)
            if (req.query.compact === '1') {
                const compactUsers = await prisma.user.findMany({
                    where,
                    select: {
                        id: true,
                        firstName: true,
                        lastName: true,
                        username: true,
                        phone: true
                    },
                    orderBy: [{ firstName: 'asc' }, { id: 'asc' }]
                });
                return res.json(compactUsers.map(u => ({
                    id: u.id.toString(),
                    username: u.username,
                    firstName: u.firstName,
                    lastName: u.lastName,
                    phone: u.phone
                })));
            }

            const isPaginated = req.query.paginated === '1' || req.query.page !== undefined;
            const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
            const defaultLimit = 100;
            const parsedLimit = parseInt(req.query.limit as string, 10) || defaultLimit;
            const limit = Math.max(1, Math.min(500, parsedLimit));
            const skip = (page - 1) * limit;

            const [totalCount, filteredCount, users] = await Promise.all([
                prisma.user.count(),
                prisma.user.count({ where }),
                prisma.user.findMany({
                    where,
                    orderBy: { balance: 'desc' },
                    skip: isPaginated ? skip : 0,
                    take: isPaginated ? limit : undefined,
                    include: { _count: { select: { referrals: true } } }
                })
            ]);
            
            const safeUsers = users.map(u => ({
                id: u.id.toString(),
                username: u.username,
                firstName: u.firstName,
                lastName: u.lastName,
                phone: u.phone,
                balance: u.balance.toNumber(),
                withdrawableBalance: u.withdrawableBalance ? u.withdrawableBalance.toNumber() : 0,
                bonus: u.bonus.toNumber(),
                banned: u.banned,
                gamesPlayed: u.gamesPlayed,
                wins: u.wins,
                referrals: u._count.referrals,
                createdAt: u.createdAt
            }));

            res.setHeader('X-Total-Count', String(totalCount));
            res.setHeader('X-Filtered-Count', String(filteredCount));

            if (isPaginated) {
                return res.json({
                    users: safeUsers,
                    totalCount,
                    filteredCount,
                    page,
                    limit,
                    totalPages: Math.max(1, Math.ceil(filteredCount / limit))
                });
            }
            
            res.json(safeUsers);
        } catch (e: any) {
            console.error('Fetch users error:', e);
            res.status(500).json({ error: 'Failed to fetch users' });
        }
    };
    app.get('/api/users', adminAuthMiddleware, handleGetUsers);
    app.get('/api/admin/users', adminAuthMiddleware, handleGetUsers);

    // Edit user (Protected)
    app.put('/api/admin/user/:userId', adminAuthMiddleware, async (req, res) => {
        const userId = BigInt(req.params.userId);
        const { balance, bonus, withdrawableBalance, phone, username, firstName, banned } = req.body;
        try {
            const data: any = {};
            if (balance !== undefined && !isNaN(Number(balance))) data.balance = Number(balance);
            if (bonus !== undefined && !isNaN(Number(bonus))) data.bonus = Number(bonus);
            if (withdrawableBalance !== undefined && !isNaN(Number(withdrawableBalance))) data.withdrawableBalance = Number(withdrawableBalance);
            if (phone !== undefined) data.phone = phone ? String(phone).trim() : null;
            if (username !== undefined) data.username = username ? String(username).trim().replace(/^@+/, '') : null;
            if (firstName !== undefined) data.firstName = firstName ? String(firstName).trim() : null;
            if (banned !== undefined) data.banned = Boolean(banned);

            const updated = await prisma.user.update({
                where: { id: userId },
                data
            });

            res.json({
                success: true,
                user: {
                    id: updated.id.toString(),
                    username: updated.username,
                    firstName: updated.firstName,
                    lastName: updated.lastName,
                    phone: updated.phone,
                    balance: updated.balance.toNumber(),
                    withdrawableBalance: updated.withdrawableBalance ? updated.withdrawableBalance.toNumber() : 0,
                    bonus: updated.bonus.toNumber(),
                    banned: updated.banned
                }
            });
        } catch (e: any) {
            console.error('Update user error:', e);
            res.status(500).json({ success: false, msg: e?.message || 'Failed to update user' });
        }
    });

    // Delete user (Protected)
    app.delete('/api/admin/user/:userId', adminAuthMiddleware, async (req, res) => {
        const userId = BigInt(req.params.userId);
        try {
            const user = await prisma.user.findUnique({ where: { id: userId } });
            if (!user) {
                return res.status(404).json({ success: false, msg: 'User not found' });
            }

            await prisma.user.delete({ where: { id: userId } });
            res.json({ success: true, msg: `User ${userId} deleted successfully.` });
        } catch (e: any) {
            console.error('Delete user error:', e);
            res.status(500).json({ success: false, msg: e?.message || 'Failed to delete user' });
        }
    });
    
    // Player game state (polled by game.html)
    app.get('/api/game-state/:userId', async (req, res) => {
        const userId = BigInt(req.params.userId);
        const fee = parseInt(req.query.bet as string, 10) > 0 ? parseInt(req.query.bet as string, 10) : 10;
        const room = parseInt(req.query.room as string, 10) > 0 ? parseInt(req.query.room as string, 10) : 1;
        const gameManager = gameRooms.findPlayer(userId) || gameRooms.getRoom(fee, room);
        const player = gameManager.players.find(p => p.userId === userId);
        if (player) gameManager.touch(userId);
        
        if (!player) {
            return res.json({
                inGame: false,
                callerVoice: gameRooms.getCallerVoice(),
                gameState: gameManager.state,
                gameId: gameManager.gameId,
                drawnNumbers: Array.from(gameManager.drawnNumbers),
                lastDrawn: Array.from(gameManager.drawnNumbers).at(-1) ?? null,
                winner: (gameManager.state === 'WAITING' && gameManager.currentWinner) ? gameManager.currentWinner : null,
                winners: (gameManager.state === 'WAITING' && gameManager.currentWinners.length > 0) ? gameManager.currentWinners : [],
                winningNumber: (gameManager.state === 'WAITING' && gameManager.currentWinner?.winningNumber) ? gameManager.currentWinner.winningNumber : (Array.from(gameManager.drawnNumbers).at(-1) ?? null),
                pot: gameManager.getPot(),
                playerCount: gameManager.players.length,
                boardCount: gameManager.getTotalBoards(),
                lobbyCountdown: gameManager.lobbyCountdown
            });
        }

        const cardsData = (player.cards && player.cards.length > 0)
            ? player.cards.map(c => ({
                boardNumber: c.boardNumber,
                ticket: c.ticket,
                daubed: Array.from(c.daubed),
                isBlocked: Boolean(c.isBlocked || player.isBlocked)
            }))
            : [{
                boardNumber: player.boardNumber ?? 0,
                ticket: player.ticket,
                daubed: Array.from(player.daubed),
                isBlocked: Boolean(player.isBlocked)
            }];
        const boardNumbers = cardsData.map(c => c.boardNumber);
        
        res.json({
            inGame: true,
            callerVoice: gameRooms.getCallerVoice(),
            gameState: gameManager.state,
            ticket: player.ticket,
            boardNumber: player.boardNumber ?? null,
            cards: cardsData,
            boardNumbers: boardNumbers,
            fee: player.fee,
            daubed: Array.from(player.daubed),
            isBlocked: Boolean(player.isBlocked),
            drawnNumbers: Array.from(gameManager.drawnNumbers),
            lastDrawn: Array.from(gameManager.drawnNumbers).at(-1) ?? null,
            autoPlay: Boolean(player.autoPlay),
            lobbyCountdown: gameManager.lobbyCountdown,
            playerCount: gameManager.players.length,
            boardCount: gameManager.getTotalBoards(),
            pot: gameManager.getPot(),
            gameId: gameManager.gameId,
            winner: (gameManager.state === 'WAITING' && gameManager.currentWinner) ? gameManager.currentWinner : null,
            winners: (gameManager.state === 'WAITING' && gameManager.currentWinners.length > 0) ? gameManager.currentWinners : [],
            winningNumber: (gameManager.state === 'WAITING' && gameManager.currentWinner?.winningNumber) ? gameManager.currentWinner.winningNumber : (Array.from(gameManager.drawnNumbers).at(-1) ?? null)
        });
    });

    // Real-Time Event Stream (SSE) for zero-latency ball calls, countdowns, and winners
    app.get('/api/game-stream/:userId', (req, res) => {
        const userId = BigInt(req.params.userId);
        const fee = parseInt(req.query.bet as string, 10) > 0 ? parseInt(req.query.bet as string, 10) : 10;
        const room = parseInt(req.query.room as string, 10) > 0 ? parseInt(req.query.room as string, 10) : 1;
        const gameManager = gameRooms.findPlayer(userId) || gameRooms.getRoom(fee, room);
        const player = gameManager.players.find(p => p.userId === userId);
        if (player) gameManager.touch(userId);

        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        if (typeof res.flushHeaders === 'function') res.flushHeaders();

        const cardsData = (player && player.cards && player.cards.length > 0)
            ? player.cards.map(c => ({
                boardNumber: c.boardNumber,
                ticket: c.ticket,
                daubed: Array.from(c.daubed),
                isBlocked: Boolean(c.isBlocked || player.isBlocked)
            }))
            : player ? [{
                boardNumber: player.boardNumber ?? 0,
                ticket: player.ticket,
                daubed: Array.from(player.daubed),
                isBlocked: Boolean(player.isBlocked)
            }] : [];

        const initialSnapshot = {
            inGame: Boolean(player),
            callerVoice: gameRooms.getCallerVoice(),
            gameState: gameManager.state,
            ticket: player?.ticket || null,
            boardNumber: player?.boardNumber ?? null,
            cards: cardsData,
            boardNumbers: cardsData.map(c => c.boardNumber),
            fee: player?.fee || fee,
            daubed: player ? Array.from(player.daubed) : [],
            isBlocked: Boolean(player?.isBlocked),
            drawnNumbers: Array.from(gameManager.drawnNumbers),
            lastDrawn: Array.from(gameManager.drawnNumbers).at(-1) ?? null,
            lobbyCountdown: gameManager.lobbyCountdown,
            playerCount: gameManager.players.length,
            boardCount: gameManager.getTotalBoards(),
            pot: gameManager.getPot(),
            gameId: gameManager.gameId,
            winner: (gameManager.state === 'WAITING' && gameManager.currentWinner) ? gameManager.currentWinner : null,
            winners: (gameManager.state === 'WAITING' && gameManager.currentWinners.length > 0) ? gameManager.currentWinners : [],
            winningNumber: (gameManager.state === 'WAITING' && gameManager.currentWinner?.winningNumber) ? gameManager.currentWinner.winningNumber : (Array.from(gameManager.drawnNumbers).at(-1) ?? null)
        };

        gameManager.addSSEClient(userId, res, initialSnapshot);
    });

    // Lobby data with real stats (balance, bonus, tiers, winners, status)
    app.get('/api/lobby/:userId', requirePlayerOwnership(req => req.params.userId), async (req, res) => {
        let balance = 0;
        let bonus = 0;
        let withdrawableBalance = 0;
        try {
            const user = await prisma.user.findUnique({ where: { id: BigInt(req.params.userId) } });
            balance = user ? user.balance.toNumber() : 0;
            bonus = user ? user.bonus.toNumber() : 0;
            withdrawableBalance = user?.withdrawableBalance ? user.withdrawableBalance.toNumber() : 0;
        } catch (e) {}

        const stats = gameRooms.getLobbyStats();

        // Which boards are taken by the current user
        let myBoards: number[] = [];
        try {
            const gameManager = gameRooms.findPlayer(BigInt(req.params.userId));
            if (gameManager) {
                const player = gameManager.players.find(p => p.userId === BigInt(req.params.userId));
                if (player) {
                    if (player.cards && player.cards.length > 0) {
                        myBoards = player.cards.map(c => c.boardNumber);
                    } else if (player.boardNumber !== undefined) {
                        myBoards = [player.boardNumber];
                    }
                }
            }
        } catch (e) {}

        res.json({
            balance,
            bonus,
            withdrawableBalance,
            game: stats,
            myBoards
        });
    });

    // Player game history (polled by history.html)
    app.get('/api/history/:userId', requirePlayerOwnership(req => req.params.userId), async (req, res) => {
        try {
            const history = await prisma.gameHistory.findMany({
                where: { userId: BigInt(req.params.userId) },
                orderBy: { createdAt: 'desc' },
                take: 50
            });
            res.json(history.map(h => ({
                id: h.id,
                gameType: h.gameType,
                bet: h.bet ? h.bet.toNumber() : 0,
                payout: h.payout ? h.payout.toNumber() : 0,
                result: h.result,
                createdAt: h.createdAt
            })));
        } catch (e) {
            res.json([]);
        }
    });

    // Player profile (polled by profile.html)
    app.get('/api/profile/:userId', requirePlayerOwnership(req => req.params.userId), async (req, res) => {
        try {
            const user = await prisma.user.findUnique({
                where: { id: BigInt(req.params.userId) },
                include: { _count: { select: { referrals: true } } }
            });
            if (!user) return res.status(404).json({ error: 'User not found' });
            const balanceNum = user.balance.toNumber();
            const bonusNum = user.bonus.toNumber();
            const withdrawableNum = user.withdrawableBalance ? user.withdrawableBalance.toNumber() : 0;
            const totalBalance = balanceNum + bonusNum;
            res.json({
                id: user.id.toString(),
                username: user.username,
                firstName: user.firstName,
                lastName: user.lastName,
                phone: user.phone,
                balance: balanceNum,
                bonus: bonusNum,
                withdrawableBalance: withdrawableNum,
                totalBalance,
                referredBy: user.referredById ? user.referredById.toString() : null,
                referrals: user._count.referrals,
                referralLink: `https://t.me/PlayMyBingoBot?start=${user.id}`,
                createdAt: user.createdAt,
                user: {
                    id: user.id.toString(),
                    username: user.username,
                    firstName: user.firstName,
                    lastName: user.lastName,
                    phone: user.phone,
                    balance: balanceNum,
                    bonus: bonusNum,
                    withdrawableBalance: withdrawableNum,
                    totalBalance
                }
            });
        } catch (e) {
            res.status(500).json({ error: 'Failed to load profile' });
        }
    });

    // Board selection status for a specific room (polled by boards.html)
    app.get('/api/boards', async (req, res) => {
        const fee = parseInt(req.query.bet as string, 10) > 0 ? parseInt(req.query.bet as string, 10) : 10;
        const room = parseInt(req.query.room as string, 10) > 0 ? parseInt(req.query.room as string, 10) : 1;
        const gameManager = gameRooms.getRoom(fee, room);
        const taken = gameManager.getTakenBoards();
        res.json({
            taken,
            boards: req.query.full === '1' ? gameManager.getBoards() : undefined,
            players: gameManager.players.length,
            boardCount: gameManager.getTotalBoards(),
            gameState: gameManager.state,
            pot: gameManager.getPot(),
            lobbyCountdown: gameManager.lobbyCountdown,
            shuffleSeed: getBoardShuffleSeed()
        });
    });

    // Public deposit bonus tiers (for deposit.html)
    app.get('/api/deposit-bonus-tiers', (_req, res) => {
        res.json(getDepositBonusConfig());
    });

    // Claim active scheduled stake-join promo bonus (called when opening boards.html for a stake)
    app.post('/api/promo/claim', requirePlayerOwnership(req => req.body?.userId), async (req, res) => {
        const { userId, bet } = req.body || {};
        if (!userId) {
            return res.status(400).json({ success: false, msg: 'userId is required.' });
        }
        try {
            const uid = BigInt(userId);
            const feeNum = bet !== undefined && !isNaN(Number(bet)) && Number(bet) > 0 ? Number(bet) : undefined;
            const claimRes = await claimActiveStakePromoBonus(uid, feeNum);
            if (claimRes.awarded > 0 && uid > 0n) {
                bot.api.sendMessage(
                    Number(uid),
                    formatEventBonusTelegramMessage(claimRes.awarded, claimRes.campaignTitle),
                    { parse_mode: 'Markdown' }
                ).catch(() => {});
            }
            const user = await prisma.user.findUnique({
                where: { id: uid },
                select: { balance: true, bonus: true }
            });
            res.json({
                success: true,
                awarded: claimRes.awarded,
                campaignTitle: claimRes.campaignTitle ?? null,
                balance: user ? user.balance.toNumber() : 0,
                bonus: user ? user.bonus.toNumber() : 0
            });
        } catch (e) {
            console.error('Promo claim error:', e);
            res.status(500).json({ success: false, msg: 'Failed to check promo bonus.' });
        }
    });

    // Join a game by picking board numbers or a single boardNumber
    app.post('/api/join', requirePlayerOwnership(req => req.body?.userId), async (req, res) => {
        const { userId, boardNumber, boards, bet, room, autoPlay } = req.body;
        if (!userId) {
            return res.status(400).json({ success: false, msg: 'userId is required.' });
        }
        const bList: number[] = Array.isArray(boards)
            ? boards.map(Number).filter(n => !isNaN(n))
            : (boardNumber !== undefined && boardNumber !== null && !isNaN(Number(boardNumber)))
                ? [Number(boardNumber)]
                : [];

        if (bList.length === 0 && !Array.isArray(boards)) {
            return res.status(400).json({ success: false, msg: 'boardNumber or boards is required.' });
        }

        // Strict invite-only: player must exist in DB and cannot be banned
        const registeredUser = await prisma.user.findUnique({
            where: { id: BigInt(userId) },
            select: { id: true, banned: true }
        });
        if (!registeredUser) {
            return res.status(403).json({
                success: false,
                msg: 'Registration required. Please join using an official invitation link.'
            });
        }
        if (registeredUser.banned) {
            return res.status(403).json({ success: false, msg: 'Account is banned.' });
        }

        const fee = parseInt(bet, 10) > 0 ? parseInt(bet, 10) : 10;
        const rNum = parseInt(room, 10) > 0 ? parseInt(room, 10) : 1;
        const gameManager = gameRooms.getRoom(fee, rNum);
        const result = await gameManager.selectBoards(
            BigInt(userId),
            bList,
            fee,
            autoPlay !== undefined ? Boolean(autoPlay) : undefined
        );
        res.json(result);
    });

    // Set or toggle Auto-Play mode for a player
    app.post('/api/player/autoplay', requirePlayerOwnership(req => req.body?.userId), async (req, res) => {
        const { userId, autoPlay, bet, room } = req.body;
        if (!userId) {
            return res.status(400).json({ success: false, msg: 'userId is required.' });
        }
        const fee = parseInt(bet, 10) > 0 ? parseInt(bet, 10) : 10;
        const rNum = parseInt(room, 10) > 0 ? parseInt(room, 10) : 1;
        const gameManager = gameRooms.findPlayer(BigInt(userId)) || gameRooms.getRoom(fee, rNum);
        const updated = gameManager.setAutoPlay(BigInt(userId), Boolean(autoPlay));
        res.json({ success: true, updated, autoPlay: Boolean(autoPlay) });
    });
    
    app.post('/api/daub', requirePlayerOwnership(req => req.body?.userId), async (req, res) => {
        const { userId, number } = req.body;
        const gameManager = gameRooms.findPlayer(BigInt(userId));
        if (!gameManager) return res.json({ success: false, msg: 'You are not in a game.' });
        const result = await gameManager.daubNumber(BigInt(userId), number);
        res.json(result);
    });

    app.post('/api/claim', requirePlayerOwnership(req => req.body?.userId), async (req, res) => {
        const { userId } = req.body;
        const startMs = Date.now();
        console.log(`[Claim] Incoming POST /api/claim userId=${userId}`);
        const gameManager = gameRooms.findPlayer(BigInt(userId));
        if (!gameManager) {
            console.log(`[Claim] Player ${userId} not in a game (${Date.now() - startMs}ms).`);
            return res.json({ success: false, msg: 'You are not in a game.' });
        }
        const result = await gameManager.claimBingo(BigInt(userId));
        console.log(`[Claim] Player ${userId} -> success=${result.success}, msg=${result.msg}, pending=${Boolean(result.pendingResolution)} (${Date.now() - startMs}ms)`);
        res.json(result);
    });

    // Leave the bingo lobby before the game starts (releases the board, refunds the fee)
    app.post('/api/leave', requirePlayerOwnership(req => req.body?.userId), async (req, res) => {
        const { userId, bet, room } = req.body;
        if (!userId) {
            return res.status(400).json({ success: false, msg: 'userId is required.' });
        }
        const fee = parseInt(bet, 10) > 0 ? parseInt(bet, 10) : 10;
        const rNum = parseInt(room, 10) > 0 ? parseInt(room, 10) : 1;
        const gameManager = gameRooms.findPlayer(BigInt(userId)) || gameRooms.getRoom(fee, rNum);
        const result = await gameManager.leaveGame(BigInt(userId));
        res.json(result);
    });
    
    app.post('/api/start-game', adminAuthMiddleware, async (req, res) => {
        const fee = parseInt(req.body?.bet, 10) > 0 ? parseInt(req.body?.bet, 10) : 10;
        const room = parseInt(req.body?.room, 10) > 0 ? parseInt(req.body?.room, 10) : 1;
        const gameManager = gameRooms.getRoom(fee, room);
        if (gameManager.state === 'PLAYING') {
            return res.status(400).json({ error: 'Game already playing' });
        }
        if (gameManager.players.length < 1) {
            return res.status(400).json({ error: 'At least 1 player is needed to start the game' });
        }
        await gameManager.startGame();
        res.json({ success: true, gameState: gameManager.state });
    });

    // -------------------- DEPOSIT / WITHDRAW REQUESTS (manual, until Telebirr) --------------------

    // Create a deposit request (agent will approve manually)
    app.post('/api/request/deposit', financialLimiter, (req, res) => {
        upload.single('proof')(req, res, async (err) => {
            if (err) {
                const msg = (err as any).code === 'LIMIT_FILE_SIZE'
                    ? 'The proof file is too large. Maximum size is 10 MB.'
                    : (err as any).message || 'Invalid proof file.';
                return res.status(400).json({ success: false, msg });
            }
            const ownershipCheck = requirePlayerOwnership(r => r.body?.userId);
            ownershipCheck(req, res, async () => {
                try {
                    const { userId, amount, accountId } = req.body;
                    if (!userId || !amount || isNaN(Number(amount)) || Number(amount) <= 0) {
                        return res.status(400).json({ success: false, msg: 'A valid amount is required.' });
                    }
                    const numeric = Number(amount);
                    if (numeric < 10) {
                        return res.status(400).json({ success: false, msg: 'Minimum deposit is 10 Birr.' });
                    }
                    const proofFile = req.file;
                    if (!proofFile) {
                        return res.status(400).json({ success: false, msg: 'Please attach a screenshot or receipt of your deposit as proof.' });
                    }
                    // Resolve the admin payout account the user chose (bank selection)
                    let account: { id: number; bankName: string; accountNumber: string; isActive: boolean } | null = null;
                    if (accountId) {
                        account = await prisma.paymentAccount.findUnique({
                            where: { id: parseInt(String(accountId), 10) }
                        });
                        if (!account || !account.isActive) {
                            return res.status(400).json({ success: false, msg: 'The selected account is no longer available. Please pick a valid bank.' });
                        }
                    }
                    const existing = await prisma.transactionRequest.findFirst({
                        where: { userId: BigInt(userId), type: 'deposit', status: 'PENDING' }
                    });
                    if (existing) {
                        return res.status(400).json({ success: false, msg: `You already have a pending deposit request #${existing.id}. Please wait for the admin to approve or reject it before submitting a new deposit.` });
                    }
                    // Resolve assigned admin for deposit
                    let assignedAdminId: number | null = null;
                    if (account?.adminId) {
                        const adm = await prisma.adminProfile.findUnique({ where: { id: account.adminId } });
                        if (adm?.isActive) {
                            assignedAdminId = adm.id;
                        }
                    }
                    if (!assignedAdminId) {
                        const reqUser = await prisma.user.findUnique({
                            where: { id: BigInt(userId) },
                            select: { assignedAdminId: true }
                        });
                        if (reqUser?.assignedAdminId) {
                            const adm = await prisma.adminProfile.findUnique({ where: { id: reqUser.assignedAdminId } });
                            if (adm?.isActive) {
                                assignedAdminId = adm.id;
                            }
                        }
                    }
                    if (!assignedAdminId) {
                        assignedAdminId = await getBalancedActiveAdminId();
                        if (assignedAdminId) {
                            await prisma.user.update({
                                where: { id: BigInt(userId) },
                                data: { assignedAdminId }
                            }).catch(() => {});
                        }
                    }

                    const request = await prisma.transactionRequest.create({
                        data: {
                            userId: BigInt(userId),
                            type: 'deposit',
                            amount: numeric,
                            proof: proofFile.filename,
                            status: 'PENDING',
                            accountId: account?.id ?? null,
                            bankName: account ? account.bankName : null,
                            assignedAdminId
                        }
                    });
                    const accountText = account ? `${account.bankName} (${account.accountNumber})` : undefined;
                    notifyAdminNewRequest(request.id, 'deposit', numeric, BigInt(userId), proofFile.filename, accountText, account?.id);
                    res.json({ success: true, msg: `Deposit request of ${numeric} Birr submitted with proof. Please wait for admin approval.`, requestId: request.id });
                } catch (e) {
                    console.error('Create deposit request error:', e);
                    res.status(500).json({ success: false, msg: 'Failed to create request.' });
                }
            });
        });
    });

    // Create a withdraw request (agent will approve manually)
    app.post('/api/request/withdraw', financialLimiter, requirePlayerOwnership(req => req.body?.userId), async (req, res) => {
        const { userId, amount, phone, accountId, accountName, bankName } = req.body;
        if (!userId || !amount || isNaN(Number(amount)) || Number(amount) <= 0) {
            return res.status(400).json({ success: false, msg: 'A valid amount is required.' });
        }
        const numeric = Number(amount);
        if (numeric < 10) {
            return res.status(400).json({ success: false, msg: 'Minimum withdrawal is 10 Birr.' });
        }
        const acctStr = String(phone || '').trim();
        if (acctStr.length < 4) {
            return res.status(400).json({ success: false, msg: 'A valid account/phone number is required.' });
        }
        
        let targetBankName: string | null = bankName ? String(bankName).trim() : null;
        let validAccountId: number | null = null;
        if (accountId) {
            const parsedId = parseInt(String(accountId), 10);
            if (!isNaN(parsedId)) {
                // Check if accountId corresponds to a PaymentAccount
                const acc = await prisma.paymentAccount.findUnique({ where: { id: parsedId } }).catch(() => null);
                if (acc) {
                    validAccountId = acc.id;
                    if (!targetBankName) targetBankName = acc.bankName;
                } else if (!targetBankName) {
                    const wb = await prisma.withdrawalBank.findUnique({ where: { id: parsedId } }).catch(() => null);
                    if (wb) targetBankName = wb.name;
                }
            }
        }
        
        const finalPhone = accountName ? `${acctStr} (${String(accountName).trim()})` : acctStr;

        try {
            const existing = await prisma.transactionRequest.findFirst({
                where: { userId: BigInt(userId), type: 'withdraw', status: 'PENDING' }
            });
            if (existing) {
                return res.status(400).json({ success: false, msg: `You already have a pending withdrawal request #${existing.id}. Please wait for the admin to approve or reject it before submitting a new withdrawal.` });
            }
            const user = await prisma.user.findUnique({ where: { id: BigInt(userId) } });
            if (!user || user.balance.toNumber() < numeric) {
                return res.status(400).json({ success: false, msg: 'Insufficient balance for this withdrawal.' });
            }
            const withdrawable = user.withdrawableBalance ? user.withdrawableBalance.toNumber() : 0;
            if (numeric > withdrawable) {
                return res.status(400).json({
                    success: false,
                    msg: `You can only withdraw game winnings (${withdrawable.toFixed(2)} Birr available). Deposited funds and bonuses must be played in the game.`
                });
            }
            let assignedAdminId: number | null = null;
            const dutyWithdrawalAdmin = await prisma.adminProfile.findFirst({
                where: { isWithdrawalAdmin: true, isActive: true }
            });
            if (dutyWithdrawalAdmin) {
                assignedAdminId = dutyWithdrawalAdmin.id;
            }

            const request = await prisma.transactionRequest.create({
                data: {
                    userId: BigInt(userId),
                    type: 'withdraw',
                    amount: numeric,
                    phone: finalPhone,
                    status: 'PENDING',
                    accountId: validAccountId,
                    bankName: targetBankName,
                    assignedAdminId
                }
            });
            notifyAdminNewRequest(request.id, 'withdraw', numeric, BigInt(userId), null, targetBankName ? `${targetBankName} - ${finalPhone}` : finalPhone, validAccountId);
            res.json({ success: true, msg: `Withdrawal request of ${numeric} Birr submitted. Admin will review and send the money to ${acctStr}.`, requestId: request.id });
        } catch (e) {
            console.error('Create withdraw request error:', e);
            res.status(500).json({ success: false, msg: 'Failed to create request.' });
        }
    });

    // -------------------- PAYMENT ACCOUNTS (bank selection) --------------------

    // Active payout accounts users can send money to (scoped to user's assigned admin)
    app.get('/api/banks', async (req, res) => {
        try {
            const userIdParam = req.query.userId ? String(req.query.userId).trim() : null;
            let assignedAdminId: number | null = null;
            if (userIdParam) {
                try {
                    const u = await prisma.user.findUnique({
                        where: { id: BigInt(userIdParam) },
                        select: { assignedAdminId: true }
                    });
                    if (u?.assignedAdminId) {
                        assignedAdminId = u.assignedAdminId;
                    }
                } catch (err) {}
            }

            // If user has no assigned admin (or userId was omitted/unassigned), fallback to balanced active affiliate admin
            if (!assignedAdminId) {
                try {
                    assignedAdminId = await getBalancedActiveAdminId();
                    if (assignedAdminId && userIdParam) {
                        await prisma.user.update({
                            where: { id: BigInt(userIdParam) },
                            data: { assignedAdminId }
                        }).catch(() => {});
                    }
                } catch (err) {}
            }

            let accounts: any[] = [];
            if (assignedAdminId) {
                const adminProf = await prisma.adminProfile.findUnique({
                    where: { id: assignedAdminId }
                });
                // If assigned admin is ACTIVE, show strictly their active payment accounts
                if (adminProf && adminProf.isActive) {
                    accounts = await prisma.paymentAccount.findMany({
                        where: { isActive: true, adminId: assignedAdminId },
                        orderBy: { createdAt: 'asc' }
                    });
                }
            }

            // Resilient Fallback: If assigned admin has NO active accounts, fall back to Super Admin accounts (adminId: null)
            if (accounts.length === 0) {
                accounts = await prisma.paymentAccount.findMany({
                    where: { isActive: true, adminId: null },
                    orderBy: { createdAt: 'asc' }
                });
            }

            // Fallback safety: If Super Admin has no unassigned accounts, fall back to any active account
            if (accounts.length === 0) {
                accounts = await prisma.paymentAccount.findMany({
                    where: { isActive: true },
                    orderBy: { createdAt: 'asc' }
                });
            }

            res.json(accounts.map(a => ({
                id: a.id,
                bankName: a.bankName,
                accountNumber: a.accountNumber,
                accountName: a.accountName,
                adminId: a.adminId
            })));
        } catch (e) {
            console.error('Fetch banks error:', e);
            res.status(500).json({ error: 'Failed to load accounts' });
        }
    });

    // Admin: list all accounts (including inactive & attached admin info)
    app.get('/api/admin/banks', adminAuthMiddleware, async (_req, res) => {
        try {
            const accounts = await prisma.paymentAccount.findMany({
                orderBy: { createdAt: 'desc' },
                include: {
                    _count: { select: { requests: true } },
                    admin: {
                        select: {
                            id: true,
                            code: true,
                            customName: true,
                            user: {
                                select: {
                                    firstName: true,
                                    username: true
                                }
                            }
                        }
                    }
                }
            });
            res.json(accounts.map(a => ({
                id: a.id,
                bankName: a.bankName,
                accountNumber: a.accountNumber,
                accountName: a.accountName,
                isActive: a.isActive,
                adminId: a.adminId,
                admin: a.admin ? {
                    id: a.admin.id,
                    code: a.admin.code,
                    name: a.admin.customName || a.admin.user?.firstName || a.admin.code,
                    username: a.admin.user?.username
                } : null,
                requestCount: a._count.requests,
                createdAt: a.createdAt
            })));
        } catch (e) {
            console.error('Fetch admin banks error:', e);
            res.status(500).json({ error: 'Failed to load accounts' });
        }
    });

    // Admin: add an account
    app.post('/api/admin/banks', adminAuthMiddleware, async (req, res) => {
        const { bankName, accountNumber, accountName, adminId } = req.body;
        if (!bankName || !accountNumber) {
            return res.status(400).json({ success: false, msg: 'bankName and accountNumber are required.' });
        }
        try {
            const account = await prisma.paymentAccount.create({
                data: {
                    bankName: String(bankName).trim(),
                    accountNumber: String(accountNumber).trim(),
                    accountName: accountName ? String(accountName).trim() : null,
                    adminId: adminId ? parseInt(String(adminId), 10) : null
                }
            });
            res.json({ success: true, account });
        } catch (e) {
            console.error('Add bank error:', e);
            res.status(500).json({ success: false, msg: 'Failed to add account.' });
        }
    });

    // Admin: edit an account
    app.put('/api/admin/banks/:id', adminAuthMiddleware, async (req, res) => {
        const id = parseInt(req.params.id, 10);
        if (isNaN(id)) return res.status(400).json({ success: false, msg: 'Invalid id.' });
        const { bankName, accountNumber, accountName, isActive, adminId } = req.body;
        try {
            const existing = await prisma.paymentAccount.findUnique({ where: { id } });
            if (!existing) return res.status(404).json({ success: false, msg: 'Account not found.' });

            const updated = await prisma.paymentAccount.update({
                where: { id },
                data: {
                    bankName: bankName !== undefined ? String(bankName).trim() : undefined,
                    accountNumber: accountNumber !== undefined ? String(accountNumber).trim() : undefined,
                    accountName: accountName !== undefined ? (accountName ? String(accountName).trim() : null) : undefined,
                    isActive: isActive !== undefined ? Boolean(isActive) : undefined,
                    adminId: adminId !== undefined ? (adminId ? parseInt(String(adminId), 10) : null) : undefined
                }
            });
            res.json({ success: true, account: updated });
        } catch (e) {
            console.error('Update bank error:', e);
            res.status(500).json({ success: false, msg: 'Failed to update account.' });
        }
    });

    // Admin: toggle active state of an account
    app.delete('/api/admin/banks/:id', adminAuthMiddleware, async (req, res) => {
        const id = parseInt(req.params.id, 10);
        if (isNaN(id)) return res.status(400).json({ success: false, msg: 'Invalid id.' });
        try {
            const account = await prisma.paymentAccount.findUnique({ where: { id } });
            if (!account) return res.status(404).json({ success: false, msg: 'Account not found.' });
            await prisma.paymentAccount.update({ where: { id }, data: { isActive: !account.isActive } });
            res.json({ success: true, msg: `Account #${id} ${account.isActive ? 'deactivated' : 'activated'}.` });
        } catch (e) {
            res.status(500).json({ success: false, msg: 'Failed to update account.' });
        }
    });

    // -------------------- WITHDRAWAL PAYOUT BANKS (independent from deposit accounts) --------------------

    // Public: active withdrawal payout methods for players on withdraw.html
    app.get('/api/withdrawal-banks', async (_req, res) => {
        try {
            const banks = await prisma.withdrawalBank.findMany({
                where: { isActive: true },
                orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }]
            });
            res.json(banks.map(b => ({
                id: b.id,
                name: b.name,
                isFast: b.isFast
            })));
        } catch (e) {
            console.error('Fetch withdrawal banks error:', e);
            res.json([]);
        }
    });

    // Admin: list all withdrawal payout banks
    app.get('/api/admin/withdrawal-banks', adminAuthMiddleware, async (_req, res) => {
        try {
            const banks = await prisma.withdrawalBank.findMany({
                orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }]
            });
            res.json(banks);
        } catch (e) {
            console.error('Fetch admin withdrawal banks error:', e);
            res.status(500).json({ error: 'Failed to load withdrawal banks' });
        }
    });

    // Admin: add a new withdrawal payout bank (no admin account number or holder name required!)
    app.post('/api/admin/withdrawal-banks', adminAuthMiddleware, async (req, res) => {
        try {
            const name = (req.body?.name || '').trim();
            const isFast = Boolean(req.body?.isFast);
            if (!name) {
                return res.status(400).json({ success: false, msg: 'Bank name is required.' });
            }
            const existing = await prisma.withdrawalBank.findUnique({ where: { name } });
            if (existing) {
                return res.status(400).json({ success: false, msg: `"${name}" is already in the withdrawal banks list.` });
            }
            const count = await prisma.withdrawalBank.count();
            const bank = await prisma.withdrawalBank.create({
                data: {
                    name,
                    isFast,
                    isActive: true,
                    sortOrder: count + 1
                }
            });
            res.json({ success: true, bank, msg: `Withdrawal bank "${name}" added successfully!` });
        } catch (e) {
            console.error('Create withdrawal bank error:', e);
            res.status(500).json({ success: false, msg: 'Failed to add withdrawal bank.' });
        }
    });

    // Admin: toggle active status of a withdrawal payout bank
    app.post('/api/admin/withdrawal-banks/:id/toggle', adminAuthMiddleware, async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            if (isNaN(id)) return res.status(400).json({ success: false, msg: 'Invalid bank ID' });
            const bank = await prisma.withdrawalBank.findUnique({ where: { id } });
            if (!bank) return res.status(404).json({ success: false, msg: 'Withdrawal bank not found' });
            const updated = await prisma.withdrawalBank.update({
                where: { id },
                data: { isActive: !bank.isActive }
            });
            res.json({ success: true, bank: updated, msg: `Bank is now ${updated.isActive ? 'Active' : 'Disabled'} for withdrawals.` });
        } catch (e) {
            console.error('Toggle withdrawal bank error:', e);
            res.status(500).json({ success: false, msg: 'Failed to update withdrawal bank.' });
        }
    });

    // Admin: delete a withdrawal payout bank
    app.delete('/api/admin/withdrawal-banks/:id', adminAuthMiddleware, async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            if (isNaN(id)) return res.status(400).json({ success: false, msg: 'Invalid bank ID' });
            await prisma.withdrawalBank.delete({ where: { id } });
            res.json({ success: true, msg: 'Withdrawal bank deleted.' });
        } catch (e) {
            console.error('Delete withdrawal bank error:', e);
            res.status(500).json({ success: false, msg: 'Failed to delete withdrawal bank.' });
        }
    });

    // -------------------- ADMIN AFFILIATES & LINEAGE --------------------

    // Admin: list all admin affiliates
    app.get('/api/admin/admins', adminAuthMiddleware, async (_req, res) => {
        try {
            const admins = await prisma.adminProfile.findMany({
                orderBy: { id: 'asc' },
                include: {
                    user: {
                        select: {
                            id: true,
                            firstName: true,
                            lastName: true,
                            username: true,
                            phone: true
                        }
                    },
                    paymentAccounts: {
                        orderBy: { id: 'asc' },
                        select: {
                            id: true,
                            bankName: true,
                            accountNumber: true,
                            accountName: true,
                            isActive: true
                        }
                    },
                    _count: {
                        select: {
                            assignedUsers: true,
                            assignedRequests: { where: { status: 'PENDING' } }
                        }
                    }
                }
            });

            const safeAdmins = admins.map(a => ({
                id: a.id,
                userId: a.userId.toString(),
                code: a.code,
                customName: a.customName,
                isActive: a.isActive,
                isWithdrawalAdmin: a.isWithdrawalAdmin,
                depositLimit: a.depositLimit ? a.depositLimit.toNumber() : 3000,
                collectedDeposits: a.collectedDeposits ? a.collectedDeposits.toNumber() : 0,
                createdAt: a.createdAt,
                assignedUsersCount: a._count.assignedUsers,
                pendingRequestsCount: (a._count as any).assignedRequests ?? 0,
                user: {
                    id: a.user.id.toString(),
                    firstName: a.user.firstName,
                    lastName: a.user.lastName,
                    username: a.user.username,
                    phone: a.user.phone
                },
                paymentAccounts: a.paymentAccounts
            }));

            const [totalUsers, unassignedUsers] = await Promise.all([
                prisma.user.count(),
                prisma.user.count({ where: { assignedAdminId: null } })
            ]);
            const assignedUsersTotal = safeAdmins.reduce((acc, a) => acc + (a.assignedUsersCount || 0), 0);

            res.json({
                admins: safeAdmins,
                summary: {
                    totalUsers,
                    assignedUsersTotal,
                    unassignedUsers
                }
            });
        } catch (e: any) {
            console.error('Fetch admins error:', e);
            res.status(500).json({ error: 'Failed to fetch administrators' });
        }
    });

    // Admin: create / promote user to administrator
    app.post('/api/admin/admins', adminAuthMiddleware, async (req, res) => {
        try {
            const { userId, code, customName, bankAccountIds, depositLimit } = req.body;
            if (!userId || !code) {
                return res.status(400).json({ success: false, msg: 'User and affiliate code are required.' });
            }

            const cleanCode = String(code).trim().toLowerCase();
            const userBigInt = BigInt(userId);

            const user = await prisma.user.findUnique({ where: { id: userBigInt } });
            if (!user) {
                return res.status(404).json({ success: false, msg: 'Selected user does not exist.' });
            }

            const existing = await prisma.adminProfile.findUnique({ where: { userId: userBigInt } });
            if (existing) {
                return res.status(400).json({ success: false, msg: 'This user is already registered as an administrator.' });
            }

            const codeDup = await prisma.adminProfile.findUnique({ where: { code: cleanCode } });
            if (codeDup) {
                return res.status(400).json({ success: false, msg: `Affiliate code "${cleanCode}" is already in use.` });
            }

            const limitNum = depositLimit !== undefined && !isNaN(Number(depositLimit)) ? Math.max(0, Number(depositLimit)) : 3000.0;
            const admin = await prisma.adminProfile.create({
                data: {
                    userId: userBigInt,
                    code: cleanCode,
                    customName: customName ? String(customName).trim() : null,
                    depositLimit: limitNum,
                    collectedDeposits: 0.0
                }
            });

            // Link selected bank accounts
            if (Array.isArray(bankAccountIds) && bankAccountIds.length > 0) {
                const targetIds = bankAccountIds.map((id: any) => parseInt(id, 10)).filter((n: number) => !isNaN(n));
                if (targetIds.length > 0) {
                    await prisma.paymentAccount.updateMany({
                        where: { id: { in: targetIds } },
                        data: { adminId: admin.id }
                    });
                }
            }

            res.json({
                success: true,
                admin: {
                    id: admin.id,
                    userId: admin.userId.toString(),
                    code: admin.code,
                    customName: admin.customName,
                    isActive: admin.isActive,
                    depositLimit: admin.depositLimit.toNumber(),
                    collectedDeposits: 0
                }
            });
        } catch (e: any) {
            console.error('Create admin error:', e);
            res.status(500).json({ success: false, msg: e?.message || 'Failed to create administrator profile.' });
        }
    });

    // Admin: update administrator code, custom name, active state, or attached banks
    app.put('/api/admin/admins/:id', adminAuthMiddleware, async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            if (isNaN(id)) return res.status(400).json({ success: false, msg: 'Invalid id.' });

            const { code, customName, isActive, bankAccountIds, depositLimit } = req.body;
            const admin = await prisma.adminProfile.findUnique({ where: { id } });
            if (!admin) return res.status(404).json({ success: false, msg: 'Administrator not found.' });

            const dataToUpdate: any = {};
            if (code !== undefined) {
                const cleanCode = String(code).trim().toLowerCase();
                if (!cleanCode) return res.status(400).json({ success: false, msg: 'Code cannot be empty.' });
                if (cleanCode !== admin.code) {
                    const dup = await prisma.adminProfile.findUnique({ where: { code: cleanCode } });
                    if (dup && dup.id !== id) return res.status(400).json({ success: false, msg: `Code "${cleanCode}" is already taken.` });
                }
                dataToUpdate.code = cleanCode;
            }
            if (customName !== undefined) {
                dataToUpdate.customName = customName ? String(customName).trim() : null;
            }
            if (isActive !== undefined) {
                dataToUpdate.isActive = Boolean(isActive);
                if (!Boolean(isActive) && admin.isWithdrawalAdmin) {
                    dataToUpdate.isWithdrawalAdmin = false;
                }
            }
            if (depositLimit !== undefined && !isNaN(Number(depositLimit))) {
                dataToUpdate.depositLimit = Math.max(0, Number(depositLimit));
            }

            const updated = await prisma.adminProfile.update({
                where: { id },
                data: dataToUpdate
            });

            // Synchronize bank accounts if bankAccountIds array is passed
            if (Array.isArray(bankAccountIds)) {
                const targetIds = bankAccountIds.map((bid: any) => parseInt(bid, 10)).filter((n: number) => !isNaN(n));
                // Unlink any accounts currently linked to this admin that are not in targetIds
                await prisma.paymentAccount.updateMany({
                    where: { adminId: id, id: { notIn: targetIds } },
                    data: { adminId: null }
                });
                // Link the selected accounts to this admin
                if (targetIds.length > 0) {
                    await prisma.paymentAccount.updateMany({
                        where: { id: { in: targetIds } },
                        data: { adminId: id }
                    });
                }
            }

            res.json({
                success: true,
                admin: {
                    id: updated.id,
                    userId: updated.userId.toString(),
                    code: updated.code,
                    customName: updated.customName,
                    isActive: updated.isActive,
                    isWithdrawalAdmin: updated.isWithdrawalAdmin,
                    depositLimit: updated.depositLimit.toNumber(),
                    collectedDeposits: updated.collectedDeposits.toNumber()
                }
            });
        } catch (e: any) {
            console.error('Update admin error:', e);
            res.status(500).json({ success: false, msg: e?.message || 'Failed to update administrator profile.' });
        }
    });

    // Admin: refresh collected deposit limit counter back to 0
    app.post('/api/admin/admins/:id/refresh-limit', adminAuthMiddleware, async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            if (isNaN(id)) return res.status(400).json({ success: false, msg: 'Invalid administrator ID.' });

            const admin = await prisma.adminProfile.findUnique({ where: { id }, include: { user: true } });
            if (!admin) return res.status(404).json({ success: false, msg: 'Administrator not found.' });

            const updated = await prisma.adminProfile.update({
                where: { id },
                data: { collectedDeposits: 0.0 }
            });

            const displayName = admin.customName || admin.user.firstName || admin.code;
            res.json({
                success: true,
                msg: `Deposit limit refreshed for ${displayName}! Collected counter reset to 0 / ${updated.depositLimit.toNumber()} Birr.`,
                admin: {
                    id: updated.id,
                    depositLimit: updated.depositLimit.toNumber(),
                    collectedDeposits: 0
                }
            });
        } catch (e: any) {
            console.error('Refresh admin limit error:', e);
            res.status(500).json({ success: false, msg: 'Failed to refresh administrator deposit limit.' });
        }
    });

    // Admin: handover/transfer players, requests and duties from a leaving admin to another admin
    app.post('/api/admin/admins/:id/transfer', adminAuthMiddleware, async (req, res) => {
        try {
            const sourceAdminId = parseInt(req.params.id, 10);
            if (isNaN(sourceAdminId)) return res.status(400).json({ success: false, msg: 'Invalid source administrator ID.' });

            const {
                targetAdminId,
                deactivateSourceAdmin = true,
                deactivateSourceBanks = true,
                transferPendingRequests = true
            } = req.body || {};

            const numericTargetId = (targetAdminId !== undefined && targetAdminId !== null && targetAdminId !== '' && targetAdminId !== 'null')
                ? parseInt(String(targetAdminId), 10)
                : null;

            if (numericTargetId !== null && isNaN(numericTargetId)) {
                return res.status(400).json({ success: false, msg: 'Invalid target administrator ID.' });
            }

            if (numericTargetId !== null && sourceAdminId === numericTargetId) {
                return res.status(400).json({ success: false, msg: 'Source and target administrator cannot be the same.' });
            }

            const sourceAdmin = await prisma.adminProfile.findUnique({
                where: { id: sourceAdminId },
                include: { user: { select: { id: true, firstName: true, username: true } } }
            });
            if (!sourceAdmin) return res.status(404).json({ success: false, msg: 'Source administrator not found.' });

            let targetAdmin: any = null;
            if (numericTargetId !== null) {
                targetAdmin = await prisma.adminProfile.findUnique({
                    where: { id: numericTargetId },
                    include: { user: { select: { id: true, firstName: true, username: true } } }
                });
                if (!targetAdmin) return res.status(404).json({ success: false, msg: 'Target administrator not found.' });
            }

            const playersCount = await prisma.user.count({ where: { assignedAdminId: sourceAdminId } });
            const pendingReqCount = await prisma.transactionRequest.count({
                where: { assignedAdminId: sourceAdminId, status: 'PENDING' }
            });

            const txOps: any[] = [];

            // 1. Reassign downline users
            txOps.push(
                prisma.user.updateMany({
                    where: { assignedAdminId: sourceAdminId },
                    data: { assignedAdminId: numericTargetId }
                })
            );

            // 2. Transfer pending deposit & withdrawal requests
            if (transferPendingRequests) {
                txOps.push(
                    prisma.transactionRequest.updateMany({
                        where: { assignedAdminId: sourceAdminId, status: 'PENDING' },
                        data: { assignedAdminId: numericTargetId }
                    })
                );
            }

            // 3. Deactivate source admin's personal bank accounts so players do not pay ex-admin
            if (deactivateSourceBanks) {
                txOps.push(
                    prisma.paymentAccount.updateMany({
                        where: { adminId: sourceAdminId },
                        data: { isActive: false }
                    })
                );
            }

            // 4. Update source admin status
            const sourceUpdates: any = {};
            if (deactivateSourceAdmin) {
                sourceUpdates.isActive = false;
            }
            if (sourceAdmin.isWithdrawalAdmin && numericTargetId) {
                sourceUpdates.isWithdrawalAdmin = false;
                txOps.push(
                    prisma.adminProfile.update({
                        where: { id: numericTargetId },
                        data: { isWithdrawalAdmin: true }
                    })
                );
            }
            if (Object.keys(sourceUpdates).length > 0) {
                txOps.push(
                    prisma.adminProfile.update({
                        where: { id: sourceAdminId },
                        data: sourceUpdates
                    })
                );
            }

            await prisma.$transaction(txOps);

            const sourceName = sourceAdmin.customName || sourceAdmin.user?.firstName || sourceAdmin.code;
            const targetName = targetAdmin
                ? (targetAdmin.customName || targetAdmin.user?.firstName || targetAdmin.code)
                : 'Platform Pool (House)';

            res.json({
                success: true,
                msg: `Handover complete: Transferred ${playersCount} player(s) and ${pendingReqCount} pending request(s) from ${sourceName} to ${targetName}.`,
                transferredPlayers: playersCount,
                transferredRequests: pendingReqCount
            });
        } catch (e: any) {
            console.error('Admin transfer error:', e);
            res.status(500).json({ success: false, msg: e?.message || 'Failed to complete administrator handover.' });
        }
    });

    // Admin: delete administrator profile
    app.delete('/api/admin/admins/:id', adminAuthMiddleware, async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            if (isNaN(id)) return res.status(400).json({ success: false, msg: 'Invalid id.' });

            const admin = await prisma.adminProfile.findUnique({ where: { id } });
            if (!admin) return res.status(404).json({ success: false, msg: 'Administrator not found.' });

            // Disassociate bank accounts
            await prisma.paymentAccount.updateMany({
                where: { adminId: id },
                data: { adminId: null }
            });

            // Disassociate assigned users
            await prisma.user.updateMany({
                where: { assignedAdminId: id },
                data: { assignedAdminId: null }
            });

            await prisma.adminProfile.delete({ where: { id } });
            res.json({ success: true, msg: 'Administrator removed successfully.' });
        } catch (e: any) {
            console.error('Delete admin error:', e);
            res.status(500).json({ success: false, msg: 'Failed to delete administrator.' });
        }
    });

    // Admin: get active duty withdrawal admin
    app.get('/api/admin/withdrawal-admin', adminAuthMiddleware, async (_req, res) => {
        try {
            const dutyAdmin = await prisma.adminProfile.findFirst({
                where: { isWithdrawalAdmin: true, isActive: true },
                include: {
                    user: {
                        select: {
                            id: true,
                            firstName: true,
                            lastName: true,
                            username: true,
                            phone: true
                        }
                    }
                }
            });

            if (!dutyAdmin) {
                return res.json({
                    success: true,
                    withdrawalAdmin: null,
                    masterAdminId: config.ADMIN_USER_ID
                });
            }

            res.json({
                success: true,
                withdrawalAdmin: {
                    id: dutyAdmin.id,
                    userId: dutyAdmin.userId.toString(),
                    code: dutyAdmin.code,
                    customName: dutyAdmin.customName,
                    isActive: dutyAdmin.isActive,
                    isWithdrawalAdmin: true,
                    user: {
                        id: dutyAdmin.user.id.toString(),
                        firstName: dutyAdmin.user.firstName,
                        lastName: dutyAdmin.user.lastName,
                        username: dutyAdmin.user.username,
                        phone: dutyAdmin.user.phone
                    }
                },
                masterAdminId: config.ADMIN_USER_ID
            });
        } catch (e: any) {
            console.error('Fetch duty withdrawal admin error:', e);
            res.status(500).json({ success: false, error: 'Failed to fetch withdrawal admin' });
        }
    });

    // Admin: set or change duty withdrawal admin
    app.post('/api/admin/withdrawal-admin', adminAuthMiddleware, async (req, res) => {
        try {
            const { adminId, clear } = req.body;

            // Reset all profiles
            await prisma.adminProfile.updateMany({
                data: { isWithdrawalAdmin: false }
            });

            if (clear || !adminId) {
                return res.json({
                    success: true,
                    msg: 'Duty withdrawal admin reset to Master Admin.',
                    withdrawalAdmin: null
                });
            }

            const targetId = parseInt(String(adminId), 10);
            if (isNaN(targetId)) {
                return res.status(400).json({ success: false, msg: 'Invalid administrator ID.' });
            }

            const targetAdmin = await prisma.adminProfile.findUnique({
                where: { id: targetId },
                include: { user: true }
            });

            if (!targetAdmin) {
                return res.status(404).json({ success: false, msg: 'Administrator not found.' });
            }

            if (!targetAdmin.isActive) {
                return res.status(400).json({ success: false, msg: 'Cannot assign an inactive administrator to withdrawal duty.' });
            }

            await prisma.adminProfile.update({
                where: { id: targetId },
                data: { isWithdrawalAdmin: true }
            });

            const displayName = targetAdmin.customName || targetAdmin.user.firstName || targetAdmin.code;
            res.json({
                success: true,
                msg: `Duty withdrawal admin updated to ${displayName} (@${targetAdmin.user.username || targetAdmin.code}).`,
                withdrawalAdmin: {
                    id: targetAdmin.id,
                    userId: targetAdmin.userId.toString(),
                    code: targetAdmin.code,
                    customName: targetAdmin.customName
                }
            });
        } catch (e: any) {
            console.error('Set duty withdrawal admin error:', e);
            res.status(500).json({ success: false, msg: 'Failed to update withdrawal admin.' });
        }
    });

    // List current user's requests (wallet page)
    app.get('/api/requests/:userId', requirePlayerOwnership(req => req.params.userId), async (req, res) => {
        try {
            const requests = await prisma.transactionRequest.findMany({
                where: { userId: BigInt(req.params.userId) },
                orderBy: { createdAt: 'desc' },
                take: 20,
                include: { account: { select: { bankName: true, accountNumber: true } } }
            });
            res.json(requests.map(r => ({
                id: r.id,
                type: r.type,
                amount: r.amount.toNumber(),
                phone: r.phone,
                proof: r.proof,
                status: r.status,
                bankName: r.bankName,
                account: r.account ? `${r.account.bankName} (${r.account.accountNumber})` : null,
                createdAt: r.createdAt
            })));
        } catch (e) {
            res.json([]);
        }
    });

    // Period Range Helper (UTC+3 East Africa Time)
    function getPeriodRange(period: string = 'today', startDate?: string, endDate?: string) {
        const now = new Date();
        const EAT_OFFSET_MS = 3 * 60 * 60 * 1000; // UTC+3
        const eatNow = new Date(now.getTime() + EAT_OFFSET_MS);

        let start: Date | null = null;
        let end: Date = now;

        if (period === 'today') {
            const y = eatNow.getUTCFullYear();
            const m = eatNow.getUTCMonth();
            const d = eatNow.getUTCDate();
            start = new Date(Date.UTC(y, m, d) - EAT_OFFSET_MS);
        } else if (period === 'yesterday') {
            const y = eatNow.getUTCFullYear();
            const m = eatNow.getUTCMonth();
            const d = eatNow.getUTCDate();
            start = new Date(Date.UTC(y, m, d - 1) - EAT_OFFSET_MS);
            end = new Date(Date.UTC(y, m, d) - EAT_OFFSET_MS);
        } else if (period === '7d' || period === 'week') {
            start = new Date(now.getTime() - 7 * 86400000);
        } else if (period === '30d' || period === 'month') {
            start = new Date(now.getTime() - 30 * 86400000);
        } else if (period === 'custom' && startDate) {
            start = new Date(startDate);
            if (endDate) {
                const endD = new Date(endDate);
                endD.setHours(23, 59, 59, 999);
                end = endD;
            }
        } else if (period === 'all') {
            start = null;
        } else {
            const y = eatNow.getUTCFullYear();
            const m = eatNow.getUTCMonth();
            const d = eatNow.getUTCDate();
            start = new Date(Date.UTC(y, m, d) - EAT_OFFSET_MS);
        }

        return { start, end };
    }

    // List all requests (admin) with optional status & period filters
    app.get('/api/requests', adminAuthMiddleware, async (req, res) => {
        const status = req.query.status as string | undefined;
        const period = req.query.period as string | undefined;
        const startDate = req.query.startDate as string | undefined;
        const endDate = req.query.endDate as string | undefined;

        let where: any = {};
        if (status && status !== 'ALL') {
            where.status = status;
        }
        if (period && period !== 'all') {
            const { start, end } = getPeriodRange(period, startDate, endDate);
            if (start) {
                const dateCond = { createdAt: { gte: start, lte: end } };
                // Keep all PENDING requests visible in the default 'today' dashboard view (matching /requests)
                if (period === 'today' && (!status || status === 'ALL')) {
                    where.OR = [{ status: 'PENDING' }, dateCond];
                } else if (period === 'today' && status === 'PENDING') {
                    // Show full pending backlog regardless of creation date
                } else {
                    where.createdAt = { gte: start, lte: end };
                }
            }
        }

        try {
            const requests = await prisma.transactionRequest.findMany({
                where,
                orderBy: { createdAt: 'desc' },
                take: 200,
                include: {
                    user: { select: { firstName: true, username: true, balance: true } },
                    account: { select: { bankName: true, accountNumber: true } },
                    assignedAdmin: {
                        select: {
                            id: true,
                            code: true,
                            customName: true,
                            user: { select: { firstName: true, username: true } }
                        }
                    },
                    processedByAdmin: {
                        select: {
                            id: true,
                            code: true,
                            customName: true,
                            user: { select: { firstName: true, username: true } }
                        }
                    }
                }
            });
            res.json(requests.map(r => ({
                id: r.id,
                userId: r.userId.toString(),
                name: r.user?.firstName || 'Player',
                username: r.user?.username ?? null,
                type: r.type,
                amount: r.amount.toNumber(),
                phone: r.phone,
                proof: r.proof,
                proofUrl: r.proof ? proofUrl(r.proof) : null,
                status: r.status,
                balance: r.user?.balance ? r.user.balance.toNumber() : 0,
                bankName: r.bankName,
                account: r.account ? `${r.account.bankName} (${r.account.accountNumber})` : null,
                assignedAdminId: r.assignedAdminId,
                assignedAdmin: r.assignedAdmin ? {
                    id: r.assignedAdmin.id,
                    code: r.assignedAdmin.code,
                    name: r.assignedAdmin.customName || r.assignedAdmin.user?.firstName || r.assignedAdmin.code,
                    username: r.assignedAdmin.user?.username
                } : null,
                processedByAdminId: r.processedByAdminId,
                processedByName: r.processedByName,
                actionAt: r.actionAt,
                createdAt: r.createdAt
            })));
        } catch (e) {
            res.status(500).json({ error: 'Failed to load requests' });
        }
    });

    async function resolveDepositCollectAdminId(request: { accountId: number | null; userId: bigint }): Promise<number | null> {
        if (request.accountId) {
            const acct = await prisma.paymentAccount.findUnique({ where: { id: request.accountId } });
            if (acct?.adminId) return acct.adminId;
        }
        const reqUser = await prisma.user.findUnique({ where: { id: request.userId }, select: { assignedAdminId: true } });
        return reqUser?.assignedAdminId ?? null;
    }

    async function notifyPlayerRequestApproved(userId: bigint, type: string, amount: number, bonusAwarded: number = 0) {
        const bonusNote = bonusAwarded > 0
            ? `\n🎁 *Deposit Bonus:* +${bonusAwarded} Birr added to your bonus balance!`
            : '';
        try {
            await bot.api.sendMessage(
                Number(userId),
                `✅ *Your ${type} request of ${amount} Birr has been approved!*${bonusNote}`,
                { parse_mode: 'Markdown' }
            );
        } catch {}
    }

    // Approve a request (admin)
    app.post('/api/request/:id/approve', adminAuthMiddleware, async (req, res) => {
        const id = parseInt(req.params.id, 10);
        if (isNaN(id)) return res.status(400).json({ success: false, msg: 'Invalid id.' });
        try {
            const request = await prisma.transactionRequest.findUnique({ where: { id } });
            if (!request) return res.status(404).json({ success: false, msg: 'Request not found.' });
            if (request.status !== 'PENDING') return res.status(400).json({ success: false, msg: 'Only pending requests can be approved.' });

            let bonusAwarded = 0;
            if (request.type === 'deposit') {
                const collectAdminId = await resolveDepositCollectAdminId(request);
                const approvalRes = await approveDepositRequest({
                    requestId: id,
                    actorName: 'Super Admin',
                    actorAdminId: null,
                    collectAdminId
                });
                if (!approvalRes.approved) {
                    return res.status(400).json({ success: false, msg: 'Only pending requests can be approved.' });
                }
                bonusAwarded = approvalRes.bonusAwarded;
            } else {
                const user = await prisma.user.findUnique({ where: { id: request.userId } });
                if (!user || user.balance.toNumber() < request.amount.toNumber()) {
                    return res.status(400).json({ success: false, msg: 'User does not have enough balance for this withdrawal.' });
                }
                const currentWithdrawable = user.withdrawableBalance ? user.withdrawableBalance.toNumber() : 0;
                const newWithdrawable = Math.max(0, currentWithdrawable - request.amount.toNumber());
                await prisma.$transaction([
                    prisma.user.update({
                        where: { id: request.userId },
                        data: {
                            balance: { decrement: request.amount },
                            withdrawableBalance: { set: newWithdrawable }
                        }
                    }),
                    prisma.transactionRequest.update({
                        where: { id },
                        data: {
                            status: 'APPROVED',
                            processedByName: 'Super Admin',
                            processedByAdminId: null,
                            actionAt: new Date()
                        }
                    })
                ]);
            }
            await notifyPlayerRequestApproved(request.userId, request.type, request.amount.toNumber(), bonusAwarded);
            await syncTelegramRequestNotification(id, 'APPROVED', 'Super Admin');
            res.json({
                success: true,
                bonusAwarded,
                msg: `${request.type} request #${id} approved.${bonusAwarded > 0 ? ` (+${bonusAwarded} Birr bonus)` : ''}`
            });
        } catch (e) {
            res.status(500).json({ success: false, msg: 'Failed to approve request.' });
        }
    });

    // Reject a request (admin)
    app.post('/api/request/:id/reject', adminAuthMiddleware, async (req, res) => {
        const id = parseInt(req.params.id, 10);
        if (isNaN(id)) return res.status(400).json({ success: false, msg: 'Invalid id.' });
        try {
            const request = await prisma.transactionRequest.findUnique({ where: { id } });
            if (!request) return res.status(404).json({ success: false, msg: 'Request not found.' });
            if (request.status !== 'PENDING') return res.status(400).json({ success: false, msg: 'Only pending requests can be rejected.' });

            await prisma.transactionRequest.update({
                where: { id },
                data: {
                    status: 'REJECTED',
                    processedByName: 'Super Admin',
                    processedByAdminId: null,
                    actionAt: new Date()
                }
            });
            await syncTelegramRequestNotification(id, 'REJECTED', 'Super Admin');
            res.json({ success: true, msg: `${request.type} request #${id} rejected.` });
        } catch (e) {
            res.status(500).json({ success: false, msg: 'Failed to reject request.' });
        }
    });

    // Admin: audit statistics per administrator (for Admins Audit tab)
    app.get('/api/admin/audit-stats', adminAuthMiddleware, async (req, res) => {
        try {
            const period = (req.query.period as string) || 'today';
            const startDate = req.query.startDate as string | undefined;
            const endDate = req.query.endDate as string | undefined;

            const { start, end } = getPeriodRange(period, startDate, endDate);
            const wherePeriod: any = {};
            if (start) {
                wherePeriod.createdAt = { gte: start, lte: end };
            }

            const [requests, admins] = await Promise.all([
                prisma.transactionRequest.findMany({
                    where: wherePeriod,
                    select: {
                        id: true,
                        type: true,
                        amount: true,
                        status: true,
                        assignedAdminId: true,
                        processedByAdminId: true,
                        processedByName: true,
                        actionAt: true,
                        createdAt: true
                    }
                }),
                prisma.adminProfile.findMany({
                    orderBy: { id: 'asc' },
                    include: {
                        user: {
                            select: {
                                id: true,
                                firstName: true,
                                lastName: true,
                                username: true,
                                phone: true
                            }
                        }
                    }
                })
            ]);

            function createEmptyMetrics() {
                return {
                    depositsApprovedCount: 0,
                    depositsApprovedAmount: 0,
                    depositsPendingCount: 0,
                    depositsPendingAmount: 0,
                    depositsRejectedCount: 0,
                    depositsRejectedAmount: 0,
                    withdrawalsApprovedCount: 0,
                    withdrawalsApprovedAmount: 0,
                    withdrawalsPendingCount: 0,
                    withdrawalsPendingAmount: 0,
                    withdrawalsRejectedCount: 0,
                    withdrawalsRejectedAmount: 0,
                    totalSettledVolume: 0
                };
            }

            const superAdminMetrics = createEmptyMetrics();
            const adminMetricsMap = new Map<number, ReturnType<typeof createEmptyMetrics>>();
            for (const a of admins) {
                adminMetricsMap.set(a.id, createEmptyMetrics());
            }

            for (const r of requests) {
                const amt = r.amount.toNumber();
                const isDeposit = r.type === 'deposit';

                if (r.status === 'PENDING') {
                    const targetMetrics = (r.assignedAdminId && adminMetricsMap.has(r.assignedAdminId))
                        ? adminMetricsMap.get(r.assignedAdminId)!
                        : superAdminMetrics;

                    if (isDeposit) {
                        targetMetrics.depositsPendingCount++;
                        targetMetrics.depositsPendingAmount += amt;
                    } else {
                        targetMetrics.withdrawalsPendingCount++;
                        targetMetrics.withdrawalsPendingAmount += amt;
                    }
                } else if (r.status === 'APPROVED') {
                    const targetMetrics = (r.processedByAdminId && adminMetricsMap.has(r.processedByAdminId))
                        ? adminMetricsMap.get(r.processedByAdminId)!
                        : superAdminMetrics;

                    if (isDeposit) {
                        targetMetrics.depositsApprovedCount++;
                        targetMetrics.depositsApprovedAmount += amt;
                        targetMetrics.totalSettledVolume += amt;
                    } else {
                        targetMetrics.withdrawalsApprovedCount++;
                        targetMetrics.withdrawalsApprovedAmount += amt;
                        targetMetrics.totalSettledVolume += amt;
                    }
                } else if (r.status === 'REJECTED') {
                    const processorId = r.processedByAdminId ?? r.assignedAdminId;
                    const targetMetrics = (processorId && adminMetricsMap.has(processorId))
                        ? adminMetricsMap.get(processorId)!
                        : superAdminMetrics;

                    if (isDeposit) {
                        targetMetrics.depositsRejectedCount++;
                        targetMetrics.depositsRejectedAmount += amt;
                    } else {
                        targetMetrics.withdrawalsRejectedCount++;
                        targetMetrics.withdrawalsRejectedAmount += amt;
                    }
                }
            }

            const superAdminRow = {
                id: null,
                isSuperAdmin: true,
                displayName: '👑 Super Admin',
                code: 'master',
                username: null,
                userId: config.ADMIN_USER_ID,
                isActive: true,
                isWithdrawalAdmin: false,
                depositLimit: null,
                collectedDeposits: null,
                metrics: superAdminMetrics
            };

            const affiliateRows = admins.map(a => {
                const metrics = adminMetricsMap.get(a.id) || createEmptyMetrics();
                const displayName = a.customName || a.user?.firstName || a.code;
                return {
                    id: a.id,
                    isSuperAdmin: false,
                    displayName,
                    code: a.code,
                    username: a.user?.username || null,
                    userId: a.userId.toString(),
                    isActive: a.isActive,
                    isWithdrawalAdmin: a.isWithdrawalAdmin,
                    depositLimit: a.depositLimit ? a.depositLimit.toNumber() : 3000,
                    collectedDeposits: a.collectedDeposits ? a.collectedDeposits.toNumber() : 0,
                    metrics
                };
            });

            const totals = {
                depositsApprovedCount: superAdminMetrics.depositsApprovedCount + affiliateRows.reduce((s, a) => s + a.metrics.depositsApprovedCount, 0),
                depositsApprovedAmount: superAdminMetrics.depositsApprovedAmount + affiliateRows.reduce((s, a) => s + a.metrics.depositsApprovedAmount, 0),
                depositsPendingCount: superAdminMetrics.depositsPendingCount + affiliateRows.reduce((s, a) => s + a.metrics.depositsPendingCount, 0),
                depositsPendingAmount: superAdminMetrics.depositsPendingAmount + affiliateRows.reduce((s, a) => s + a.metrics.depositsPendingAmount, 0),
                depositsRejectedCount: superAdminMetrics.depositsRejectedCount + affiliateRows.reduce((s, a) => s + a.metrics.depositsRejectedCount, 0),
                depositsRejectedAmount: superAdminMetrics.depositsRejectedAmount + affiliateRows.reduce((s, a) => s + a.metrics.depositsRejectedAmount, 0),

                withdrawalsApprovedCount: superAdminMetrics.withdrawalsApprovedCount + affiliateRows.reduce((s, a) => s + a.metrics.withdrawalsApprovedCount, 0),
                withdrawalsApprovedAmount: superAdminMetrics.withdrawalsApprovedAmount + affiliateRows.reduce((s, a) => s + a.metrics.withdrawalsApprovedAmount, 0),
                withdrawalsPendingCount: superAdminMetrics.withdrawalsPendingCount + affiliateRows.reduce((s, a) => s + a.metrics.withdrawalsPendingCount, 0),
                withdrawalsPendingAmount: superAdminMetrics.withdrawalsPendingAmount + affiliateRows.reduce((s, a) => s + a.metrics.withdrawalsPendingAmount, 0),
                withdrawalsRejectedCount: superAdminMetrics.withdrawalsRejectedCount + affiliateRows.reduce((s, a) => s + a.metrics.withdrawalsRejectedCount, 0),
                withdrawalsRejectedAmount: superAdminMetrics.withdrawalsRejectedAmount + affiliateRows.reduce((s, a) => s + a.metrics.withdrawalsRejectedAmount, 0),

                totalSettledVolume: superAdminMetrics.totalSettledVolume + affiliateRows.reduce((s, a) => s + a.metrics.totalSettledVolume, 0)
            };

            res.json({
                success: true,
                period,
                totals,
                admins: [superAdminRow, ...affiliateRows]
            });
        } catch (e: any) {
            console.error('Audit stats error:', e);
            res.status(500).json({ success: false, msg: 'Failed to calculate admin audit stats.' });
        }
    });

    // Delete a request (admin)
    app.delete('/api/request/:id', adminAuthMiddleware, async (req, res) => {
        const id = parseInt(req.params.id, 10);
        if (isNaN(id)) return res.status(400).json({ success: false, msg: 'Invalid id.' });
        try {
            const request = await prisma.transactionRequest.findUnique({ where: { id } });
            if (!request) return res.status(404).json({ success: false, msg: 'Request not found.' });

            if (request.status === 'APPROVED') {
                return res.status(400).json({ success: false, msg: 'Approved requests are settled and cannot be deleted.' });
            }

            if (request.proof) {
                try {
                    const filePath = proofPath(request.proof);
                    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
                } catch (err) {
                    console.error('Failed to unlink proof file:', err);
                }
            }

            await prisma.transactionRequest.delete({ where: { id } });
            res.json({ success: true, msg: `Request #${id} deleted successfully.` });
        } catch (e) {
            console.error('Delete request error:', e);
            res.status(500).json({ success: false, msg: 'Failed to delete request.' });
        }
    });

    // Batch delete requests (admin)
    app.post('/api/requests/batch-delete', adminAuthMiddleware, async (req, res) => {
        const { ids } = req.body || {};
        if (!Array.isArray(ids) || ids.length === 0) {
            return res.status(400).json({ success: false, msg: 'ids array is required.' });
        }
        const numericIds = ids.map((i: any) => parseInt(String(i), 10)).filter(n => !isNaN(n));
        try {
            const requests = await prisma.transactionRequest.findMany({
                where: { id: { in: numericIds }, status: { in: ['PENDING', 'REJECTED'] } },
                select: { id: true, proof: true }
            });

            for (const r of requests) {
                if (r.proof) {
                    try {
                        const filePath = proofPath(r.proof);
                        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
                    } catch (err) {}
                }
            }

            const validIds = requests.map(r => r.id);
            if (validIds.length === 0) {
                return res.json({ success: true, count: 0, msg: 'No eligible pending or rejected requests found to delete.' });
            }

            const result = await prisma.transactionRequest.deleteMany({
                where: { id: { in: validIds } }
            });
            res.json({ success: true, count: result.count, msg: `${result.count} request(s) deleted successfully.` });
        } catch (e) {
            console.error('Batch delete error:', e);
            res.status(500).json({ success: false, msg: 'Failed to batch delete requests.' });
        }
    });

    // Edit a request (admin)
    app.put('/api/request/:id', adminAuthMiddleware, async (req, res) => {
        const id = parseInt(req.params.id, 10);
        if (isNaN(id)) return res.status(400).json({ success: false, msg: 'Invalid id.' });
        const { amount, phone, bankName, status } = req.body || {};

        try {
            const existing = await prisma.transactionRequest.findUnique({ where: { id } });
            if (!existing) return res.status(404).json({ success: false, msg: 'Request not found.' });

            if (existing.status === 'APPROVED') {
                return res.status(400).json({ success: false, msg: 'Approved requests are settled and cannot be edited.' });
            }

            const newAmount = (amount !== undefined && !isNaN(Number(amount)) && Number(amount) > 0)
                ? Number(amount)
                : existing.amount.toNumber();
            const newStatus = status ? String(status).toUpperCase() : existing.status;
            const newPhone = phone !== undefined ? String(phone).trim() : existing.phone;
            const newBank = bankName !== undefined ? String(bankName).trim() : existing.bankName;

            const oldStatus = existing.status;
            const oldAmount = existing.amount.toNumber();
            const txOps: any[] = [];

            if (oldStatus !== newStatus) {
                // Moving from PENDING/REJECTED to APPROVED: apply balance change
                if (newStatus === 'APPROVED' && oldStatus !== 'APPROVED') {
                    if (existing.type === 'deposit') {
                        txOps.push(prisma.user.update({
                            where: { id: existing.userId },
                            data: { balance: { increment: newAmount } }
                        }));
                    } else if (existing.type === 'withdraw') {
                        txOps.push(prisma.user.update({
                            where: { id: existing.userId },
                            data: {
                                balance: { decrement: newAmount },
                                withdrawableBalance: { decrement: newAmount }
                            }
                        }));
                    }
                }
                // Moving from APPROVED to REJECTED/PENDING: revert balance change
                else if (oldStatus === 'APPROVED' && newStatus !== 'APPROVED') {
                    if (existing.type === 'deposit') {
                        txOps.push(prisma.user.update({
                            where: { id: existing.userId },
                            data: { balance: { decrement: oldAmount } }
                        }));
                    } else if (existing.type === 'withdraw') {
                        txOps.push(prisma.user.update({
                            where: { id: existing.userId },
                            data: {
                                balance: { increment: oldAmount },
                                withdrawableBalance: { increment: oldAmount }
                            }
                        }));
                    }
                }
            } else if (newStatus === 'APPROVED' && oldAmount !== newAmount) {
                const diff = newAmount - oldAmount;
                if (existing.type === 'deposit') {
                    txOps.push(prisma.user.update({
                        where: { id: existing.userId },
                        data: { balance: { increment: diff } }
                    }));
                } else if (existing.type === 'withdraw') {
                    txOps.push(prisma.user.update({
                        where: { id: existing.userId },
                        data: {
                            balance: { decrement: diff },
                            withdrawableBalance: { decrement: diff }
                        }
                    }));
                }
            }

            txOps.push(prisma.transactionRequest.update({
                where: { id },
                data: {
                    amount: newAmount,
                    status: newStatus,
                    phone: newPhone,
                    bankName: newBank
                }
            }));

            await prisma.$transaction(txOps);
            res.json({ success: true, msg: `Request #${id} updated successfully.` });
        } catch (e) {
            console.error('Edit request error:', e);
            res.status(500).json({ success: false, msg: 'Failed to update request.' });
        }
    });

    // Batch approve requests (admin)
    app.post('/api/requests/batch-approve', adminAuthMiddleware, async (req, res) => {
        const { ids } = req.body || {};
        if (!Array.isArray(ids) || ids.length === 0) {
            return res.status(400).json({ success: false, msg: 'ids array is required.' });
        }
        const numericIds = ids.map((i: any) => parseInt(String(i), 10)).filter(n => !isNaN(n));
        let approved = 0;
        let failed = 0;

        for (const id of numericIds) {
            try {
                const request = await prisma.transactionRequest.findUnique({ where: { id } });
                if (!request || request.status !== 'PENDING') {
                    failed++;
                    continue;
                }
                if (request.type === 'deposit') {
                    const collectAdminId = await resolveDepositCollectAdminId(request);
                    const approvalRes = await approveDepositRequest({
                        requestId: id,
                        actorName: 'Super Admin',
                        actorAdminId: null,
                        collectAdminId
                    });
                    if (!approvalRes.approved) {
                        failed++;
                        continue;
                    }
                    approved++;
                    await notifyPlayerRequestApproved(request.userId, request.type, request.amount.toNumber(), approvalRes.bonusAwarded);
                    await syncTelegramRequestNotification(id, 'APPROVED', 'Super Admin');
                } else {
                    const user = await prisma.user.findUnique({ where: { id: request.userId } });
                    if (!user || user.balance.toNumber() < request.amount.toNumber()) {
                        failed++;
                        continue;
                    }
                    const currentWithdrawable = user.withdrawableBalance ? user.withdrawableBalance.toNumber() : 0;
                    const newWithdrawable = Math.max(0, currentWithdrawable - request.amount.toNumber());
                    await prisma.$transaction([
                        prisma.user.update({
                            where: { id: request.userId },
                            data: {
                                balance: { decrement: request.amount },
                                withdrawableBalance: { set: newWithdrawable }
                            }
                        }),
                        prisma.transactionRequest.update({
                            where: { id },
                            data: {
                                status: 'APPROVED',
                                processedByName: 'Super Admin',
                                processedByAdminId: null,
                                actionAt: new Date()
                            }
                        })
                    ]);
                    approved++;
                    await notifyPlayerRequestApproved(request.userId, request.type, request.amount.toNumber(), 0);
                    await syncTelegramRequestNotification(id, 'APPROVED', 'Super Admin');
                }
            } catch (err) {
                failed++;
            }
        }
        res.json({ success: true, approvedCount: approved, failedCount: failed, msg: `${approved} approved, ${failed} skipped.` });
    });

    // Batch reject requests (admin)
    app.post('/api/requests/batch-reject', adminAuthMiddleware, async (req, res) => {
        const { ids } = req.body || {};
        if (!Array.isArray(ids) || ids.length === 0) {
            return res.status(400).json({ success: false, msg: 'ids array is required.' });
        }
        const numericIds = ids.map((i: any) => parseInt(String(i), 10)).filter(n => !isNaN(n));
        try {
            const pendingRequests = await prisma.transactionRequest.findMany({
                where: { id: { in: numericIds }, status: 'PENDING' },
                select: { id: true }
            });
            const validIds = pendingRequests.map(r => r.id);
            if (validIds.length === 0) {
                return res.json({ success: true, rejectedCount: 0, msg: '0 request(s) rejected.' });
            }

            const result = await prisma.transactionRequest.updateMany({
                where: { id: { in: validIds } },
                data: {
                    status: 'REJECTED',
                    processedByName: 'Super Admin',
                    processedByAdminId: null,
                    actionAt: new Date()
                }
            });

            for (const id of validIds) {
                await syncTelegramRequestNotification(id, 'REJECTED', 'Super Admin');
            }

            res.json({ success: true, rejectedCount: result.count, msg: `${result.count} request(s) rejected.` });
        } catch (e) {
            console.error('Batch reject error:', e);
            res.status(500).json({ success: false, msg: 'Failed to batch reject requests.' });
        }
    });

    // House Income Game Report & History API
    app.get('/api/admin/income', adminAuthMiddleware, async (req, res) => {
        const period = (req.query.period as string) || 'today';
        const startDate = req.query.startDate as string | undefined;
        const endDate = req.query.endDate as string | undefined;
        const reqFee = req.query.fee !== undefined && req.query.fee !== '' && req.query.fee !== 'all' ? Number(req.query.fee) : undefined;

        const { start, end } = getPeriodRange(period, startDate, endDate);
        const where: any = start ? { createdAt: { gte: start, lte: end } } : {};
        if (reqFee !== undefined && !isNaN(reqFee)) {
            where.fee = reqFee;
        }

        try {
            const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
            const defaultLimit = 100;
            const parsedLimit = parseInt(req.query.limit as string, 10) || defaultLimit;
            const limit = Math.max(1, Math.min(500, parsedLimit));
            const skip = (page - 1) * limit;

            const [totalCount, incomes] = await Promise.all([
                prisma.houseIncome.count({ where }),
                prisma.houseIncome.findMany({
                    where,
                    orderBy: { createdAt: 'desc' },
                    skip,
                    take: limit
                })
            ]);

            // Gather winner usernames and names for both winnerId and winner2Id
            const winnerIds: bigint[] = [];
            for (const i of incomes) {
                if (i.winnerId) winnerIds.push(i.winnerId);
                const w2 = (i as any).winner2Id;
                if (w2) winnerIds.push(w2);
            }
            const uniqueWinnerIds = Array.from(new Set(winnerIds));
            const winners = await prisma.user.findMany({
                where: { id: { in: uniqueWinnerIds } },
                select: { id: true, firstName: true, username: true }
            });
            const winnerMap = new Map<string, { id: string; firstName: string | null; username: string | null }>(
                winners.map(w => [w.id.toString(), { id: w.id.toString(), firstName: w.firstName, username: w.username }])
            );

            let totalPlayers = 0;
            let totalPot = 0;
            let totalWinnerPayout = 0;
            let totalHouseProfit = 0;

            const byLobby: Record<string, { totalGames: number; totalPlayers: number; totalPot: number; totalWinnerPayout: number; totalHouseProfit: number }> = {
                '10': { totalGames: 0, totalPlayers: 0, totalPot: 0, totalWinnerPayout: 0, totalHouseProfit: 0 },
                '20': { totalGames: 0, totalPlayers: 0, totalPot: 0, totalWinnerPayout: 0, totalHouseProfit: 0 }
            };

            const safeIncomes = incomes.map(i => {
                const pot = i.totalCollected.toNumber();
                const payout = i.winnerPayout.toNumber();
                const profit = i.houseProfit.toNumber();
                totalPlayers += i.playerCount;
                totalPot += pot;
                totalWinnerPayout += payout;
                totalHouseProfit += profit;

                const rowFee = (i as any).fee !== undefined && (i as any).fee !== null ? Number((i as any).fee) : (i.playerCount > 0 ? Math.round(pot / i.playerCount) : 10);
                const rowRoom = (i as any).room !== undefined && (i as any).room !== null ? Number((i as any).room) : 1;
                const feeKey = String(rowFee);
                if (!byLobby[feeKey]) {
                    byLobby[feeKey] = { totalGames: 0, totalPlayers: 0, totalPot: 0, totalWinnerPayout: 0, totalHouseProfit: 0 };
                }
                byLobby[feeKey].totalGames++;
                byLobby[feeKey].totalPlayers += i.playerCount;
                byLobby[feeKey].totalPot += pot;
                byLobby[feeKey].totalWinnerPayout += payout;
                byLobby[feeKey].totalHouseProfit += profit;

                const w2Id = (i as any).winner2Id;
                const wCount = (i as any).winnerCount !== undefined ? Number((i as any).winnerCount) : (w2Id ? 2 : (i.winnerId ? 1 : 0));
                const totalJackpot = Math.floor(pot * 0.8);
                const splitPayout = wCount > 0 ? Math.floor(totalJackpot / wCount) : 0;

                const isDbUser1 = i.winnerId ? winnerMap.has(i.winnerId.toString()) : false;
                let winner = isDbUser1 ? winnerMap.get(i.winnerId!.toString()) : null;
                let isBot = false;
                if (!isDbUser1) {
                    if (i.winnerId && (i.winnerId < 0n || i.winnerId >= 9000000000n)) {
                        const prof = gameRooms.botService?.getBotProfileById(i.winnerId);
                        winner = { id: i.winnerId.toString(), firstName: prof?.firstName || 'Bot Player', username: prof?.username || null };
                        isBot = true;
                    } else if (!i.winnerId && wCount > 0) {
                        // Legacy bot win where winnerId was recorded as null
                        winner = { id: 'bot', firstName: 'Bot Player', username: null };
                        isBot = true;
                    }
                }

                const isDbUser2 = w2Id ? winnerMap.has(w2Id.toString()) : false;
                let winner2 = isDbUser2 ? winnerMap.get(w2Id.toString()) : null;
                let isBot2 = false;
                if (!isDbUser2) {
                    if (w2Id && (w2Id < 0n || w2Id >= 9000000000n)) {
                        const prof2 = gameRooms.botService?.getBotProfileById(w2Id);
                        winner2 = { id: w2Id.toString(), firstName: prof2?.firstName || 'Bot Player', username: prof2?.username || null };
                        isBot2 = true;
                    }
                }

                return {
                    id: i.id,
                    gameType: i.gameType,
                    fee: rowFee,
                    room: rowRoom,
                    playerCount: i.playerCount,
                    pot,
                    winnerPayout: payout,
                    splitPayout,
                    winnerCount: wCount,
                    houseProfit: profit,
                    winnerId: i.winnerId ? i.winnerId.toString() : (isBot ? 'bot' : null),
                    winnerName: winner?.firstName || null,
                    winnerUsername: winner?.username || null,
                    isBot,
                    winner2Id: w2Id ? w2Id.toString() : null,
                    winner2Name: winner2?.firstName || null,
                    winner2Username: winner2?.username || null,
                    isBot2,
                    createdAt: i.createdAt
                };
            });

            const totalPages = Math.max(1, Math.ceil(totalCount / limit));

            res.json({
                period,
                start,
                end,
                filterFee: reqFee ?? null,
                page,
                limit,
                totalGames: totalCount,
                totalPages,
                summary: {
                    totalGames: incomes.length,
                    totalPeriodGames: totalCount,
                    totalPlayers,
                    totalPot,
                    totalWinnerPayout,
                    totalHouseProfit
                },
                byLobby,
                incomes: safeIncomes
            });
        } catch (e) {
            console.error('House income fetch error:', e);
            res.status(500).json({ error: 'Failed to fetch house income data.' });
        }
    });

    // Financial Summary filtered by period (Default: today)
    app.get('/api/admin/financial-summary', adminAuthMiddleware, async (req, res) => {
        const period = (req.query.period as string) || 'today';
        const startDate = req.query.startDate as string | undefined;
        const endDate = req.query.endDate as string | undefined;

        const { start, end } = getPeriodRange(period, startDate, endDate);
        const dateFilter = start ? { createdAt: { gte: start, lte: end } } : {};

        try {
            const [depAgg, wdrAgg, incAgg, newUsers, pendingCount, allUsersCount, allBalanceAgg] = await Promise.all([
                prisma.transactionRequest.aggregate({
                    where: { type: 'deposit', status: 'APPROVED', ...dateFilter },
                    _sum: { amount: true },
                    _count: true
                }),
                prisma.transactionRequest.aggregate({
                    where: { type: 'withdraw', status: 'APPROVED', ...dateFilter },
                    _sum: { amount: true },
                    _count: true
                }),
                prisma.houseIncome.aggregate({
                    where: dateFilter,
                    _sum: { totalCollected: true, winnerPayout: true, houseProfit: true },
                    _count: true
                }),
                prisma.user.count({ where: dateFilter }),
                prisma.transactionRequest.count({ where: { status: 'PENDING' } }),
                prisma.user.count(),
                prisma.user.aggregate({ _sum: { balance: true } })
            ]);

            const totalDeposits = depAgg._sum.amount ? depAgg._sum.amount.toNumber() : 0;
            const totalWithdrawals = wdrAgg._sum.amount ? wdrAgg._sum.amount.toNumber() : 0;
            const netCashFlow = totalDeposits - totalWithdrawals;

            const totalPot = incAgg._sum.totalCollected ? incAgg._sum.totalCollected.toNumber() : 0;
            const totalWinnerPayout = incAgg._sum.winnerPayout ? incAgg._sum.winnerPayout.toNumber() : 0;
            const totalHouseProfit = incAgg._sum.houseProfit ? incAgg._sum.houseProfit.toNumber() : 0;
            const totalGames = incAgg._count || 0;

            const totalPlayerBalance = allBalanceAgg._sum.balance ? allBalanceAgg._sum.balance.toNumber() : 0;

            res.json({
                period,
                start,
                end,
                totalDeposits,
                depositsCount: depAgg._count,
                totalWithdrawals,
                withdrawalsCount: wdrAgg._count,
                netCashFlow,
                totalHouseProfit,
                totalPot,
                totalWinnerPayout,
                totalGames,
                newUsers,
                totalUsers: allUsersCount,
                totalPlayerBalance,
                pendingCount
            });
        } catch (e) {
            console.error('Financial summary error:', e);
            res.status(500).json({ error: 'Failed to calculate financial summary.' });
        }
    });

    async function getEthioDayCashSnapshot(dateKey: string): Promise<{ systemDeposits: number; systemWithdrawals: number; systemNetFlow: number }> {
        const dayStart = new Date(`${dateKey}T00:00:00+03:00`);
        const dayEnd = new Date(dayStart.getTime() + 86400000);
        const [depAgg, wdrAgg] = await Promise.all([
            prisma.transactionRequest.aggregate({
                where: { type: 'deposit', status: 'APPROVED', createdAt: { gte: dayStart, lt: dayEnd } },
                _sum: { amount: true }
            }),
            prisma.transactionRequest.aggregate({
                where: { type: 'withdraw', status: 'APPROVED', createdAt: { gte: dayStart, lt: dayEnd } },
                _sum: { amount: true }
            })
        ]);
        const systemDeposits = depAgg._sum.amount ? depAgg._sum.amount.toNumber() : 0;
        const systemWithdrawals = wdrAgg._sum.amount ? wdrAgg._sum.amount.toNumber() : 0;
        return { systemDeposits, systemWithdrawals, systemNetFlow: systemDeposits - systemWithdrawals };
    }

    function getTodayEthioDateKey(): string {
        return new Date(Date.now() + 3 * 3600000).toISOString().slice(0, 10);
    }

    // Daily Net Income List & Reconciliation API
    app.get('/api/admin/daily-income', adminAuthMiddleware, async (_req, res) => {
        try {
            const todayKey = getTodayEthioDateKey();
            const [records, todaySnapshot] = await Promise.all([
                prisma.dailyIncomeRecord.findMany({ orderBy: { dateKey: 'desc' }, take: 365 }),
                getEthioDayCashSnapshot(todayKey)
            ]);
            const serialized = records.map(r => ({
                id: r.id,
                dateKey: r.dateKey,
                actualNetIncome: r.actualNetIncome.toNumber(),
                systemDeposits: r.systemDeposits.toNumber(),
                systemWithdrawals: r.systemWithdrawals.toNumber(),
                adjustmentAmount: r.adjustmentAmount.toNumber(),
                note: r.note || '',
                updatedAt: r.updatedAt.toISOString()
            }));
            const totalActualNetIncome = serialized.reduce((sum, r) => sum + r.actualNetIncome, 0);
            res.json({
                success: true,
                todayKey,
                todaySnapshot,
                summary: {
                    totalSavedDays: serialized.length,
                    totalActualNetIncome
                },
                records: serialized
            });
        } catch (e: any) {
            res.status(500).json({ success: false, msg: e?.message || 'Failed to load daily net income records.' });
        }
    });

    app.post('/api/admin/daily-income', adminAuthMiddleware, async (req, res) => {
        const { dateKey, actualNetIncome, adjustmentAmount, note } = req.body || {};
        if (!dateKey || !/^\d{4}-\d{2}-\d{2}$/.test(String(dateKey))) {
            return res.status(400).json({ success: false, msg: 'Valid dateKey (YYYY-MM-DD) is required.' });
        }
        const actualNum = Number(actualNetIncome);
        if (actualNetIncome === '' || actualNetIncome === undefined || isNaN(actualNum)) {
            return res.status(400).json({ success: false, msg: 'Valid actualNetIncome number is required.' });
        }
        const adjNum = adjustmentAmount !== undefined && adjustmentAmount !== '' && !isNaN(Number(adjustmentAmount))
            ? Number(adjustmentAmount)
            : 0;
        const cleanNote = note ? String(note).trim().slice(0, 500) : null;

        try {
            const snap = await getEthioDayCashSnapshot(String(dateKey));
            const saved = await prisma.dailyIncomeRecord.upsert({
                where: { dateKey: String(dateKey) },
                update: {
                    actualNetIncome: actualNum,
                    systemDeposits: snap.systemDeposits,
                    systemWithdrawals: snap.systemWithdrawals,
                    adjustmentAmount: adjNum,
                    note: cleanNote
                },
                create: {
                    dateKey: String(dateKey),
                    actualNetIncome: actualNum,
                    systemDeposits: snap.systemDeposits,
                    systemWithdrawals: snap.systemWithdrawals,
                    adjustmentAmount: adjNum,
                    note: cleanNote
                }
            });
            res.json({
                success: true,
                record: {
                    id: saved.id,
                    dateKey: saved.dateKey,
                    actualNetIncome: saved.actualNetIncome.toNumber(),
                    systemDeposits: saved.systemDeposits.toNumber(),
                    systemWithdrawals: saved.systemWithdrawals.toNumber(),
                    adjustmentAmount: saved.adjustmentAmount.toNumber(),
                    note: saved.note || '',
                    updatedAt: saved.updatedAt.toISOString()
                }
            });
        } catch (e: any) {
            res.status(500).json({ success: false, msg: e?.message || 'Failed to save daily net income.' });
        }
    });

    app.delete('/api/admin/daily-income/:id', adminAuthMiddleware, async (req, res) => {
        const id = parseInt(req.params.id, 10);
        if (isNaN(id)) return res.status(400).json({ success: false, msg: 'Invalid record id.' });
        try {
            await prisma.dailyIncomeRecord.delete({ where: { id } });
            res.json({ success: true });
        } catch (e: any) {
            res.status(500).json({ success: false, msg: e?.message || 'Failed to delete daily income record.' });
        }
    });


    // Admin dashboard stats (totals, growth, pending)
    app.get('/api/admin/stats', adminAuthMiddleware, async (req, res) => {
        try {
            const now = new Date();
            const weekAgo = new Date(now.getTime() - 7 * 86400000);
            const twoWeeksAgo = new Date(now.getTime() - 14 * 86400000);

            const [users, newUsers, prevUsers, depAgg, wdrAgg, pendCount, allReq] = await Promise.all([
                prisma.user.count(),
                prisma.user.count({ where: { createdAt: { gte: weekAgo } } }),
                prisma.user.count({ where: { createdAt: { gte: twoWeeksAgo, lt: weekAgo } } }),
                prisma.transactionRequest.aggregate({
                    where: { type: 'deposit', status: 'APPROVED' },
                    _sum: { amount: true },
                    _count: true
                }),
                prisma.transactionRequest.aggregate({
                    where: { type: 'withdraw', status: 'APPROVED' },
                    _sum: { amount: true },
                    _count: true
                }),
                prisma.transactionRequest.count({ where: { status: 'PENDING' } }),
                prisma.transactionRequest.findMany({ select: { type: true, status: true } })
            ]);

            const totalDeposits = depAgg._sum.amount ? Number(depAgg._sum.amount) : 0;
            const totalWithdrawals = wdrAgg._sum.amount ? Number(wdrAgg._sum.amount) : 0;
            const net = totalDeposits - totalWithdrawals;

            const statusCounts = { PENDING: 0, APPROVED: 0, REJECTED: 0 };
            for (const r of allReq) statusCounts[r.status] = (statusCounts[r.status] || 0) + 1;

            const depStatus = { PENDING: 0, APPROVED: 0, REJECTED: 0 };
            const wdrStatus = { PENDING: 0, APPROVED: 0, REJECTED: 0 };
            for (const r of allReq) {
                if (r.type === 'deposit') depStatus[r.status] = (depStatus[r.status] || 0) + 1;
                else wdrStatus[r.status] = (wdrStatus[r.status] || 0) + 1;
            }

            // User growth rate: % increase vs previous 7 days (this week vs last week)
            const growthRate = prevUsers > 0 ? Math.round(((newUsers - prevUsers) / prevUsers) * 100) :
                (newUsers > 0 ? 100 : 0);

            const balAgg = await prisma.user.aggregate({ _sum: { balance: true } });
            const totalBalance = balAgg._sum.balance ? Number(balAgg._sum.balance) : 0;

            res.json({
                users, newUsers, prevUsers, growthRate,
                totalDeposits, totalWithdrawals, net, totalBalance,
                pendingCount: pendCount,
                depositsCount: depAgg._count, withdrawalsCount: wdrAgg._count,
                statusCounts, depStatus, wdrStatus
            });
        } catch (e) {
            console.error('Admin stats error:', e);
            res.status(500).json({ error: 'Failed to load stats.' });
        }
    });

    // Admin Broadcast API (send image + caption or text to all registered users)
    async function broadcastMessageToAllUsers(messageText: string, imageUrl?: string) {
        const users = await prisma.user.findMany({ select: { id: true } });
        let sent = 0;
        let failed = 0;

        for (const u of users) {
            try {
                const userKb = new InlineKeyboard()
                    .webApp('🎮 ይጫወቱ', `${config.BINGO_APP_URL}/index.html?userId=${u.id.toString()}`).row()
                    .text('💰 ገንዘብ አስገባ', 'menu_deposit').row();

                if (config.CHANNEL_URL) userKb.url('📣 Channel', config.CHANNEL_URL);
                userKb.text('✍️ Feedback', 'menu_feedback');

                if (imageUrl) {
                    await bot.api.sendPhoto(Number(u.id), imageUrl.trim(), {
                        caption: messageText,
                        parse_mode: 'Markdown',
                        reply_markup: userKb
                    }).catch(async () => {
                        await bot.api.sendPhoto(Number(u.id), imageUrl.trim(), {
                            caption: messageText,
                            reply_markup: userKb
                        });
                    });
                } else {
                    await bot.api.sendMessage(Number(u.id), messageText, {
                        parse_mode: 'Markdown',
                        reply_markup: userKb
                    }).catch(async () => {
                        await bot.api.sendMessage(Number(u.id), messageText, {
                            reply_markup: userKb
                        });
                    });
                }
                sent++;
                await new Promise(r => setTimeout(r, 35));
            } catch {
                failed++;
            }
        }
        return { sent, failed, totalUsers: users.length };
    }

    app.post('/api/admin/broadcast', adminAuthMiddleware, async (req, res) => {
        const { imageUrl, caption, text } = req.body;
        const messageText = (caption || text || '').trim();

        if (!messageText && !imageUrl) {
            return res.status(400).json({ success: false, msg: 'Please provide text, a caption, or an image URL.' });
        }

        try {
            const result = await broadcastMessageToAllUsers(messageText, imageUrl);
            res.json({ success: true, ...result });
        } catch (e) {
            console.error('API broadcast error:', e);
            res.status(500).json({ success: false, msg: 'Broadcast failed.' });
        }
    });

    // Caller Voice Admin API
    app.get('/api/admin/voice', adminAuthMiddleware, (_req, res) => {
        res.json({ success: true, voice: gameRooms.getCallerVoice() });
    });

    app.post('/api/admin/voice', adminAuthMiddleware, (req, res) => {
        const { voice } = req.body || {};
        if (voice !== 'male' && voice !== 'female') {
            return res.status(400).json({ success: false, msg: 'Invalid voice option. Must be "male" or "female".' });
        }
        gameRooms.setCallerVoice(voice);
        console.log(`[Admin] Caller voice changed to "${voice}" by admin`);
        res.json({ success: true, voice: gameRooms.getCallerVoice() });
    });

    // Minimum Calls to Win Admin API
    app.get('/api/admin/win-call-threshold', adminAuthMiddleware, (_req, res) => {
        res.json({ success: true, minCallToWin: gameRooms.getMinCallToWin() });
    });

    app.post('/api/admin/win-call-threshold', adminAuthMiddleware, (req, res) => {
        const { minCallToWin } = req.body || {};
        const parsed = Number(minCallToWin);
        if (isNaN(parsed) || parsed < 4 || parsed > 50) {
            return res.status(400).json({
                success: false,
                msg: 'Invalid minimum calls value. Must be a number between 4 and 50.'
            });
        }
        gameRooms.setMinCallToWin(parsed);
        console.log(`[Admin] Minimum calls to win threshold updated to ${gameRooms.getMinCallToWin()} by admin`);
        res.json({ success: true, minCallToWin: gameRooms.getMinCallToWin() });
    });

    // Winner Selection & Outcome Steering Admin API
    app.get('/api/admin/winner-selection', adminAuthMiddleware, (_req, res) => {
        res.json({ success: true, winnerSelection: gameRooms.getWinnerSelection() });
    });

    app.post('/api/admin/winner-selection', adminAuthMiddleware, (req, res) => {
        const { winnerSelection } = req.body || {};
        if (!WINNER_SELECTION_MODES.includes(winnerSelection)) {
            return res.status(400).json({
                success: false,
                msg: 'Invalid winner selection mode. Must be "natural", "real_players", "house", or "shared_split".'
            });
        }
        gameRooms.setWinnerSelection(winnerSelection);
        console.log(`[Admin] 🏆 Winner selection mode updated to "${winnerSelection}" by admin`);
        res.json({ success: true, winnerSelection: gameRooms.getWinnerSelection() });
    });

    // Promotional Bonus Admin API
    app.get('/api/admin/bonus', adminAuthMiddleware, (_req, res) => {
        res.json({
            success: true,
            newUserBonus: getNewUserBonus(),
            referralBonus: getReferralBonus()
        });
    });

    app.post('/api/admin/bonus', adminAuthMiddleware, (req, res) => {
        const { newUserBonus, referralBonus } = req.body || {};
        const parsedNewUser = Number(newUserBonus);
        const parsedReferral = Number(referralBonus);

        if (isNaN(parsedNewUser) || parsedNewUser < 0 || isNaN(parsedReferral) || parsedReferral < 0) {
            return res.status(400).json({
                success: false,
                msg: 'Invalid bonus values. Both must be numbers greater than or equal to 0.'
            });
        }

        try {
            const updated = setBonusSettings(parsedNewUser, parsedReferral);
            console.log(`[Admin] Promotional bonus updated: Welcome=${updated.newUserBonus} Birr, Referral=${updated.referralBonus} Birr`);
            res.json({
                success: true,
                newUserBonus: updated.newUserBonus,
                referralBonus: updated.referralBonus
            });
        } catch (e: any) {
            res.status(500).json({ success: false, msg: e?.message || 'Failed to save bonus settings' });
        }
    });

    // Deposit Bonus Tiers Admin API
    app.get('/api/admin/deposit-bonus-tiers', adminAuthMiddleware, (_req, res) => {
        res.json({ success: true, ...getDepositBonusConfig() });
    });

    app.post('/api/admin/deposit-bonus-tiers', adminAuthMiddleware, (req, res) => {
        const { enabled, tiers } = req.body || {};
        if (!Array.isArray(tiers)) {
            return res.status(400).json({ success: false, msg: 'tiers must be an array of { minAmount, bonusAmount }.' });
        }
        try {
            const updated = setDepositBonusConfig(Boolean(enabled), tiers);
            console.log(`[Admin] Deposit bonus tiers updated: enabled=${updated.enabled}, count=${updated.tiers.length}`);
            res.json({ success: true, ...updated });
        } catch (e: any) {
            res.status(400).json({ success: false, msg: e?.message || 'Failed to save deposit bonus tiers.' });
        }
    });

    // Scheduled Join-Game Promo Campaigns Admin API
    app.get('/api/admin/promo-campaigns', adminAuthMiddleware, async (_req, res) => {
        try {
            const campaigns = await prisma.promoCampaign.findMany({
                orderBy: { createdAt: 'desc' },
                take: 50,
                include: { _count: { select: { claims: true } } }
            });
            res.json({
                success: true,
                campaigns: campaigns.map(c => ({
                    id: c.id,
                    title: c.title,
                    bonusAmount: c.bonusAmount.toNumber(),
                    startsAt: c.startsAt.toISOString(),
                    endsAt: c.endsAt.toISOString(),
                    stakeFilter: c.stakeFilter,
                    isActive: c.isActive,
                    claimsCount: c._count.claims,
                    createdAt: c.createdAt.toISOString()
                }))
            });
        } catch (e: any) {
            res.status(500).json({ success: false, msg: e?.message || 'Failed to load promo campaigns.' });
        }
    });

    app.post('/api/admin/promo-campaigns', adminAuthMiddleware, async (req, res) => {
        const { title, bonusAmount, startsAt, endsAt, stakeFilter } = req.body || {};
        const parsedBonus = Number(bonusAmount);
        const start = new Date(startsAt);
        const end = new Date(endsAt);

        if (!title || !String(title).trim()) {
            return res.status(400).json({ success: false, msg: 'Campaign title is required.' });
        }
        if (isNaN(parsedBonus) || parsedBonus <= 0) {
            return res.status(400).json({ success: false, msg: 'Bonus amount must be greater than 0.' });
        }
        if (isNaN(start.getTime()) || isNaN(end.getTime()) || end <= start) {
            return res.status(400).json({ success: false, msg: 'Valid start and end timestamps are required (end must be after start).' });
        }
        const stakeNum = (stakeFilter !== null && stakeFilter !== undefined && stakeFilter !== '' && Number(stakeFilter) > 0)
            ? parseInt(String(stakeFilter), 10)
            : null;

        try {
            const created = await prisma.promoCampaign.create({
                data: {
                    title: String(title).trim(),
                    bonusAmount: Math.floor(parsedBonus),
                    startsAt: start,
                    endsAt: end,
                    stakeFilter: stakeNum,
                    isActive: true
                }
            });
            res.json({
                success: true,
                campaign: {
                    id: created.id,
                    title: created.title,
                    bonusAmount: created.bonusAmount.toNumber(),
                    startsAt: created.startsAt.toISOString(),
                    endsAt: created.endsAt.toISOString(),
                    stakeFilter: created.stakeFilter,
                    isActive: created.isActive,
                    claimsCount: 0,
                    createdAt: created.createdAt.toISOString()
                }
            });
        } catch (e: any) {
            res.status(500).json({ success: false, msg: e?.message || 'Failed to create promo campaign.' });
        }
    });

    app.get('/api/admin/promo-campaigns/:id/claims', adminAuthMiddleware, async (req, res) => {
        const id = parseInt(req.params.id, 10);
        if (isNaN(id)) return res.status(400).json({ success: false, msg: 'Invalid campaign id.' });
        try {
            const campaign = await prisma.promoCampaign.findUnique({ where: { id } });
            if (!campaign) return res.status(404).json({ success: false, msg: 'Campaign not found.' });

            const claims = await prisma.promoBonusClaim.findMany({
                where: { campaignId: id },
                orderBy: { claimedAt: 'desc' }
            });

            const userIds = Array.from(new Set(claims.map(c => c.userId)));
            const users = userIds.length > 0
                ? await prisma.user.findMany({
                    where: { id: { in: userIds } },
                    select: { id: true, firstName: true, lastName: true, username: true, phone: true }
                })
                : [];
            const userMap = new Map(users.map(u => [u.id.toString(), u]));

            res.json({
                success: true,
                campaign: {
                    id: campaign.id,
                    title: campaign.title,
                    bonusAmount: campaign.bonusAmount.toNumber(),
                    startsAt: campaign.startsAt.toISOString(),
                    endsAt: campaign.endsAt.toISOString(),
                    stakeFilter: campaign.stakeFilter
                },
                totalClaims: claims.length,
                claims: claims.map(c => {
                    const u = userMap.get(c.userId.toString());
                    const fullName = [u?.firstName, u?.lastName].filter(Boolean).join(' ').trim() || 'Player';
                    return {
                        id: c.id,
                        userId: c.userId.toString(),
                        name: fullName,
                        username: u?.username || null,
                        phone: u?.phone || null,
                        amount: c.amount.toNumber(),
                        claimedAt: c.claimedAt.toISOString()
                    };
                })
            });
        } catch (e: any) {
            res.status(500).json({ success: false, msg: e?.message || 'Failed to load campaign claims.' });
        }
    });

    app.patch('/api/admin/promo-campaigns/:id/toggle', adminAuthMiddleware, async (req, res) => {
        const id = parseInt(req.params.id, 10);
        if (isNaN(id)) return res.status(400).json({ success: false, msg: 'Invalid campaign id.' });
        try {
            const existing = await prisma.promoCampaign.findUnique({ where: { id } });
            if (!existing) return res.status(404).json({ success: false, msg: 'Campaign not found.' });
            const updated = await prisma.promoCampaign.update({
                where: { id },
                data: { isActive: !existing.isActive }
            });
            res.json({ success: true, isActive: updated.isActive });
        } catch (e: any) {
            res.status(500).json({ success: false, msg: e?.message || 'Failed to toggle campaign.' });
        }
    });

    app.delete('/api/admin/promo-campaigns/:id', adminAuthMiddleware, async (req, res) => {
        const id = parseInt(req.params.id, 10);
        if (isNaN(id)) return res.status(400).json({ success: false, msg: 'Invalid campaign id.' });
        try {
            await prisma.promoCampaign.delete({ where: { id } });
            res.json({ success: true });
        } catch (e: any) {
            res.status(500).json({ success: false, msg: e?.message || 'Failed to delete campaign.' });
        }
    });

    app.post('/api/admin/promo-campaigns/:id/broadcast', adminAuthMiddleware, async (req, res) => {
        const id = parseInt(req.params.id, 10);
        if (isNaN(id)) return res.status(400).json({ success: false, msg: 'Invalid campaign id.' });
        try {
            const campaign = await prisma.promoCampaign.findUnique({ where: { id } });
            if (!campaign) return res.status(404).json({ success: false, msg: 'Campaign not found.' });

            const customMessage = req.body?.message ? String(req.body.message).trim() : '';
            const fmtOpts: Intl.DateTimeFormatOptions = {
                year: 'numeric',
                month: '2-digit',
                day: '2-digit',
                hour: '2-digit',
                minute: '2-digit',
                hour12: false
            };
            const startStr = campaign.startsAt.toLocaleString('en-US', fmtOpts);
            const endStr = campaign.endsAt.toLocaleString('en-US', fmtOpts);
            const stakeNote = campaign.stakeFilter ? ` (${campaign.stakeFilter} Birr Room)` : '';
            const defaultMsg =
                `🎁 *${campaign.title}*${stakeNote}\n\n` +
                `Join the game between *${startStr}* and *${endStr}* to receive a *${campaign.bonusAmount.toNumber()} Birr Bonus*!\n` +
                `⚡ _One-time bonus per player during this event window._`;

            const result = await broadcastMessageToAllUsers(customMessage || defaultMsg);
            res.json({ success: true, ...result });
        } catch (e: any) {
            res.status(500).json({ success: false, msg: e?.message || 'Failed to broadcast promo campaign.' });
        }
    });

    // Virtual Players (Bot System) Admin Endpoints
    app.get('/api/admin/bots', adminAuthMiddleware, (_req, res) => {
        const settings = gameRooms.botService.getSettings();
        let totalActiveBots = 0;
        const byRoom: Record<string, number> = {};
        const byFee: Record<string, number> = { '10': 0, '20': 0 };
        for (const gm of gameRooms.roomsList()) {
            const count = gm.players.filter(p => p.isBot).length;
            totalActiveBots += count;
            byRoom[`${gm.fee}-${gm.room}`] = count;
            byFee[String(gm.fee)] = (byFee[String(gm.fee)] || 0) + count;
        }
        res.json({
            success: true,
            settings,
            totalActiveBots,
            byRoom,
            byFee,
            activeTargets: gameRooms.botService.getActiveTargets()
        });
    });

    app.post('/api/admin/bots/settings', adminAuthMiddleware, (req, res) => {
        try {
            const updated = gameRooms.botService.updateSettings(req.body || {});
            console.log('[Admin] Bot settings updated:', updated);
            res.json({ success: true, settings: updated });
        } catch (e: any) {
            res.status(500).json({ success: false, msg: e?.message || 'Failed to update bot settings' });
        }
    });

    app.post('/api/admin/bots/inject', adminAuthMiddleware, async (req, res) => {
        const { fee = 10, room = 1, count = 5 } = req.body || {};
        const parsedFee = Number(fee) || 10;
        const parsedRoom = Number(room) || 1;
        const parsedCount = Math.max(1, Math.min(100, Number(count) || 5));

        const gm = gameRooms.getRoom(parsedFee, parsedRoom);
        if (gm.state !== 'WAITING') {
            return res.status(400).json({ success: false, msg: 'Cannot add bots while game is playing. Wait for waiting lobby.' });
        }

        const added = await gameRooms.botService.injectBots(gm, parsedCount, parsedFee);
        res.json({
            success: true,
            msg: `Successfully added ${added} fake players to ${parsedFee} Birr room!`,
            added,
            totalPlayers: gm.players.length
        });
    });

    app.post('/api/admin/bots/clear', adminAuthMiddleware, (req, res) => {
        const { fee = 10, room = 1 } = req.body || {};
        const parsedFee = Number(fee) || 10;
        const parsedRoom = Number(room) || 1;

        const gm = gameRooms.getRoom(parsedFee, parsedRoom);
        const removed = gameRooms.botService.clearBots(gm);
        res.json({
            success: true,
            msg: `Cleared ${removed} fake players from ${parsedFee} Birr room.`,
            removed,
            totalPlayers: gm.players.length
        });
    });

    // Database Disaster Recovery: Get latest backup status
    app.get('/api/admin/database/status', adminAuthMiddleware, async (_req, res) => {
        try {
            const info = await getLatestBackupInfo();
            res.json({ success: true, info });
        } catch (e: any) {
            res.status(500).json({ success: false, error: e?.message || 'Failed to check backup status' });
        }
    });

    // Database Disaster Recovery: 1-Click Dump & Download
    // Overwrites backups/latest_neon_backup.sql on server (zero storage bloat)
    // Streams timestamped file to client for local storage
    app.get('/api/admin/database/dump', adminAuthMiddleware, async (_req, res) => {
        try {
            console.log('[Admin Backup] Starting database dump...');
            const backup = await generateDatabaseBackup();
            console.log(`[Admin Backup] Completed dump: ${backup.clientFilename} (${backup.size} bytes)`);

            res.setHeader('Content-Type', 'application/sql');
            res.setHeader('Content-Disposition', `attachment; filename="${backup.clientFilename}"`);
            res.setHeader('X-Backup-Size', backup.size.toString());
            res.setHeader('X-Backup-Timestamp', backup.timestamp);

            res.download(backup.filePath, backup.clientFilename, (err) => {
                if (err && !res.headersSent) {
                    res.status(500).json({ success: false, error: 'Failed to stream backup file' });
                }
            });
        } catch (e: any) {
            console.error('[Admin Backup Error]', e);
            if (!res.headersSent) {
                res.status(500).json({ success: false, error: e?.message || 'Database dump failed' });
            }
        }
    });

    // Board Numbers Reshuffle Status
    app.get('/api/admin/boards/shuffle', adminAuthMiddleware, (_req, res) => {
        res.json({
            success: true,
            ...getBoardShuffleStatus()
        });
    });

    // 1-Click Manual Board Reshuffle
    app.post('/api/admin/boards/shuffle', adminAuthMiddleware, (_req, res) => {
        try {
            const result = reshuffleBoards();
            for (const gm of gameRooms.roomsList()) {
                gm.broadcastSSE('boards', {
                    boards: gm.getBoards(),
                    players: gm.players.length,
                    boardCount: gm.getTotalBoards(),
                    pot: gm.getPot(),
                    shuffleSeed: result.seed
                });
            }
            res.json({
                success: true,
                newSeed: result.seed,
                timestamp: result.timestamp,
                ...getBoardShuffleStatus(),
                msg: 'All 500 boards have been successfully reshuffled with new numbers!'
            });
        } catch (e: any) {
            res.status(500).json({ success: false, error: e?.message || 'Failed to reshuffle boards' });
        }
    });

    // Save Auto-Reshuffle Mode Setting
    app.post('/api/admin/boards/auto-shuffle-settings', adminAuthMiddleware, (req, res) => {
        try {
            const { autoReshuffle } = req.body || {};
            if (!['off', 'every_game', 'every_5', 'every_10'].includes(autoReshuffle)) {
                return res.status(400).json({ success: false, error: 'Invalid autoReshuffle mode' });
            }
            setAutoReshuffleSetting(autoReshuffle);
            res.json({
                success: true,
                ...getBoardShuffleStatus(),
                msg: 'Auto-reshuffle setting saved successfully!'
            });
        } catch (e: any) {
            res.status(500).json({ success: false, error: e?.message || 'Failed to save auto-reshuffle setting' });
        }
    });

    app.listen(Number(config.PORT), '0.0.0.0', () => {
        console.log(`Admin server running on http://0.0.0.0:${config.PORT}`);
    });
}