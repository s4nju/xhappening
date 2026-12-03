import crypto from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { config, getPipelineKeyDiagnostics } from '../config.js';
import { db } from '../db/index.js';
import {
  appSettings,
  pipelineLocks,
  pipelineProviderState,
  pipelineUsageDaily,
  type PipelineBudgetProvider,
} from '../db/schema.js';
import { todayET } from '../lib/time.js';
import { editorialConfig } from './editorial/editorial-config.js';

export class PipelineConfigError extends Error {
  public readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'PipelineConfigError';
  }
}

export class PipelineCooldownError extends Error {
  public readonly statusCode = 429;
  public readonly retryAfterSeconds: number;
  public readonly cooldownUntil: string;

  constructor(message: string, retryAfterSeconds: number, cooldownUntil: string) {
    super(message);
    this.name = 'PipelineCooldownError';
    this.retryAfterSeconds = retryAfterSeconds;
    this.cooldownUntil = cooldownUntil;
  }
}

export class PipelineBudgetCapError extends Error {
  public readonly statusCode = 429;
  public readonly provider: PipelineBudgetProvider;

  constructor(provider: PipelineBudgetProvider, spent: number, cap: number) {
    super(
      `Daily budget cap reached for ${provider} ($${spent.toFixed(3)} / $${cap.toFixed(2)}).`,
    );
    this.name = 'PipelineBudgetCapError';
    this.provider = provider;
  }
}

// ============================================================================
// 1. Neon/PgBouncer-Safe Distributed TTL Lease Lock
// ============================================================================
const activeInProcessLocks = new Set<string>();

export async function acquirePipelineLease(
  lockKey: string,
  ttlSeconds = 300,
): Promise<{ acquired: boolean; ownerId: string }> {
  const ownerId = crypto.randomUUID();
  if (activeInProcessLocks.has(lockKey)) {
    return { acquired: false, ownerId };
  }
  activeInProcessLocks.add(lockKey);

  try {
    const res = await db.execute(sql`
      INSERT INTO pipeline_locks (lock_key, owner_id, locked_until, updated_at)
      VALUES (${lockKey}, ${ownerId}, NOW() + (${ttlSeconds} * interval '1 second'), NOW())
      ON CONFLICT (lock_key) DO UPDATE
        SET owner_id = EXCLUDED.owner_id,
            locked_until = EXCLUDED.locked_until,
            updated_at = NOW()
        WHERE pipeline_locks.locked_until < NOW()
      RETURNING lock_key
    `);

    const acquired = (res.rows?.length ?? 0) > 0;
    if (!acquired) {
      activeInProcessLocks.delete(lockKey);
    }
    return { acquired, ownerId };
  } catch (err) {
    activeInProcessLocks.delete(lockKey);
    throw err;
  }
}

export async function renewPipelineLease(
  lockKey: string,
  ownerId: string,
  ttlSeconds = 600,
): Promise<boolean> {
  const res = await db.execute(sql`
    UPDATE pipeline_locks
    SET locked_until = NOW() + (${ttlSeconds} * interval '1 second'),
        updated_at = NOW()
    WHERE lock_key = ${lockKey} AND owner_id = ${ownerId}
    RETURNING lock_key
  `);
  return (res.rows?.length ?? 0) > 0;
}

export async function releasePipelineLease(lockKey: string, ownerId: string): Promise<void> {
  try {
    await db
      .delete(pipelineLocks)
      .where(and(eq(pipelineLocks.lockKey, lockKey), eq(pipelineLocks.ownerId, ownerId)));
  } finally {
    activeInProcessLocks.delete(lockKey);
  }
}

// ============================================================================
// 2. Atomic Daily Spend Ledger (Pre-Flight Check + Post-Flight Actuals)
// ============================================================================
export function getProviderDailyCap(
  provider: PipelineBudgetProvider,
  options?: { emergency?: boolean },
): number {
  if (provider === 'grok_x_search' && options?.emergency) {
    return config.dailyCapsUsd.grok_x_search_emergency;
  }
  return config.dailyCapsUsd[provider];
}

