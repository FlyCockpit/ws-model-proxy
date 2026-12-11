# Deploying WS Model Proxy

WS Model Proxy deploys as one web service container (Hono API, React web dashboard, oRPC API, MCP server, and WebSocket relay) plus PostgreSQL 17. The web container applies Prisma migrations on startup (`MIGRATE_ON_START=true` by default) and serves HTTP on port `3000`.

> Run a single web container replica in v1: auth and per-account failed-sign-in rate limits are process-local. See [README — Installation](../README.md#installation) for full server requirements, Cloudflare Tunnel setup, and local Compose options.

## Published image (recommended)

Public multi-arch images (`linux/amd64` and `linux/arm64`) are published to GHCR
on every release. The `:latest` tag moves when `publish_latest` is enabled and
the release is GitHub's Latest stable release.

```text
ghcr.io/flycockpit/ws-model-proxy:vX.Y.Z
ghcr.io/flycockpit/ws-model-proxy:X.Y.Z
ghcr.io/flycockpit/ws-model-proxy:sha-<commit-sha>
ghcr.io/flycockpit/ws-model-proxy:latest
```

Pin a version tag (for example `ghcr.io/flycockpit/ws-model-proxy:1.1.2`) for reproducible upgrades.

### Minimal Compose stack

```yaml
services:
  postgres:
    image: postgres:17
    environment:
      POSTGRES_DB: ws-model-proxy
      POSTGRES_USER: postgres
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?set a random database password}
    volumes:
      - postgres:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -h 127.0.0.1 -U postgres -d ws-model-proxy"]
      interval: 5s
      timeout: 3s
      retries: 20
    restart: unless-stopped

  app:
    image: ghcr.io/flycockpit/ws-model-proxy:1.1.2
    environment:
      NODE_ENV: production
      DATABASE_URL: postgresql://postgres:${POSTGRES_PASSWORD:?set a random database password}@postgres:5432/ws-model-proxy
      BETTER_AUTH_SECRET: ${BETTER_AUTH_SECRET:?set a random 32+ char secret}
      BETTER_AUTH_URL: ${BETTER_AUTH_URL:?set the public https:// origin}
      TRUST_PROXY_HOPS: ${TRUST_PROXY_HOPS:-1}
      ADMIN_EMAIL: ${ADMIN_EMAIL:?set the bootstrap admin email}
      # Optional: provider API-key encryption (`v1:<32-byte base64 key>`), SMTP, and backups
      WMP_PROVIDER_CREDENTIAL_ENCRYPTION_KEYS: ${WMP_PROVIDER_CREDENTIAL_ENCRYPTION_KEYS:-}
      SMTP_HOST: ${SMTP_HOST:-}
      SMTP_PORT: ${SMTP_PORT:-}
      SMTP_USER: ${SMTP_USER:-}
      SMTP_PASS: ${SMTP_PASS:-}
      SMTP_FROM: ${SMTP_FROM:-}
    ports:
      - "127.0.0.1:${WEB_PORT:-3000}:3000"
    depends_on:
      postgres:
        condition: service_healthy
    stop_grace_period: 52s
    restart: unless-stopped

volumes:
  postgres:
```

Put your HTTPS reverse proxy in front of `127.0.0.1:3000` (with WebSocket upgrade support for `/api/cli/ws`, `/api/dashboard/terminal/ws`, and `/api/internal/chat-test/realtime`), set `TRUST_PROXY_HOPS` to your actual proxy count, and start the stack with a private env file (`docker compose --env-file /path/to/private.env up -d`).

### First-admin bootstrap

Public signup is disabled by default (`SIGNUP_ENABLED=false`).

1. Set `ADMIN_EMAIL` before first boot.
2. Open `https://<your-domain>/signup` and register with that exact address to create the first admin account.
3. Without `SMTP_HOST`, email verification is off and the account is usable immediately. Once `SMTP_HOST` is configured, accounts verify via email.

### Optional storage and backups

- **Local media store (optional):** Defaults to `MEDIA_STORAGE=off`. To enable local media caching, set `MEDIA_STORAGE=local` and `MEDIA_ROOT=/var/lib/wmp/media` and mount a named volume at `/var/lib/wmp/media`. The image pre-creates `/var/lib/wmp/media` owned by `node:node` so Docker seeds a fresh named volume with writable ownership.
- **Pre-migration and daily backups (optional):** Backups default off (`BACKUP_ENABLED=false`). Mount a named volume at `/backups` (also pre-created as `node:node`) and/or set `BACKUP_S3_*` — see [Backup and Restore](backup-and-restore.md).

## One-click (Dokploy)

When deploying from the Dokploy template (which uses the published `ghcr.io/flycockpit/ws-model-proxy` and `postgres:17` images with auto-generated secrets):

1. **Set `ADMIN_EMAIL`:** Open the **Environment** tab, set `ADMIN_EMAIL` to your admin address, and click **Save**.
2. **Enable HTTPS on the domain:** Open the **Domains** tab and enable HTTPS (Let's Encrypt) on the generated domain (or attach your custom HTTPS domain and update `BETTER_AUTH_URL` to match). Dokploy listens on host port `3000` itself, so the template exposes port `3000` internally without a host `ports:` mapping.
3. **Deploy and create the first admin:** Click **Deploy**, wait for `/health` and `/ready` to pass, then visit `https://<your-domain>/signup` with `ADMIN_EMAIL` to bootstrap the first admin (no SMTP required).
4. **Optional environment groups:** Uncomment the commented **SMTP** (`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`) or **S3 backup** (`BACKUP_ENABLED`, `BACKUP_S3_*`) groups in the **Environment** tab and redeploy whenever you want email verification or off-site pre-migration backups. For response compression, attach a Traefik `compress` middleware to the app's domain.

## Related documentation

- [Installation, Compose, and Cloudflare Tunnel](../README.md#installation)
- [Production hardening](production-hardening.md) (password pepper, recovery, OAuth/device login)
- [Backup and Restore](backup-and-restore.md) (pre-migration backups, daily schedule, S3 uploads, restore drills)
- [Schema migrations](schema-migrations.md)
- [wsmp CLI setup](../apps/cli/README.md)
