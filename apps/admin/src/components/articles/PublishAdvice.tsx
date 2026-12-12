import { ChevronDown } from 'lucide-react';
import type { IngestionCandidate } from '@/lib/api';
import { Badge } from '@/components/ui/primitives';

type Advice = NonNullable<IngestionCandidate['publish_advice']>;
const decisions = {
  priority: ['Ready now', 'success'],
  ready: ['Ready', 'success'],
  watch: ['Watch', 'accent'],
  revise: ['Revise', 'warn'],
  hold: ['Hold', 'danger'],
  low: ['Low priority', 'default'],
} as const;

export function AdviceBadge({ advice, edited }: { advice: Advice; edited: boolean }) {
  const [label, tone] = decisions[advice.decision];
  return edited ? (
    <Badge variant="warn">Edited · Recheck</Badge>
  ) : (
    <Badge variant={tone} className="tabular-nums">
      {label}
      {advice.hold_label && ` · ${advice.hold_label}`} · {advice.score}/100
    </Badge>
  );
}

function localTime(date: string) {
  return new Date(date).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function watchNote(advice: Advice) {
  if (advice.monitoring === 'budget') return 'Monitoring stopped at the daily budget limit.';
  if (advice.monitoring === 'unavailable') return 'No fresh engagement data available.';
  if (advice.next_check_at) return `Next engagement check around ${localTime(advice.next_check_at)}.`;
  if (advice.monitoring === 'complete') return 'Monitoring finished.';
  if (advice.decision === 'watch') return 'No live checks scheduled.';
  return null;
}

export function PublishAdvice({ advice, edited }: { advice: Advice; edited: boolean }) {
  const note = watchNote(advice);
  return (
    <section
      aria-label="Publish recommendation"
      className="border-y border-line bg-surface/40 px-4 py-3 text-xs sm:px-6"
    >
      <details className="group">
        <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2 rounded-sm focus-visible:outline-accent [&::-webkit-details-marker]:hidden">
          <span className="font-semibold">Publish score</span>
          <AdviceBadge advice={advice} edited={edited} />
          <span className="ml-auto flex items-center gap-1 text-secondary">
            {advice.signals.length} signals
            <ChevronDown aria-hidden="true" className="size-4 group-open:rotate-180" />
          </span>
        </summary>
        <div className="mt-3 divide-y divide-line border-y border-line">
          {advice.signals.map((signal) => (
            <div
              key={signal.label}
              className="grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-0.5 py-2 sm:grid-cols-[10rem_1fr_auto]"
            >
              <span className="font-medium">
                {signal.label} <span className="text-secondary">· {signal.weight}%</span>
              </span>
              <span className="col-span-2 row-start-2 text-secondary sm:col-span-1 sm:col-start-2 sm:row-start-1">
                {signal.basis}
              </span>
              <span className="font-mono font-semibold tabular-nums">{signal.score}</span>
            </div>
          ))}
        </div>
        <p className="mt-2 leading-5 text-secondary">
          Scores are weighted out of 100. Ready starts at 75 and Ready now at 85. Evidence, relevance and
          editorial checks can override the score. You decide whether to publish.
        </p>
        {advice.last_observed_at && (
          <p className="mt-1 text-secondary">
            {advice.checks} engagement {advice.checks === 1 ? 'check' : 'checks'} · Last at{' '}
            {localTime(advice.last_observed_at)} · {advice.replies_sampled} replies sampled
          </p>
        )}
      </details>
      <div aria-live="polite" className="mt-1.5 space-y-1 leading-5 text-secondary">
        {edited && <p>Scores reflect the original draft. Review your edits before publishing.</p>}
        {(!edited || advice.decision === 'hold' || advice.decision === 'revise') &&
          advice.reasons.map((reason) => <p key={reason}>{reason}</p>)}
        {note && <p>{note}</p>}
      </div>
    </section>
  );
}