export async function getDailyProviderUsage(
  provider: PipelineBudgetProvider,
  usageDate = todayET(),
): Promise<{
  requests: number;
  itemsBilled: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
}> {
  const row = await db.query.pipelineUsageDaily.findFirst({
    where: and(
      eq(pipelineUsageDaily.usageDate, usageDate),
      eq(pipelineUsageDaily.provider, provider),
    ),
  });
  return {
    requests: row?.requests ?? 0,
    itemsBilled: row?.itemsBilled ?? 0,
    inputTokens: row?.inputTokens ?? 0,
    outputTokens: row?.outputTokens ?? 0,
    estimatedCostUsd: row?.estimatedCostUsd ?? 0,
  };
}

export async function canSpendProviderBudget(
  provider: PipelineBudgetProvider,
  options?: { usageDate?: string; emergency?: boolean },
): Promise<{ allowed: boolean; spentUsd: number; capUsd: number; remainingUsd: number }> {
  const usageDate = options?.usageDate ?? todayET();
  const capUsd = getProviderDailyCap(provider, { emergency: options?.emergency });
  const usage = await getDailyProviderUsage(provider, usageDate);
  const spentUsd = usage.estimatedCostUsd;
  const remainingUsd = Math.max(0, capUsd - spentUsd);
  return {
    allowed: spentUsd < capUsd,
    spentUsd,
    capUsd,
    remainingUsd,
  };
}

export async function canSpendTwitterInvestigationBudget(
  usageDate = todayET(),
): Promise<{ allowed: boolean; spentUsd: number; subCapUsd: number }> {
  const capUsd = getProviderDailyCap('twitterapi_io');
  const subCapUsd = capUsd * editorialConfig.budgets.twitterInvestigationSubBudgetRatio;
  const usage = await getDailyProviderUsage('twitterapi_io', usageDate);
  return {
    allowed: usage.estimatedCostUsd < subCapUsd,
    spentUsd: usage.estimatedCostUsd,
    subCapUsd,
  };
}

export async function recordProviderUsage(params: {
  provider: PipelineBudgetProvider;
  usageDate?: string;
  requests?: number;
  itemsBilled?: number;
  inputTokens?: number;
  outputTokens?: number;
  estimatedCostUsd: number;
}): Promise<void> {
  const usageDate = params.usageDate ?? todayET();
  const requests = Math.max(0, Math.round(params.requests ?? 1));
  const itemsBilled = Math.max(0, Math.round(params.itemsBilled ?? 0));
  const inputTokens = Math.max(0, Math.round(params.inputTokens ?? 0));
  const outputTokens = Math.max(0, Math.round(params.outputTokens ?? 0));
  const cost = Number.isFinite(params.estimatedCostUsd)
    ? Math.max(0, params.estimatedCostUsd)
    : 0;

  await db
    .insert(pipelineUsageDaily)
    .values({
      usageDate,
      provider: params.provider,
      requests,
      itemsBilled,
      inputTokens,
      outputTokens,
      estimatedCostUsd: cost,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [pipelineUsageDaily.usageDate, pipelineUsageDaily.provider],
      set: {
        requests: sql`${pipelineUsageDaily.requests} + ${requests}`,
        itemsBilled: sql`${pipelineUsageDaily.itemsBilled} + ${itemsBilled}`,
        inputTokens: sql`${pipelineUsageDaily.inputTokens} + ${inputTokens}`,
        outputTokens: sql`${pipelineUsageDaily.outputTokens} + ${outputTokens}`,
        estimatedCostUsd: sql`${pipelineUsageDaily.estimatedCostUsd} + ${cost}`,
        updatedAt: new Date(),
      },
    });
}

// ============================================================================
// 3. Persistent Provider Circuit-Breaker & Cooldown State
// ============================================================================
const CIRCUIT_FAILURE_THRESHOLD = 3;
const CIRCUIT_COOLDOWN_MINUTES = 30;

export async function getProviderState(provider: string) {
  return db.query.pipelineProviderState.findFirst({
    where: eq(pipelineProviderState.provider, provider),
  });
}

export async function isProviderCircuitOpen(provider: string): Promise<boolean> {
  const row = await getProviderState(provider);
  if (!row?.circuitOpenUntil) return false;
  return row.circuitOpenUntil.getTime() > Date.now();
}

