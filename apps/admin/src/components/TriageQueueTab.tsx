import { useCallback, useEffect, useState } from 'react';
import { announce } from '@ui-sdk/core';
import { registerShortcut } from '@ui-sdk/core/shortcuts';
import { api, type EventListItem, type StoryArcSummary } from '@/lib/api';
import { Badge, Select } from '@/components/ui/primitives';
import { ArticleListFooter, ArticleListRow, ArticleWorkspace } from './articles/ArticleWorkspace';
import { CandidateArticle } from './articles/CandidateArticle';
import { ARTICLE_PAGE_SIZE, useArticleList } from './articles/useArticleList';

const statuses = ['all', 'pending', 'approved', 'auto_published', 'dismissed'] as const;
type Status = typeof statuses[number];

export function TriageQueueTab({ stories, events, lastSweepAt, onNotify, onDataChanged }: {
  stories: StoryArcSummary[];
  events: EventListItem[];
  lastSweepAt: string | null;
  onNotify: (msg: string, tone?: 'ok' | 'err') => void;
  onDataChanged: () => void;
}) {
  const [status, setStatus] = useState<Status>('all');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const fetchPage = useCallback(async (offset: number, signal: AbortSignal) => {
    const { data } = await api.GET('/admin/candidates', {
      params: { query: { status, limit: ARTICLE_PAGE_SIZE, offset } },
      signal,
    });
    if (!data) throw new Error('Could not load candidates');
    return { items: data.candidates, nextOffset: data.next_offset };
  }, [status]);
  const { reload, items, ...list } = useArticleList(fetchPage, lastSweepAt);
  const selected = items.find((candidate) => candidate.id === selectedId) ?? items[0];

  const dismiss = useCallback(async (id: string) => {
    setBusy(true);
    try {
      const { error } = await api.POST('/admin/candidates/{id}/dismiss', {
        params: { path: { id } },
        body: { reason: 'not_newsworthy' },
      });
      if (error) throw error;
      onNotify('Candidate dismissed.');
      announce('Candidate dismissed');
      await reload();
    } catch {
      onNotify('Couldn’t dismiss the candidate.', 'err');
    } finally {
      setBusy(false);
    }
  }, [onNotify, reload]);

  useEffect(() => {
    const blocked = (e: KeyboardEvent) => busy || document.querySelector('dialog[open]') ||
      (e.target instanceof HTMLElement && e.target.closest('input, textarea, select, [contenteditable=true]'));

    const move = (direction: number) => (e: KeyboardEvent) => {
      if (blocked(e) || items.length === 0) return;
      e.preventDefault();
      const index = items.findIndex((candidate) => candidate.id === selected?.id);
      const next = (index + direction + items.length) % items.length;
      setSelectedId(items[next].id);
      announce(`Selected article ${next + 1} of ${items.length}`);
    };

    const offJ = registerShortcut('j', move(1));
    const offK = registerShortcut('k', move(-1));
    const offD = registerShortcut('d', (e) => {
      if (blocked(e) || !selected || selected.triage_status !== 'pending') return;
      e.preventDefault();
      void dismiss(selected.id);
    });
    return () => { offJ(); offK(); offD(); };
  }, [busy, items, selected, dismiss]);

  return (
    <ArticleWorkspace title="Generated articles" detailKey={selected?.id ?? null}
      controls={(
        <Select aria-label="Filter generated articles by status" disabled={busy} value={status}
          onChange={(e) => { setStatus(e.target.value as Status); setSelectedId(null); }}
          className="h-8 w-auto px-2 py-1 text-xs"
        >
          {statuses.map((value) => <option key={value} value={value}>{value === 'all' ? 'All statuses' : value.replaceAll('_', ' ')}</option>)}
        </Select>
      )}
      list={(
        <>
          {items.map((candidate) => {
            const headline = candidate.llm_draft?.headline;
            return (
              <ArticleListRow key={candidate.id} headline={typeof headline === 'string' && headline ? headline : 'Untitled article'}
                meta={candidate.edition_date} selected={candidate.id === selected?.id}
                badge={<Badge variant={candidate.triage_status === 'pending' ? 'warn' : 'default'} className="capitalize">{candidate.triage_status.replaceAll('_', ' ')}</Badge>}
                onSelect={() => { if (!busy) setSelectedId(candidate.id); }} />
            );
          })}
          <ArticleListFooter {...list} empty={items.length === 0} onRetry={list.retry} onLoadMore={list.loadMore} />
        </>
      )}
    >
      {selected ? (
        <CandidateArticle key={selected.id} candidate={selected} stories={stories} events={events}
          busy={busy} onBusyChange={setBusy} onDismiss={() => void dismiss(selected.id)}
          onNotify={onNotify} onRefresh={reload} onApproved={onDataChanged} />
      ) : <p className="p-4 text-sm text-secondary">{list.loading ? 'Loading articles…' : 'Select a generated article to review.'}</p>}
    </ArticleWorkspace>
  );
}
