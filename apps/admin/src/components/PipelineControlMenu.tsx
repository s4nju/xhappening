import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  Clock,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  X,
} from 'lucide-react';
import { api } from '@/lib/api';
import { cn, formatShortTime } from '@/lib/utils';
import { Badge, Button, Input, Switch } from '@/components/ui/primitives';

export interface PipelineProviderStatus {
  provider: string;
  label: string;
  configured: boolean;
  status: 'healthy' | 'disabled' | 'circuit_open' | 'cap_reached';
  requests_today: number;
  items_billed_today: number;
  estimated_cost_usd_today: number;
  daily_cap_usd: number;
  consecutive_failures: number;
  circuit_open_until: string | null;
  last_success_at: string | null;
  last_error: string | null;
}

export interface GrokAuditTelemetry {
  configured: boolean;
  auto_enabled: boolean;
  run_time_et: string;
  last_manual_run_at: string | null;
  cooldown_until: string | null;
  cooldown_remaining_seconds: number;
  can_run_now: boolean;
  estimated_cost_min_usd: number;
  estimated_cost_avg_usd: number;
  estimated_cost_max_usd: number;
  spent_today_usd: number;
  daily_cap_usd: number;
  cooldown_minutes: number;
}

export interface PipelineTelemetry {
  usage_date: string;
  total_spent_usd_today: number;
  critical_missing_keys: string[];
  grok_audit: GrokAuditTelemetry;
  providers: PipelineProviderStatus[];
}

function formatUsd(val: number): string {
  return `$${val.toFixed(2)}`;
}

function formatCooldown(seconds: number): string {
  if (seconds <= 0) return 'Ready';
  const mins = Math.ceil(seconds / 60);
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    const rem = mins % 60;
    return rem > 0 ? `${hrs}h ${rem}m left` : `${hrs}h left`;
  }
  return `${mins}m left`;
}