export async function recordProviderSuccess(provider: string): Promise<void> {
  const now = new Date();
  await db
    .insert(pipelineProviderState)
    .values({
      provider,
      consecutiveFailures: 0,
      circuitOpenUntil: null,
      lastSuccessAt: now,
      lastError: null,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: pipelineProviderState.provider,
      set: {
        consecutiveFailures: 0,
        circuitOpenUntil: null,
        lastSuccessAt: now,
        lastError: null,
        updatedAt: now,
      },
    });
}

export async function recordProviderFailure(
  provider: string,
  errorMessage: string,
): Promise<{ consecutiveFailures: number; circuitOpened: boolean }> {
  const existing = await getProviderState(provider);
  const nextFailures = (existing?.consecutiveFailures ?? 0) + 1;
  const now = new Date();
  const shouldOpen = nextFailures >= CIRCUIT_FAILURE_THRESHOLD;
  const openUntil = shouldOpen
    ? new Date(now.getTime() + CIRCUIT_COOLDOWN_MINUTES * 60_000)
    : existing?.circuitOpenUntil ?? null;
  const trimmedErr = errorMessage.slice(0, 500);

  await db
    .insert(pipelineProviderState)
    .values({
      provider,
      consecutiveFailures: nextFailures,
      circuitOpenUntil: openUntil,
      lastError: trimmedErr,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: pipelineProviderState.provider,
      set: {
        consecutiveFailures: nextFailures,
        circuitOpenUntil: openUntil,
        lastError: trimmedErr,
        updatedAt: now,
      },
    });

  return { consecutiveFailures: nextFailures, circuitOpened: shouldOpen };
}

export async function getGrokFailoverCooldownRemainingSeconds(): Promise<number> {
  const row = await getProviderState('grok_x_search');
  if (!row?.lastFailoverAt) return 0;
  const nextAllowedMs =
    row.lastFailoverAt.getTime() + config.grokFailoverIntervalMinutes * 60_000;
  return Math.max(0, Math.ceil((nextAllowedMs - Date.now()) / 1000));
}

export async function markGrokFailoverRun(): Promise<void> {
  const now = new Date();
  await db
    .insert(pipelineProviderState)
    .values({
      provider: 'grok_x_search',
      lastFailoverAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: pipelineProviderState.provider,
      set: {
        lastFailoverAt: now,
        updatedAt: now,
      },
    });
}

export async function getGrokManualCooldownStatus(): Promise<{
  allowed: boolean;
  lastRunAt: string | null;
  cooldownUntil: string | null;
  remainingSeconds: number;
}> {
  const row = await getProviderState('grok_x_search');
  if (!row?.lastManualRunAt) {
    return { allowed: true, lastRunAt: null, cooldownUntil: null, remainingSeconds: 0 };
  }
  const cooldownMs = config.grokManualCooldownMinutes * 60_000;
  const until = new Date(row.lastManualRunAt.getTime() + cooldownMs);
  const remainingSeconds = Math.max(0, Math.ceil((until.getTime() - Date.now()) / 1000));
  return {
    allowed: remainingSeconds === 0,
    lastRunAt: row.lastManualRunAt.toISOString(),
    cooldownUntil: remainingSeconds > 0 ? until.toISOString() : null,
    remainingSeconds,
  };
}

export async function markGrokManualRun(): Promise<void> {
  const now = new Date();
  await db
    .insert(pipelineProviderState)
    .values({
      provider: 'grok_x_search',
      lastManualRunAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: pipelineProviderState.provider,
      set: {
        lastManualRunAt: now,
        updatedAt: now,
      },
    });
}

// ============================================================================
// 4. Grok Blind-Spot Audit Auto-Run Settings (Persisted in app_settings)
// ============================================================================
const HH_MM_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function normalizeTimeEt(raw: unknown, fallback = config.grokAuditDefaultTimeEt): string {
  if (typeof raw === 'string' && HH_MM_REGEX.test(raw.trim())) {
    return raw.trim();
  }
  return HH_MM_REGEX.test(fallback) ? fallback : '18:30';
}

export interface GrokAuditScheduleSetting {
  auto_enabled: boolean;
  run_time_et: string;
}

