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
      <div className="flex flex-wrap items-center gap-1">
        {(['open', 'resolved', 'ignored', 'all'] as const).map((st) => (
          <Button
            key={st}
            size="sm"
            aria-pressed={filter === st}
            className="capitalize"
            variant={filter === st ? 'accent' : 'ghost'}
            onClick={() => setFilter(st)}
          >
            {st}
          </Button>
        ))}
      </div>

      <Panel className="divide-y divide-line overflow-hidden">
        {loading ? (
          <div className="p-6 text-xs text-secondary">Loading submissions…</div>
        ) : items.length === 0 ? (
          <div className="p-8 text-center text-xs text-secondary">
            {filter === 'all' ? 'No submissions yet.' : `No ${filter} submissions.`}
          </div>
        ) : (
          items.map((sub) => (
            <div key={sub.id} className="p-4 sm:p-5 flex flex-col sm:flex-row sm:items-start justify-between gap-4">
              <div className="space-y-2 min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={sub.kind === 'error_report' ? 'danger' : 'accent'}>
                    {sub.kind === 'error_report'
                      ? 'Error report'
                      : sub.kind === 'tweet_submission'
                        ? 'Tweet or thread'
                        : 'Reader tip'}
                  </Badge>
                  <Badge variant={sub.status === 'open' ? 'warn' : 'success'}>{sub.status}</Badge>
                  <span className="text-xs text-secondary">
                    {formatShortTime(sub.created_at)}
                  </span>
                  {sub.reporter_email && (
                    <span className="text-xs text-secondary">
                      From {sub.reporter_email}
                    </span>
                  )}
                </div>

                {sub.story_arc_slug && (
                  <div className="text-xs text-secondary">
                    Timeline{' '}
                    <a
                      href={`${PUBLIC_SITE_URL}/story/${sub.story_arc_slug}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-accent hover:underline"
                    >
                      {sub.story_arc_title || sub.story_arc_slug} ↗
                    </a>
                  </div>
                )}

                {sub.event_slug && (
                  <div className="text-xs text-secondary">
                    Story{' '}
                    <a
                      href={`${PUBLIC_SITE_URL}/event/${sub.event_slug}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-accent hover:underline"
                    >
                      {sub.event_headline || sub.event_slug} ↗
                    </a>
                  </div>
                )}

                <p className="text-sm text-ink leading-relaxed whitespace-pre-line">
                  {sub.message}
                </p>

                {sub.source_url && (
                  <a
                    href={sub.source_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-xs text-accent hover:underline break-all"
                  >
                    <span>{sub.source_url}</span>
                    <ExternalLink className="h-3 w-3 shrink-0" />
                  </a>
                )}
              </div>

              <div className="flex sm:flex-col gap-1.5 shrink-0">
                {sub.status !== 'resolved' && (
                  <Button size="sm" variant="success" onClick={() => void updateStatus(sub.id, 'resolved')}>
                    Resolve
                  </Button>
                )}
                {sub.status !== 'ignored' && (
                  <Button size="sm" variant="outline" onClick={() => void updateStatus(sub.id, 'ignored')}>
                    Ignore
                  </Button>
                )}
                {sub.status !== 'open' && (
                  <Button size="sm" variant="ghost" onClick={() => void updateStatus(sub.id, 'open')}>
                    Reopen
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