export function PipelineControlMenu({
  autopilotEnabled,
  lastSweepAt,
  telemetry,
  onToggleAutopilot,
  onNotify,
  onRefresh,
}: {
  autopilotEnabled: boolean;
  lastSweepAt: string | null;
  telemetry: PipelineTelemetry | null;
  onToggleAutopilot: (next: boolean) => Promise<void>;
  onNotify: (msg: string, tone?: 'ok' | 'err') => void;
  onRefresh: () => Promise<void>;
}) {
  const [sweepingFast, setSweepingFast] = useState(false);
  const [sweepProgressLabel, setSweepProgressLabel] = useState<string | null>(null);
  const [runningGrok, setRunningGrok] = useState(false);
  const [savingSchedule, setSavingSchedule] = useState(false);
  const [confirmGrokOpen, setConfirmGrokOpen] = useState(false);
  const [timeInput, setTimeInput] = useState(telemetry?.grok_audit.run_time_et ?? '18:30');
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (telemetry?.grok_audit.run_time_et) {
      setTimeInput(telemetry.grok_audit.run_time_et);
    }
  }, [telemetry?.grok_audit.run_time_et]);

  // Live countdown ticker while a Grok cooldown is active
  const cooldownUntilMs = telemetry?.grok_audit.cooldown_until
    ? Date.parse(telemetry.grok_audit.cooldown_until)
    : 0;
  const liveCooldownSec =
    cooldownUntilMs > 0 ? Math.max(0, Math.ceil((cooldownUntilMs - nowMs) / 1000)) : 0;

  useEffect(() => {
    if (liveCooldownSec <= 0) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 15_000);
    return () => window.clearInterval(id);
  }, [liveCooldownSec]);

  const grok = telemetry?.grok_audit ?? null;
  const grokCapReached = grok ? grok.spent_today_usd >= grok.daily_cap_usd : false;
  const grokCanRunNow = Boolean(
    grok && grok.configured && !grokCapReached && liveCooldownSec === 0 && !runningGrok,
  );
  const hasAlerts = Boolean(
    telemetry &&
      (telemetry.critical_missing_keys.length > 0 ||
        telemetry.providers.some((p) => p.status === 'circuit_open' || p.status === 'cap_reached')),
  );

  async function pollSweepUntilDone(sweepId: string, labelPrefix: string) {
    const started = Date.now();
    while (Date.now() - started < 5 * 60_000) {
      await new Promise((r) => setTimeout(r, 2500));
      const { data: statusData, error: statusErr } = await api.GET('/admin/pipeline/sweeps/{sweepId}', {
        params: { path: { sweepId } },
      });
      if (statusErr || !statusData) break;

      const doneRuns = statusData.runs.filter((r) => r.status !== 'running').length;
      const totalRuns = statusData.clusters_selected || statusData.runs.length;
      setSweepProgressLabel(
        totalRuns > 0
          ? `${statusData.current_stage} (${doneRuns}/${totalRuns} stories)`
          : `${statusData.current_stage}…`,
      );

      if (statusData.status !== 'running') {
        if (statusData.status === 'failed' || statusData.status === 'interrupted') {
          onNotify(statusData.error_message || `${labelPrefix} ended (${statusData.status}).`, 'err');
        } else {
          onNotify(
            `${labelPrefix} complete: ${statusData.signals_collected} signals, ${statusData.candidates_created} candidates (est. $${statusData.estimated_cost_usd.toFixed(3)}).`,
          );
        }
        await onRefresh();
        return;
      }
    }
    onNotify(`${labelPrefix} is still running in background — refresh shortly.`, 'ok');
    await onRefresh();
  }

  async function handleRunFastSweep() {
    setSweepingFast(true);
    setSweepProgressLabel('starting…');
    try {
      const { data, error } = await api.POST('/admin/pipeline/sweep', {
        body: { mode: 'fast' },
      });
      if (error || !data) {
        const errMsg =
          error && typeof error === 'object' && 'error' in error && typeof error.error === 'string'
            ? error.error
            : 'Fast wire sweep failed.';
        onNotify(errMsg, 'err');
      } else if ('sweep_id' in data && data.status === 'running' && data.sweep_id) {
        await pollSweepUntilDone(data.sweep_id, 'Editorial sweep');
      } else if ('signals_collected' in data) {
        onNotify(
          `Fast sweep complete: ${data.signals_collected} signals, ${data.candidates_created} candidates.`,
        );
        await onRefresh();
      }
    } finally {
      setSweepingFast(false);
      setSweepProgressLabel(null);
    }
  }

  async function handleToggleGrokAuto(next: boolean) {
    setSavingSchedule(true);
    try {
      const { error } = await api.PATCH('/admin/settings/grok-audit', {
        body: { auto_enabled: next },
      });
      if (error) {
        onNotify('Failed to update Grok Audit auto-run setting.', 'err');
      } else {
        onNotify(
          next
            ? `Grok Blind-Spot Audit auto-run ENABLED daily at ${timeInput} ET.`
            : 'Grok Blind-Spot Audit auto-run disabled.',
        );
        await onRefresh();
      }
    } finally {
      setSavingSchedule(false);
    }
  }

  async function handleSaveGrokTime() {
    if (!/^([01]\d|2[0-3]):([0-5]\d)$/.test(timeInput)) {
      onNotify('Run time must be HH:MM (24-hour ET).', 'err');
      return;
    }
    setSavingSchedule(true);
    try {
      const { error } = await api.PATCH('/admin/settings/grok-audit', {
        body: { run_time_et: timeInput },
      });
      if (error) {
        onNotify('Failed to save Grok Audit schedule time.', 'err');
      } else {
        onNotify(`Grok Blind-Spot Audit schedule time set to ${timeInput} ET.`);
        await onRefresh();
      }
    } finally {
      setSavingSchedule(false);
    }
  }

  async function handleConfirmedGrokRun() {
    setConfirmGrokOpen(false);
    setRunningGrok(true);
    try {
      const { data, error } = await api.POST('/admin/pipeline/sweep', {
        body: { mode: 'grok_audit' },
      });
      if (error || !data) {
        const errMsg =
          error && typeof error === 'object' && 'error' in error && typeof error.error === 'string'
            ? error.error
            : 'Grok Blind-Spot Audit failed.';
        onNotify(errMsg, 'err');
      } else if ('sweep_id' in data && data.status === 'running' && data.sweep_id) {
        setNowMs(Date.now());
        await pollSweepUntilDone(data.sweep_id, 'Grok Audit');
      } else if ('signals_collected' in data) {
        onNotify(
          `Grok Audit complete: ${data.signals_collected} blind-spot signal(s), ${data.candidates_created} new candidate(s). Cooldown active for ${grok?.cooldown_minutes ?? 60}m.`,
        );
        setNowMs(Date.now());
        await onRefresh();
      }
    } finally {
      setRunningGrok(false);
    }
  }

  return (
    <>
      <details className="group relative ml-auto">
        <summary className="flex h-9 cursor-pointer list-none items-center gap-2 rounded-full border border-line px-3 text-sm font-medium hover:bg-surface [&::-webkit-details-marker]:hidden">
          {hasAlerts && (
            <span
              className="size-2 rounded-full bg-warning"
              title="Missing required key or provider warning"
            />
          )}
          <span>Pipeline</span>
          {telemetry && (
            <span className="rounded-full bg-surface-hover px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-secondary">
              {formatUsd(telemetry.total_spent_usd_today)}
            </span>
          )}
          <ChevronDown
            aria-hidden="true"
            className="size-3.5 text-secondary group-open:rotate-180"
          />
        </summary>

        <div className="absolute right-0 z-30 mt-2 max-h-[calc(100dvh-4rem)] w-[min(24rem,calc(100vw-2rem))] space-y-4 overflow-y-auto rounded-2xl border border-line bg-surface p-4 shadow-xl">
          {/* Critical Missing Keys Banner */}
          {telemetry && telemetry.critical_missing_keys.length > 0 && (
            <div className="rounded-xl border border-danger/35 bg-danger/10 p-3 text-xs text-danger space-y-1">
              <div className="flex items-center gap-1.5 font-semibold">
                <ShieldAlert className="size-3.5 shrink-0" />
                <span>Missing critical pipeline keys</span>
              </div>
              <ul className="list-disc pl-4 space-y-0.5 text-[11px]">
                {telemetry.critical_missing_keys.map((k) => (
                  <li key={k}>{k}</li>
                ))}
              </ul>
            </div>
          )}

          {/* Autopilot & Fast Wire Sweep */}
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2 text-sm">
              <span>Autopilot</span>
              <Switch
                checked={autopilotEnabled}
                onCheckedChange={(enabled) => void onToggleAutopilot(enabled)}
                label="Autopilot"
              />
            </div>

            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="text-secondary">Last sweep</span>
              <span className="tabular-nums">{formatShortTime(lastSweepAt)}</span>
            </div>

            <Button
              size="sm"
              variant="outline"
              className="w-full"
              disabled={sweepingFast || runningGrok}
              onClick={() => void handleRunFastSweep()}
            >
              <RefreshCw
                aria-hidden="true"
                className={cn('size-3.5', sweepingFast && 'motion-safe:animate-spin')}
              />
              {sweepingFast
                ? `Running sweep (${sweepProgressLabel ?? 'working…'})`
                : 'Run fast wire sweep'}
            </Button>
          </div>

          {/* Grok Blind-Spot Audit Controls */}
          <div className="space-y-3 border-t border-line pt-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-sm font-semibold">
                <Sparkles className="size-3.5 text-accent" />
                <span>Grok Blind-Spot Audit</span>
              </div>
              {grok && (
                <Badge
                  variant={
                    !grok.configured
                      ? 'default'
                      : grokCapReached
                        ? 'warn'
                        : liveCooldownSec > 0
                          ? 'accent'
                          : 'success'
                  }
                >
                  {!grok.configured
                    ? 'Key unset'
                    : grokCapReached
                      ? 'Cap hit'
                      : liveCooldownSec > 0
                        ? formatCooldown(liveCooldownSec)
                        : 'Ready'}
                </Badge>
              )}
            </div>

            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="text-secondary">Auto-run daily (ET)</span>
              <Switch
                checked={Boolean(grok?.auto_enabled)}
                disabled={!grok?.configured || savingSchedule}
                onCheckedChange={(enabled) => void handleToggleGrokAuto(enabled)}
                label="Auto-run Grok Blind-Spot Audit daily"
              />
            </div>

            <div className="flex items-center gap-2">
              <div className="flex flex-1 items-center gap-1.5">
                <Clock className="size-3.5 text-secondary shrink-0" />
                <Input
                  type="time"
                  aria-label="Grok audit daily run time (ET)"
                  value={timeInput}
                  disabled={!grok?.configured || savingSchedule}
                  onChange={(e) => setTimeInput(e.target.value)}
                  className="h-8 py-1 text-xs font-mono"
                />
              </div>
              <Button
                size="sm"
                variant="outline"
                disabled={
                  !grok?.configured ||
                  savingSchedule ||
                  timeInput === grok?.run_time_et
                }
                onClick={() => void handleSaveGrokTime()}
              >
                Save ET
              </Button>
            </div>

            <Button
              size="sm"
              variant="accent"
              className="w-full"
              disabled={!grokCanRunNow || sweepingFast}
              onClick={() => setConfirmGrokOpen(true)}
            >
              <Sparkles
                aria-hidden="true"
                className={cn('size-3.5', runningGrok && 'motion-safe:animate-pulse')}
              />
              {runningGrok
                ? 'Running Grok audit…'
                : !grok?.configured
                  ? 'Grok disabled (set XAI_API_KEY)'
                  : grokCapReached
                    ? `Daily cap hit (${formatUsd(grok.spent_today_usd)}/${formatUsd(grok.daily_cap_usd)})`
                    : liveCooldownSec > 0
                      ? `Cooldown (${formatCooldown(liveCooldownSec)})`
                      : `Run Grok Audit (~${formatUsd(grok?.estimated_cost_avg_usd ?? 0.37)})`}
            </Button>
          </div>

          {/* Daily Spend & Provider Health */}
          {telemetry && (
            <div className="space-y-2 border-t border-line pt-3">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-secondary">
                  Today ({telemetry.usage_date})
                </span>
                <span className="font-mono font-semibold tabular-nums">
                  {formatUsd(telemetry.total_spent_usd_today)} spent
                </span>
              </div>
              <div className="space-y-1.5">
                {telemetry.providers.map((p) => (
                  <div
                    key={p.provider}
                    className="flex items-center justify-between gap-2 text-[11px]"
                    title={p.last_error ?? undefined}
                  >
                    <span className="truncate text-secondary">{p.label}</span>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {p.daily_cap_usd > 0 && (
                        <span className="font-mono tabular-nums text-ink">
                          {formatUsd(p.estimated_cost_usd_today)}/{formatUsd(p.daily_cap_usd)}
                        </span>
                      )}
                      <Badge
                        variant={
                          p.status === 'healthy'
                            ? 'success'
                            : p.status === 'disabled'
                              ? 'default'
                              : p.status === 'cap_reached'
                                ? 'warn'
                                : 'danger'
                        }
                        className="px-1.5 py-0 text-[10px]"
                      >
                        {p.status.replace('_', ' ')}
                      </Badge>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </details>

      {/* Grok Audit Confirmation Dialog */}
      {confirmGrokOpen && grok && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="grok-confirm-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-bg/75 p-4 backdrop-blur-sm"
        >
          <div className="w-full max-w-md space-y-4 rounded-2xl border border-line bg-surface p-5 shadow-2xl">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2">
                <Sparkles className="size-4 text-accent" />
                <h2 id="grok-confirm-title" className="font-display text-base font-bold">
                  Run Grok Blind-Spot Audit?
                </h2>
              </div>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setConfirmGrokOpen(false)}
                className="rounded-lg p-1 text-secondary hover:bg-surface-hover hover:text-ink cursor-pointer"
              >
                <X className="size-4" />
              </button>
            </div>

            <p className="text-sm text-secondary leading-relaxed">
              This sends today&apos;s covered headlines to xAI <code className="font-mono text-xs text-ink">grok-4.3</code> with{' '}
              <code className="font-mono text-xs text-ink">x_search</code> (capped at 3 turns) to find up to 4 viral X-native stories, ratios, or memes missed by fast sweeps.
            </p>

            <div className="space-y-2 rounded-xl border border-line bg-bg p-3 text-xs">
              <div className="flex items-center justify-between">
                <span className="text-secondary">Estimated run cost</span>
                <span className="font-mono font-semibold text-ink">
                  ~{formatUsd(grok.estimated_cost_min_usd)} – {formatUsd(grok.estimated_cost_avg_usd)} (avg {formatUsd(grok.estimated_cost_avg_usd)})
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-secondary">xAI spend today / cap</span>
                <span className="font-mono text-ink">
                  {formatUsd(grok.spent_today_usd)} / {formatUsd(grok.daily_cap_usd)}
                </span>
              </div>
              <div className="flex items-center gap-1.5 pt-1 text-warning border-t border-line">
                <AlertTriangle className="size-3.5 shrink-0" />
                <span>
                  Once started, manual Grok Audit is locked for {grok.cooldown_minutes} minutes.
                </span>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-1">
              <Button size="sm" variant="ghost" onClick={() => setConfirmGrokOpen(false)}>
                Cancel
              </Button>
              <Button size="sm" variant="default" onClick={() => void handleConfirmedGrokRun()}>
                Confirm &amp; Run (~{formatUsd(grok.estimated_cost_avg_usd)})
              </Button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
