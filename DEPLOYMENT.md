# DEPLOYMENT - KABAYAN

## Requirements

- Node.js ≥ 20 - **that is it.** No database, no Docker, no external services.
- Persistent filesystem for `./storage/` (do NOT deploy to ephemeral
  serverless storage - data lives in JSON files).

## Setup

```bash
git clone <repo> kabayan && cd kabayan
cp .env.example .env
# edit .env: BRAINXIEX_API_KEY (required)

npm install
npm --prefix client install && npm run build
npm run dev        # or: node server/index.js
```

The server creates `storage/` on boot. Data layout: STORAGE.md.

## Process management

systemd unit:

```ini
[Unit]
Description=KABAYAN server
After=network.target

[Service]
WorkingDirectory=/opt/kabayan
EnvironmentFile=/opt/kabayan/.env
ExecStart=/usr/bin/node server/index.js
Restart=always
User=kabayan

[Install]
WantedBy=multi-user.target
```

Or pm2: `pm2 start server/index.js --name kabayan`.

## Reverse proxy / TLS

Terminate TLS at nginx/Caddy → `127.0.0.1:8787`. SSE needs
`proxy_buffering off;` (nginx) so events stream in real time.

## Backup & recovery

```bash
tar czf kabayan-$(date +%F).tar.gz storage/ .env
# restore: stop server, untar, start server
```

See STORAGE.md for details. Point-in-time recovery = filesystem snapshots.

## Client builds

- **Web:** `npm run build` → `client/dist`, served by Node.
- **PWA/Tauri:** `client/` is a standard Vite app; wrap later without
  backend changes (API uses relative `/api` paths).
