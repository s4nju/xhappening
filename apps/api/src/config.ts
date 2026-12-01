import 'dotenv/config';

const nodeEnv = process.env.NODE_ENV ?? 'development';
const isProd = nodeEnv === 'production';

const DEFAULT_DEV_SESSION_SECRET = 'xhappening-dev-only-session-secret-change-in-prod-32bytes';

export const config = {
  nodeEnv,
  isProd,
  port: Number.parseInt(process.env.PORT ?? '8787', 10),
  databaseUrl:
    process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/xhappening',
  exposeOpenApi:
    process.env.EXPOSE_OPENAPI !== undefined
      ? process.env.EXPOSE_OPENAPI === 'true'
      : !isProd,

  // Auth & CORS
  adminPasswordHash: process.env.ADMIN_PASSWORD_HASH ?? '',
  sessionSecret: process.env.SESSION_SECRET || (isProd ? '' : DEFAULT_DEV_SESSION_SECRET),
  adminOrigin: process.env.ADMIN_ORIGIN ?? 'http://localhost:5173',
  webOrigin: process.env.WEB_ORIGIN ?? 'http://localhost:4321',
  cookieDomain: process.env.COOKIE_DOMAIN ?? '',

  // Pipeline (Option B3)
  xaiApiKey: process.env.XAI_API_KEY ?? '',
  openrouterApiKey: process.env.OPENROUTER_API_KEY ?? '',
  draftLlmModel: process.env.DRAFT_LLM_MODEL ?? 'deepseek/deepseek-chat',
  xApiBearerToken: process.env.X_API_BEARER_TOKEN ?? '',
  maxXReadsPerSweep: Number.parseInt(process.env.MAX_X_READS_PER_SWEEP ?? '20', 10),
  enablePipelineCron: process.env.ENABLE_PIPELINE_CRON === 'true',

  // Cloudflare R2
  r2AccountId: process.env.R2_ACCOUNT_ID ?? '',
  r2AccessKeyId: process.env.R2_ACCESS_KEY_ID ?? '',
  r2SecretAccessKey: process.env.R2_SECRET_ACCESS_KEY ?? '',
  r2BucketName: process.env.R2_BUCKET_NAME ?? 'xhappening-media',
  r2PublicUrl: (process.env.R2_PUBLIC_URL ?? 'http://localhost:8787/dev-cdn').replace(/\/+$/, ''),

  // Cloudflare Cache Purge
  cfZoneId: process.env.CF_ZONE_ID ?? '',
  cfCachePurgeToken: process.env.CF_CACHE_PURGE_TOKEN ?? '',

  // Cloudflare Turnstile
  turnstileSecretKey: process.env.TURNSTILE_SECRET_KEY ?? '',

  // Resend
  resendApiKey: process.env.RESEND_API_KEY ?? '',
  resendFromEmail: process.env.RESEND_FROM_EMAIL ?? 'Wire Desk <digest@xhappening.com>',
} as const;

export function getAllowedAdminOrigins(): string[] {
  const origins = new Set<string>();
  for (const raw of config.adminOrigin.split(',')) {
    const trimmed = raw.trim().replace(/\/+$/, '');
    if (trimmed) origins.add(trimmed);
  }
  if (!config.isProd) {
    origins.add('http://localhost:5173');
    origins.add('http://127.0.0.1:5173');
  }
  return Array.from(origins);
}

export function getAllowedPublicOrigins(): string[] {
  const origins = new Set<string>();
  for (const raw of config.webOrigin.split(',')) {
    const trimmed = raw.trim().replace(/\/+$/, '');
    if (trimmed) origins.add(trimmed);
  }
  if (!config.isProd) {
    origins.add('http://localhost:4321');
    origins.add('http://127.0.0.1:4321');
  }
  return Array.from(origins);
}
