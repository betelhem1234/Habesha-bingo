# Server Deployment & Operations Guide

How to deploy and run Habesha Bingo on your own server (`bettasbet.com`) with local PostgreSQL.

## 1. Server Requirements

- Node.js 22+
- PostgreSQL 16+ (running locally on the server or accessible via `DATABASE_URL`)
- `pm2` or `systemd` (or Docker) to keep the bot running
- Nginx reverse proxy with HTTPS pointing your domain (`https://bettasbet.com`) to the app port (e.g. `3001` or `8080`)

## 2. Initial Setup / Clone

```bash
git clone <your-gitlab-repo-url>
cd bingo-game
npm ci
npx prisma generate
```

Create `.env` on the server (never commit `.env` to git):

```env
BOT_TOKEN=your_telegram_bot_token
DATABASE_URL=postgresql://user:password@localhost:5432/bingo_db?schema=public
ADMIN_USER_ID=your_telegram_user_id
ADMIN_PASSWORD=your_strong_admin_password
BINGO_APP_URL=https://bettasbet.com
PORT=3001
CHANNEL_URL=https://t.me/ethioBingoOne
```

Apply database migrations:

```bash
npx prisma migrate deploy
```

## 3. Running & Updating on the Server

Using PM2 (`ecosystem.config.js`):

```bash
pm2 start ecosystem.config.js
pm2 save
```

After pushing updates to GitLab, pull and restart on the server:

```bash
git pull
npm ci
npx prisma generate
npx prisma migrate deploy
pm2 restart bingo-bot
```

> **Important:** A Telegram `BOT_TOKEN` can only be polled by **one** process/server at a time. Make sure no old server or local instance is running with the same production `BOT_TOKEN`, or Telegram will return `409 Conflict` and split updates between servers.

## 4. Database Backups

- **1-Click Admin Dashboard Backup:** Open Admin Dashboard → **Controls** → **Download Database Backup**.
- **CLI Backup:** Run `./scripts/db-dump.sh` to create a timestamped `.sql` dump in `backups/`.

## 5. Health Check

- `GET /healthz` returns `200 OK`.
- `GET /api/health` returns JSON uptime, memory, database connectivity, and active room stats.
