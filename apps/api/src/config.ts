import 'dotenv/config';
import { editorialConfig } from './pipeline/editorial/editorial-config.js';

const nodeEnv = process.env.NODE_ENV ?? 'development';
const isProd = nodeEnv === 'production';

const DEFAULT_DEV_SESSION_SECRET = 'xhappening-dev-only-session-secret-change-in-prod-32bytes';

function parsePositiveFloat(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export const config = {
  nodeEnv,
  isProd,
  port: parsePositiveInt(process.env.PORT, 8787),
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

  // Pipeline (Option B4-R2 Hybrid Resilient Ingestion)
  twitterApiIoKey: process.env.TWITTERAPI_IO_KEY ?? '',
  socialDataApiKey: process.env.SOCIALDATA_API_KEY ?? '',
  xaiApiKey: process.env.XAI_API_KEY ?? '',
  openrouterApiKey: process.env.OPENROUTER_API_KEY ?? '',
  draftLlmModel: process.env.DRAFT_LLM_MODEL ?? 'deepseek/deepseek-v4.1-flash-1017',
  xApiBearerToken: process.env.X_API_BEARER_TOKEN ?? '',
  redditClientId: process.env.REDDIT_CLIENT_ID ?? '',
  redditClientSecret: process.env.REDDIT_CLIENT_SECRET ?? '',
  maxXReadsPerSweep: parsePositiveInt(process.env.MAX_X_READS_PER_SWEEP, 20),
  enablePublishWatch: process.env.ENABLE_PUBLISH_WATCH !== 'false',
  enablePipelineCron: process.env.ENABLE_PIPELINE_CRON === 'true',
  grokAuditDefaultTimeEt: process.env.GROK_AUDIT_DEFAULT_TIME_ET ?? '18:30',
  grokManualCooldownMinutes: parsePositiveInt(process.env.GROK_MANUAL_COOLDOWN_MINUTES, 60),
  grokFailoverIntervalMinutes: parsePositiveInt(process.env.GROK_FAILOVER_INTERVAL_MINUTES, 240),

  // Hard Daily USD Caps per Provider
  dailyCapsUsd: {
    twitterapi_io: editorialConfig.budgets.twitterApiIoDailyCapUsd,
    socialdata: parsePositiveFloat(process.env.MAX_DAILY_USD_SOCIALDATA, 0.35),
    grok_x_search: parsePositiveFloat(process.env.MAX_DAILY_USD_XAI, 0.75),
    grok_x_search_emergency: parsePositiveFloat(process.env.MAX_DAILY_USD_XAI_EMERGENCY, 1.25),
    x_api_v2: parsePositiveFloat(process.env.MAX_DAILY_USD_X_API, 0.25),
    openrouter: editorialConfig.budgets.openrouterDailyCapUsd,
    web_search: editorialConfig.budgets.webSearchDailyCapUsd,
  },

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

export function getPipelineKeyDiagnostics() {
  const hasTwitterApiIo = Boolean(config.twitterApiIoKey);
  const hasSocialData = Boolean(config.socialDataApiKey);
  const hasXai = Boolean(config.xaiApiKey);
  const hasOpenRouter = Boolean(config.openrouterApiKey);
  const hasOfficialX = Boolean(config.xApiBearerToken);
  const hasRedditOAuth = Boolean(config.redditClientId && config.redditClientSecret);
  const hasAnyXDiscovery = hasTwitterApiIo || hasSocialData || hasXai;

  const criticalMissing: string[] = [];
  if (!hasOpenRouter) {
    criticalMissing.push('OPENROUTER_API_KEY (required to cluster signals and draft stories)');
  }
  if (!hasAnyXDiscovery) {
    criticalMissing.push(
      'TWITTERAPI_IO_KEY, SOCIALDATA_API_KEY, or XAI_API_KEY (at least one X discovery key is required)',
    );
  }

  return {
    hasTwitterApiIo,
    hasSocialData,
    hasXai,
    hasOpenRouter,
    hasOfficialX,
    hasRedditOAuth,
    hasAnyXDiscovery,
    criticalMissing,
  };
}

export function logPipelineKeyDiagnostics(): void {
  const d = getPipelineKeyDiagnostics();
  const statusList = [
    `TwitterAPI.io=${d.hasTwitterApiIo ? 'enabled' : 'disabled'}`,
    `SocialData=${d.hasSocialData ? 'enabled' : 'disabled'}`,
    `xAI_Grok=${d.hasXai ? 'enabled' : 'disabled'}`,
    `OpenRouter=${d.hasOpenRouter ? 'enabled' : 'MISSING (critical in prod)'}`,
    `Reddit_OAuth2=${d.hasRedditOAuth ? 'enabled' : 'disabled'}`,
    `Official_X_v2=${d.hasOfficialX ? 'enabled (manual fallback)' : 'disabled'}`,
    `Octen_Search=${editorialConfig.webSearch.octenApiKey ? 'enabled' : 'disabled'}`,
    `TinyFish_Search=${editorialConfig.webSearch.tinyfishApiKey ? 'enabled (fallback)' : 'disabled'}`,
  ];
  console.log(`[pipeline:config] ${statusList.join(' | ')}`);
  if (d.criticalMissing.length > 0) {
    const level = config.isProd ? 'ERROR' : 'WARN';
    console.warn(
      `[pipeline:config:${level}] Missing critical pipeline keys: ${d.criticalMissing.join('; ')}`,
    );
  }
}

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
