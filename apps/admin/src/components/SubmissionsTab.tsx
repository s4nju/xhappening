import { useCallback, useEffect, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import { api, PUBLIC_SITE_URL, type Submission } from '@/lib/api';
import { formatShortTime } from '@/lib/utils';
import { Badge, Button, Panel } from '@/components/ui/primitives';

export function SubmissionsTab({
  onNotify,
}: {
  onNotify: (msg: string, tone?: 'ok' | 'err') => void;
}) {
  const [filter, setFilter] = useState<'open' | 'resolved' | 'ignored' | 'all'>('open');
  const [items, setItems] = useState<Submission[]>([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const { data } = await api.GET('/admin/submissions', {
        params: { query: { status: filter } },
      });
      setItems(data?.submissions ?? []);
    } finally {
      setLoading(false);
    }
  }, [filter]);

  useEffect(() => {
    void load();
  }, [load]);

  async function updateStatus(id: string, status: 'open' | 'resolved' | 'ignored') {
    const { error } = await api.PATCH('/admin/submissions/{id}', {
      params: { path: { id } },
      body: { status },
    });
    if (error) onNotify('Failed to update submission.', 'err');
    else {
      onNotify(`Submission marked ${status}.`);
      await load();
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1.5">
          {(['open', 'resolved', 'ignored', 'all'] as const).map((st) => (
            <Button
              key={st}
              size="sm"
              variant={filter === st ? 'default' : 'outline'}
              onClick={() => setFilter(st)}
            >
              {st}
            </Button>
          ))}
        </div>
        <span className="wire-mono text-[11px] text-[#9CA3AF]">
          TURNSTILE-PROTECTED READER TIPS &amp; ERROR REPORTS
        </span>
      </div>

      <Panel className="divide-y divide-[#26262C] overflow-hidden">
        {loading ? (
          <div className="p-6 wire-mono text-xs text-[#71717A]">LOADING SUBMISSIONS...</div>
        ) : items.length === 0 ? (
          <div className="p-8 text-center wire-mono text-xs text-[#71717A]">
            NO {filter.toUpperCase()} SUBMISSIONS.
          </div>
        ) : (
          items.map((sub) => (
            <div key={sub.id} className="p-4 sm:p-5 flex flex-col sm:flex-row sm:items-start justify-between gap-4">
              <div className="space-y-2 min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={sub.kind === 'error_report' ? 'danger' : 'lime'}>
                    {sub.kind === 'error_report'
                      ? 'ERROR REPORT'
                      : sub.kind === 'tweet_submission'
                        ? 'TWEET / THREAD'
                        : 'READER TIP'}
                  </Badge>
                  <Badge variant={sub.status === 'open' ? 'warn' : 'emerald'}>{sub.status}</Badge>
                  <span className="wire-mono text-[11px] text-[#71717A]">
                    {formatShortTime(sub.created_at)}
                  </span>
                  {sub.reporter_email && (
                    <span className="wire-mono text-[11px] text-[#9CA3AF]">
                      FROM: {sub.reporter_email}
                    </span>
                  )}
                </div>

                {sub.event_slug && (
                  <div className="wire-mono text-[11px] text-[#9CA3AF]">
                    STORY:{' '}
                    <a
                      href={`${PUBLIC_SITE_URL}/event/${sub.event_slug}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-[#D9FF00] hover:underline"
                    >
                      {sub.event_headline || sub.event_slug} ↗
                    </a>
                  </div>
                )}

                <p className="text-sm text-[#F4F4F5] leading-relaxed whitespace-pre-line">
                  {sub.message}
                </p>

                {sub.source_url && (
                  <a
                    href={sub.source_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 wire-mono text-xs text-[#FF3B1D] hover:underline break-all"
                  >
                    <span>{sub.source_url}</span>
                    <ExternalLink className="h-3 w-3 shrink-0" />
                  </a>
                )}
              </div>

              <div className="flex sm:flex-col gap-1.5 shrink-0">
                {sub.status !== 'resolved' && (
                  <Button size="sm" variant="emerald" onClick={() => void updateStatus(sub.id, 'resolved')}>
                    RESOLVE
                  </Button>
                )}
                {sub.status !== 'ignored' && (
                  <Button size="sm" variant="outline" onClick={() => void updateStatus(sub.id, 'ignored')}>
                    IGNORE
                  </Button>
                )}
                {sub.status !== 'open' && (
                  <Button size="sm" variant="ghost" onClick={() => void updateStatus(sub.id, 'open')}>
                    REOPEN
                  </Button>
                )}
              </div>
            </div>
          ))
        )}
      </Panel>
    </div>
  );
}