export async function getGrokAuditScheduleSetting(): Promise<GrokAuditScheduleSetting> {
  const row = await db.query.appSettings.findFirst({
    where: eq(appSettings.key, 'grok_audit_schedule'),
  });
  const val = row?.value ?? {};
  return {
    auto_enabled: Boolean(val.auto_enabled),
    run_time_et: normalizeTimeEt(val.run_time_et),
  };
}

export async function updateGrokAuditScheduleSetting(
  patch: Partial<GrokAuditScheduleSetting>,
): Promise<GrokAuditScheduleSetting> {
  const current = await getGrokAuditScheduleSetting();
  const next: GrokAuditScheduleSetting = {
    auto_enabled:
      typeof patch.auto_enabled === 'boolean' ? patch.auto_enabled : current.auto_enabled,
    run_time_et:
      patch.run_time_et !== undefined
        ? normalizeTimeEt(patch.run_time_et, current.run_time_et)
        : current.run_time_et,
  };
  const now = new Date();
  await db
    .insert(appSettings)
    .values({
      key: 'grok_audit_schedule',
      value: next as unknown as Record<string, unknown>,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: appSettings.key,
      set: {
        value: next as unknown as Record<string, unknown>,
        updatedAt: now,
      },
    });
  return next;
}

// ============================================================================
// 5. Seen Trends Cache (Avoids Re-Querying Same Trend Today)
// ============================================================================
export async function getSeenTrendsToday(editionDate: string): Promise<Set<string>> {
  const key = `seen_trends_${editionDate}`;
  const row = await db.query.appSettings.findFirst({
    where: eq(appSettings.key, key),
  });
  const items = Array.isArray(row?.value?.trends) ? row.value.trends : [];
  return new Set(items.filter((t): t is string => typeof t === 'string'));
}

export async function recordSeenTrendsToday(
  editionDate: string,
  newTrends: string[],
): Promise<void> {
  if (newTrends.length === 0) return;
  const existing = await getSeenTrendsToday(editionDate);
  for (const t of newTrends) {
    existing.add(t.toLowerCase().trim());
  }
  const key = `seen_trends_${editionDate}`;
  const now = new Date();
  const trends = Array.from(existing).slice(0, 100);
  await db
    .insert(appSettings)
    .values({ key, value: { trends }, updatedAt: now })
    .onConflictDoUpdate({
      target: appSettings.key,
      set: { value: { trends }, updatedAt: now },
    });
}

// ============================================================================
// 6. Admin Settings Telemetry Snapshot
// ============================================================================
export const GROK_AUDIT_ESTIMATED_COST = {
  min_usd: 0.22,
  avg_usd: 0.37,
  max_usd: 0.75,
  cooldown_minutes: config.grokManualCooldownMinutes,
} as const;

