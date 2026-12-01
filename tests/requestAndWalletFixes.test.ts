import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

test('Request notifications, wallet guards, and Render/Fly cleanup checks', async (t) => {
    const adminServerSrc = fs.readFileSync(path.join(process.cwd(), 'src/adminServer.ts'), 'utf8');
    const botSrc = fs.readFileSync(path.join(process.cwd(), 'src/bot.ts'), 'utf8');
    const walletHtml = fs.readFileSync(path.join(process.cwd(), 'src/public/wallet.html'), 'utf8');
    const depositHtml = fs.readFileSync(path.join(process.cwd(), 'src/public/deposit.html'), 'utf8');
    const withdrawHtml = fs.readFileSync(path.join(process.cwd(), 'src/public/withdraw.html'), 'utf8');

    await t.test('1. notifyAdminNewRequest uses userId fallback instead of request id', () => {
        assert.ok(
            !adminServerSrc.includes('u?.username || id'),
            'notifyAdminNewRequest must not fall back to request id when username is missing'
        );
        assert.ok(
            adminServerSrc.includes('ID: \\`${userId}\\`'),
            'notifyAdminNewRequest must fall back to userId when username is missing'
        );
    });

    await t.test('2. /api/requests keeps all PENDING requests visible in default today view', () => {
        assert.ok(
            adminServerSrc.includes("where.OR = [{ status: 'PENDING' }, dateCond]"),
            '/api/requests must keep PENDING requests visible in default today view'
        );
    });

    await t.test('3. Telegram /requests messages are tracked in tgNotifications for dashboard sync', () => {
        assert.ok(
            botSrc.includes('async function appendTgNotification('),
            'bot.ts must define appendTgNotification'
        );
        assert.ok(
            botSrc.includes('await appendTgNotification(r.id,'),
            'sendRequestsPage must register sent /requests messages for syncTelegramRequestNotification'
        );
    });

    await t.test('4. wallet.html, deposit.html, and withdraw.html guard !lobRes.ok and preserve token', () => {
        assert.ok(walletHtml.includes('if (!lobRes.ok)'), 'wallet.html must check lobRes.ok before rendering balance');
        assert.ok(walletHtml.includes('encodeURIComponent(token)'), 'wallet.html must preserve token across navigation');
        assert.ok(depositHtml.includes('if (!lobRes.ok)'), 'deposit.html must check lobRes.ok before rendering balance');
        assert.ok(withdrawHtml.includes('if (!lobRes.ok)'), 'withdraw.html must check lobRes.ok before rendering balance');
    });

    await t.test('5. Render and Fly.io deployment artifacts are removed', () => {
        const root = process.cwd();
        for (const file of ['render.yaml', 'fly.toml', 'deploy-fly.sh', 'deploy.sh', 'logs.sh']) {
            assert.equal(fs.existsSync(path.join(root, file)), false, `${file} should be removed`);
        }
    });
});
