# What Happened on Twitter Today? (`xhappening.com`) — Turborepo Monorepo

Unified **pnpm + Turborepo** monorepo containing all three deployable apps and shared zero-runtime OpenAPI types.

## Workspace Layout

```text
apps/
  api/                 @xhappening/api        -> Railway (Node 22 + Hono + Drizzle + Postgres + Option B3 Pipeline)
  web/                 @xhappening/web        -> Cloudflare Pages/Workers (Astro 5 SSR + Tailwind v4 + @ui-sdk/core; ZERO admin code)
  admin/               @xhappening/admin      -> Cloudflare Pages (Vite + React 19 + shadcn/ui + @ui-sdk/core)
packages/
  api-types/           @xhappening/api-types  -> Shared OpenAPI 3.1 types generated via openapi-typescript
```

## Local Development

```bash
pnpm install
pnpm db:migrate
pnpm db:seed
pnpm dev
```

Or run individually:
- `pnpm dev:api` (`http://localhost:8787`)
- `pnpm dev:web` (`http://localhost:4321`)
- `pnpm dev:admin` (`http://localhost:5173`, dev password: `admin1234`)

Regenerate shared OpenAPI types whenever API routes change:
```bash
pnpm sync:types
```

## Cloudflare Pages Deployment (Git Integration)

Connect this single repository to **two** Cloudflare Pages projects:

### 1. Public Site (`xhappening.com` -> `apps/web`)
- **Root directory:** `/` (leave empty / monorepo root)
- **Build command:** `pnpm turbo run build --filter=@xhappening/web`
- **Build output directory:** `apps/web/dist`
- **Environment variables:** `NODE_VERSION=22`, `PUBLIC_API_URL`, `PUBLIC_CDN_URL`, `PUBLIC_SITE_URL`, `PUBLIC_TURNSTILE_SITE_KEY`
- **CLI deploy:** `pnpm deploy:web` (uses `apps/web/wrangler.jsonc`)

### 2. Editorial Desk (`admin.xhappening.com` -> `apps/admin`)
- **Root directory:** `/` (leave empty / monorepo root)
- **Build command:** `pnpm turbo run build --filter=@xhappening/admin`
- **Build output directory:** `apps/admin/dist`
- **Environment variables:** `NODE_VERSION=22`, `VITE_API_URL`, `VITE_CDN_URL`
- Production builds use `https://xhappening.com` for public links and copied announcements. `VITE_PUBLIC_SITE_URL` only applies during local development.
- **CLI deploy:** `pnpm deploy:admin` (uses `apps/admin/wrangler.jsonc`)

## Railway Deployment (`api.xhappening.com` -> `apps/api`)
- Connect this repository to Railway with Root Directory `/` and Config File Path `apps/api/railway.json` (build: `pnpm turbo run build --filter=@xhappening/api`, start: `pnpm --filter @xhappening/api start`).
