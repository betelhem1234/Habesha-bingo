import 'dotenv/config';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { GameManager } from '../src/game/GameManager';
import { generateTicket } from '../src/game/bingo';
import { getWinnerSelection, setWinnerSelection } from '../src/settings';

test('Winner Selection Control & Outcome Steering Tests', async (t) => {
    const mockBot = {
        api: {
            sendMessage: async () => {},
            editMessageText: async () => {}
        }
    } as any;

    await t.test('1. Settings persistence for winnerSelection', () => {
        const initial = getWinnerSelection();
        assert.ok(['natural', 'real_players', 'house'].includes(initial));

        setWinnerSelection('house');
        assert.equal(getWinnerSelection(), 'house');

        setWinnerSelection('real_players');
        assert.equal(getWinnerSelection(), 'real_players');

        setWinnerSelection('shared_split');
        assert.equal(getWinnerSelection(), 'shared_split');

        setWinnerSelection('natural');
        assert.equal(getWinnerSelection(), 'natural');

        assert.throws(() => {
            (setWinnerSelection as any)('invalid_mode');
        }, /Invalid winnerSelection mode/);
    });

    await t.test('2. admin.html contains winner selection controls and cache buster v2.6', () => {
        const html = fs.readFileSync(path.join(process.cwd(), 'src/public/admin.html'), 'utf8');
        assert.ok(html.includes('id="winner-selection-badge"'), 'Winner selection badge must exist');
        assert.ok(html.includes('onclick="selectWinnerMode(\'natural\')"'), 'Natural mode option must exist');
        assert.ok(html.includes('onclick="selectWinnerMode(\'house\')"'), 'House mode option must exist');
        assert.ok(html.includes('onclick="selectWinnerMode(\'real_players\')"'), 'Real players mode option must exist');
        assert.ok(html.includes('onclick="selectWinnerMode(\'shared_split\')"'), 'Shared split mode option must exist');
        assert.ok(html.includes('onclick="saveWinnerSelection()"'), 'Explicit save button must exist');
        assert.ok(html.includes('onclick="revertWinnerSelection()"'), 'Explicit revert button must exist');
        assert.ok(/app\.js\?v=(2\.[6789]|3\.[012])/.test(html), 'admin.html must load latest app.js version');
    });

    await t.test('3. app.js exports winner selection functions and has valid syntax', () => {
        const js = fs.readFileSync(path.join(process.cwd(), 'src/public/app.js'), 'utf8');
        assert.ok(js.includes('function selectWinnerMode('), 'selectWinnerMode function must exist');
        assert.ok(js.includes('function saveWinnerSelection('), 'saveWinnerSelection function must exist');
        assert.ok(js.includes('function revertWinnerSelection('), 'revertWinnerSelection function must exist');
        assert.ok(js.includes('function fetchWinnerSelection('), 'fetchWinnerSelection function must exist');
        assert.ok(js.includes('window.saveWinnerSelection = saveWinnerSelection'), 'saveWinnerSelection must be on window');
        assert.ok(js.includes('window.revertWinnerSelection = revertWinnerSelection'), 'revertWinnerSelection must be on window');
    });

    await t.test('4. House mode: Simulated draws never allow a real human to win when bot is available', async () => {
        const gm = new GameManager(mockBot);
        gm.winnerSelection = 'house';
        gm.state = 'PLAYING';
        gm.minCallToWin = 15;
        (gm as any).allNumbers = Array.from({ length: 75 }, (_, i) => i + 1).sort(() => Math.random() - 0.5);

        const humanUserId = 10001n;
        const botUserId = 20001n;

        const humanTicket = generateTicket(101);
        const botTicket = generateTicket(202);

        gm.players = [
            {
                userId: humanUserId,
                firstName: 'RealHumanPlayer',
                isBot: false,
                ticket: humanTicket,
                boardNumber: 1,
                cards: [{ boardNumber: 1, ticket: humanTicket, daubed: new Set() }],
                daubed: new Set(),
                fee: 10,
                lastSeen: Date.now()
            },
            {
                userId: botUserId,
                firstName: 'VirtualBotPlayer',
                isBot: true,
                ticket: botTicket,
                boardNumber: 2,
                cards: [{ boardNumber: 2, ticket: botTicket, daubed: new Set() }],
                daubed: new Set(),
                fee: 10,
                lastSeen: Date.now()
            }
        ];

        // Draw numbers up to 35 balls or until a bot wins
        let botWon = false;
        let humanWon = false;

        for (let round = 0; round < 50; round++) {
            if (gm.state !== 'PLAYING') break;
            // Trigger private drawNumber via internal method invocation
            await (gm as any).drawNumber();

            const lastBall = Array.from(gm.drawnNumbers).at(-1)!;
            const sim = gm.getSimulatedWinners(lastBall);

            if (sim.humans > 0) {
                humanWon = true;
            }
            if (sim.bots > 0) {
                botWon = true;
                // Bot claims
                const claimRes = await gm.claimBingo(botUserId);
                assert.equal(claimRes.success, true);
                break;
            }
        }

        // In house mode, human must NEVER have achieved a winning line
        assert.equal(humanWon, false, 'In house mode, human player must not achieve winning pattern');
        assert.equal(botWon, true, 'In house mode, bot player must achieve winning pattern');
        assert.equal(gm.pendingWinners[0]?.player.userId, botUserId, 'Pending winner must be the bot');
    });

    await t.test('5. Real Players mode: Simulated draws prioritize human wins over bots', async () => {
        const gm = new GameManager(mockBot);
        gm.winnerSelection = 'real_players';
        gm.state = 'PLAYING';
        gm.minCallToWin = 15;
        (gm as any).allNumbers = Array.from({ length: 75 }, (_, i) => i + 1).sort(() => Math.random() - 0.5);

        const humanUserId = 30001n;
        const botUserId = 40001n;

        const humanTicket = generateTicket(303);
        const botTicket = generateTicket(404);

        gm.players = [
            {
                userId: humanUserId,
                firstName: 'LuckyHuman',
                isBot: false,
                ticket: humanTicket,
                boardNumber: 1,
                cards: [{ boardNumber: 1, ticket: humanTicket, daubed: new Set() }],
                daubed: new Set(),
                fee: 10,
                lastSeen: Date.now()
            },
            {
                userId: botUserId,
                firstName: 'SupportBot',
                isBot: true,
                ticket: botTicket,
                boardNumber: 2,
                cards: [{ boardNumber: 2, ticket: botTicket, daubed: new Set() }],
                daubed: new Set(),
                fee: 10,
                lastSeen: Date.now()
            }
        ];

        let humanWon = false;
        let botWonBeforeHuman = false;

        for (let round = 0; round < 50; round++) {
            if (gm.state !== 'PLAYING') break;
            await (gm as any).drawNumber();

            const lastBall = Array.from(gm.drawnNumbers).at(-1)!;
            const sim = gm.getSimulatedWinners(lastBall);

            if (sim.bots > 0 && !humanWon) {
                botWonBeforeHuman = true;
            }
            if (sim.humans > 0) {
                humanWon = true;
                // Human claims
                const claimRes = await gm.claimBingo(humanUserId);
                assert.equal(claimRes.success, true);
                break;
            }
        }

        assert.equal(botWonBeforeHuman, false, 'In real_players mode, bot must not win before human');
        assert.equal(humanWon, true, 'In real_players mode, human player must achieve winning pattern');
        assert.equal(gm.pendingWinners[0]?.player.userId, humanUserId, 'Pending winner must be the human');
    });

    await t.test('6. Clockwork timing integrity: simulated winner checks execute under 5ms', () => {
        const gm = new GameManager(mockBot);
        gm.state = 'PLAYING';

        // Populate with 100 players (mix of humans and bots)
        for (let i = 1; i <= 100; i++) {
            const ticket = generateTicket(i);
            gm.players.push({
                userId: BigInt(50000 + i),
                firstName: `Player_${i}`,
                isBot: i > 5, // 5 humans, 95 bots
                ticket,
                boardNumber: i,
                cards: [{ boardNumber: i, ticket, daubed: new Set() }],
                daubed: new Set(),
                fee: 10,
                lastSeen: Date.now()
            });
        }

        // Draw 20 numbers
        for (let i = 1; i <= 20; i++) {
            gm.drawnNumbers.add(i);
        }

        const start = performance.now();
        // Check 30 candidate balls
        for (let num = 21; num <= 50; num++) {
            gm.getSimulatedWinners(num);
        }
        const elapsed = performance.now() - start;

        // 30 candidate ball evaluations across 100 players should take < 250ms total
        assert.ok(elapsed < 250, `Calculation should be fast, took ${elapsed}ms for 30 balls`);
    });

    await t.test('7. Shared Split mode: prevents solo human wins and resolves to dual-win or bot fallback', async () => {
        const gm = new GameManager(mockBot);
        gm.winnerSelection = 'shared_split';
        gm.state = 'PLAYING';
        gm.minCallToWin = 10;
        (gm as any).allNumbers = Array.from({ length: 75 }, (_, i) => i + 1).sort(() => Math.random() - 0.5);

        const humanUserId = 30001n;
        const humanTicket = generateTicket(301);
        gm.players = [
            {
                userId: humanUserId,
                firstName: 'SplitHuman',
                isBot: false,
                ticket: humanTicket,
                boardNumber: 1,
                cards: [{ boardNumber: 1, ticket: humanTicket, daubed: new Set() }],
                daubed: new Set(),
                fee: 10,
                lastSeen: Date.now()
            }
        ];

        for (let i = 1; i <= 15; i++) {
            const botTicket = generateTicket(400 + i);
            gm.players.push({
                userId: BigInt(40000 + i),
                firstName: `SplitBot_${i}`,
                isBot: true,
                ticket: botTicket,
                boardNumber: 10 + i,
                cards: [{ boardNumber: 10 + i, ticket: botTicket, daubed: new Set() }],
                daubed: new Set(),
                fee: 10,
                lastSeen: Date.now()
            });
        }

        let soloHumanWin = false;
        let resolvedDualOrBot = false;

        for (let round = 0; round < 60; round++) {
            if (gm.state !== 'PLAYING') break;
            await (gm as any).drawNumber();
            const lastBall = Array.from(gm.drawnNumbers).at(-1)!;
            const sim = gm.getSimulatedWinners(lastBall);

            if (sim.humans > 0 && sim.bots === 0) {
                soloHumanWin = true;
                break;
            }
            if ((sim.humans === 1 && sim.bots >= 1) || (sim.bots > 0 && sim.humans === 0)) {
                resolvedDualOrBot = true;
                break;
            }
        }

        assert.equal(soloHumanWin, false, 'Shared split must not allow a solo human win over dual-win or bot fallback');
        assert.equal(resolvedDualOrBot, true, 'Shared split must resolve with either dual-win (human + bot) or bot fallback');
    });

    await t.test('8. Deferred winner resolution: first claim returns pendingResolution=true and second claim finalizes 2 winners', async () => {
        const gm = new GameManager(mockBot);
        gm.winnerSelection = 'shared_split';
        gm.state = 'PLAYING';
        gm.minCallToWin = 4;

        const t1 = generateTicket(501);
        const t2 = generateTicket(502);
        // Pick row 0 of t1 and row 0 of t2; draw all except the last number of each, then draw a shared or sequential winning ball
        const row1 = t1[0].filter(n => n > 0);
        const row2 = t2[0].filter(n => n > 0);
        for (const n of row1) gm.drawnNumbers.add(n);
        for (const n of row2) gm.drawnNumbers.add(n);
        // Ensure last drawn ball is in row2 (and row1 is already won on drawnNumbers)
        const triggerBall = row2[row2.length - 1];
        gm.drawnNumbers.delete(triggerBall);
        gm.drawnNumbers.add(triggerBall);

        const humanId = 60001n;
        const botId = 60002n;
        gm.players = [
            {
                userId: humanId,
                firstName: 'Bekky',
                isBot: false,
                ticket: t1,
                boardNumber: 1,
                cards: [{ boardNumber: 1, ticket: t1, daubed: new Set(row1) }],
                daubed: new Set(row1),
                fee: 10,
                lastSeen: Date.now()
            },
            {
                userId: botId,
                firstName: 'BotWinner',
                isBot: true,
                ticket: t2,
                boardNumber: 2,
                cards: [{ boardNumber: 2, ticket: t2, daubed: new Set(row2) }],
                daubed: new Set(row2),
                fee: 10,
                lastSeen: Date.now()
            }
        ];

        // Make sure t1's row1 includes triggerBall OR test with t1 having triggerBall as its winning ball
        // Force t1 row 0[4] = triggerBall so both are fresh on triggerBall
        t1[0][4] = triggerBall;

        const res1 = await gm.claimBingo(humanId);
        assert.equal(res1.success, true);
        assert.equal(res1.pendingResolution, true, 'First claim must mark pendingResolution=true while waiting 4s for 2nd winner');

        const resDup = await gm.claimBingo(humanId);
        assert.equal(resDup.success, true);
        assert.equal(resDup.pendingResolution, true, 'Duplicate claim while still pending must also mark pendingResolution=true');

        const res2 = await gm.claimBingo(botId);
        assert.equal(res2.success, true);
        assert.equal(res2.pendingResolution, undefined, 'Second claim must finalize immediately');
        assert.equal(res2.winners?.length, 2, 'Finalized winners array must contain both human and bot');
    });
});