export async function getPipelineDashboardTelemetry(usageDate = todayET()) {
  const [usageRows, stateRows, grokSchedule, grokCooldown] = await Promise.all([
    db
      .select()
      .from(pipelineUsageDaily)
      .where(eq(pipelineUsageDaily.usageDate, usageDate)),
    db.select().from(pipelineProviderState),
    getGrokAuditScheduleSetting(),
    getGrokManualCooldownStatus(),
  ]);

  const usageByProvider = new Map(usageRows.map((r) => [r.provider, r]));
  const stateByProvider = new Map(stateRows.map((r) => [r.provider, r]));
  const diag = getPipelineKeyDiagnostics();

  const providersConfig: Array<{
    provider: PipelineBudgetProvider | 'reddit';
    label: string;
    configured: boolean;
    dailyCapUsd: number;
  }> = [
    {
      provider: 'twitterapi_io',
      label: 'TwitterAPI.io (Primary X)',
      configured: diag.hasTwitterApiIo,
      dailyCapUsd: config.dailyCapsUsd.twitterapi_io,
    },
    {
      provider: 'socialdata',
      label: 'SocialData.tools (X Failover)',
      configured: diag.hasSocialData,
      dailyCapUsd: config.dailyCapsUsd.socialdata,
    },
    {
      provider: 'grok_x_search',
      label: 'xAI Grok (Blind-Spot Audit)',
      configured: diag.hasXai,
      dailyCapUsd: config.dailyCapsUsd.grok_x_search,
    },
    {
      provider: 'openrouter',
      label:
        editorialConfig.mode === 'legacy'
          ? `OpenRouter (${config.draftLlmModel})`
          : `OpenRouter (${editorialConfig.models.writer.model} + ${editorialConfig.models.editor.model})`,
      configured: diag.hasOpenRouter,
      dailyCapUsd: config.dailyCapsUsd.openrouter,
    },
    {
      provider: 'web_search',
      label:
        editorialConfig.webSearch.provider === 'octen' && editorialConfig.webSearch.tinyfishApiKey
          ? 'Web News Search (octen + tinyfish fallback)'
          : `Web News Search (${editorialConfig.webSearch.provider})`,
      configured:
        editorialConfig.webSearch.provider === 'google_news_rss' ||
        Boolean(editorialConfig.webSearch.octenApiKey || editorialConfig.webSearch.tinyfishApiKey),
      dailyCapUsd: config.dailyCapsUsd.web_search,
    },
    {
      provider: 'x_api_v2',
      label: 'Official X API v2 (Manual Fallback)',
      configured: diag.hasOfficialX,
      dailyCapUsd: config.dailyCapsUsd.x_api_v2,
    },
    {
      provider: 'reddit',
      label: 'Reddit OAuth2 (Free)',
      configured: diag.hasRedditOAuth,
      dailyCapUsd: 0,
    },
  ];

  let totalSpentTodayUsd = 0;
  const providers = providersConfig.map((p) => {
    const usage = usageByProvider.get(p.provider);
    const st = stateByProvider.get(p.provider);
    const spentUsd = usage?.estimatedCostUsd ?? 0;
    totalSpentTodayUsd += spentUsd;
    const circuitOpen = Boolean(st?.circuitOpenUntil && st.circuitOpenUntil.getTime() > Date.now());
    const capReached = p.dailyCapUsd > 0 && spentUsd >= p.dailyCapUsd;

    return {
      provider: p.provider,
      label: p.label,
      configured: p.configured,
      status: !p.configured
        ? ('disabled' as const)
        : circuitOpen
          ? ('circuit_open' as const)
          : capReached
            ? ('cap_reached' as const)
            : ('healthy' as const),
      requests_today: usage?.requests ?? 0,
      items_billed_today: usage?.itemsBilled ?? 0,
      estimated_cost_usd_today: Number(spentUsd.toFixed(4)),
      daily_cap_usd: p.dailyCapUsd,
      consecutive_failures: st?.consecutiveFailures ?? 0,
      circuit_open_until: circuitOpen && st?.circuitOpenUntil ? st.circuitOpenUntil.toISOString() : null,
      last_success_at: st?.lastSuccessAt ? st.lastSuccessAt.toISOString() : null,
      last_error: st?.lastError ?? null,
    };
  });

  const grokSpent = usageByProvider.get('grok_x_search')?.estimatedCostUsd ?? 0;
  const grokCap = config.dailyCapsUsd.grok_x_search;

  return {
    usage_date: usageDate,
    total_spent_usd_today: Number(totalSpentTodayUsd.toFixed(4)),
    critical_missing_keys: diag.criticalMissing,
    grok_audit: {
      configured: diag.hasXai,
      auto_enabled: grokSchedule.auto_enabled,
      run_time_et: grokSchedule.run_time_et,
      last_manual_run_at: grokCooldown.lastRunAt,
      cooldown_until: grokCooldown.cooldownUntil,
      cooldown_remaining_seconds: grokCooldown.remainingSeconds,
      can_run_now: diag.hasXai && grokCooldown.allowed && grokSpent < grokCap,
      estimated_cost_min_usd: GROK_AUDIT_ESTIMATED_COST.min_usd,
      estimated_cost_avg_usd: GROK_AUDIT_ESTIMATED_COST.avg_usd,
      estimated_cost_max_usd: GROK_AUDIT_ESTIMATED_COST.max_usd,
      spent_today_usd: Number(grokSpent.toFixed(4)),
      daily_cap_usd: grokCap,
      cooldown_minutes: config.grokManualCooldownMinutes,
    },
    providers,
  };
}
