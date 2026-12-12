import { AdviceBadge } from './articles/PublishAdvice';
import { useCallback, useEffect, useRef, useState } from 'react';
import { announce } from '@ui-sdk/core';
import { registerShortcut } from '@ui-sdk/core/shortcuts';
import { Loader2 } from 'lucide-react';
import { api, type EventListItem, type IngestionCandidate, type StoryArcSummary } from '@/lib/api';
import { Badge, Select } from '@/components/ui/primitives';
import { ArticleListFooter, ArticleListRow, ArticleWorkspace } from './articles/ArticleWorkspace';
import { CANDIDATE_ACTION_LABELS, CandidateArticle, type CandidatePendingAction } from './articles/CandidateArticle';
import type { DraftFields, ParsedContinuityProposal } from './articles/candidateDraft';
import { ARTICLE_PAGE_SIZE, useArticleList } from './articles/useArticleList';

const statuses = ['all', 'pending', 'approved', 'auto_published', 'dismissed'] as const;
type Status = typeof statuses[number];

function candidateLabel(candidate: IngestionCandidate, draft?: DraftFields): string {
  const raw = (
    draft?.headline
    || (typeof candidate.llm_draft?.headline === 'string' ? candidate.llm_draft.headline : '')
  ).trim();
  if (!raw) return 'Untitled article';
  return raw.length > 48 ? `${raw.slice(0, 47)}…` : raw;
}

export function TriageQueueTab({ stories, events, lastSweepAt, onNotify, onDataChanged }: {
  stories: StoryArcSummary[];
  events: EventListItem[];
  lastSweepAt: string | null;
  onNotify: (msg: string, tone?: 'ok' | 'err') => void;
  onDataChanged: () => void;
}) {
  const [status, setStatus] = useState<Status>('all');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [pendingActions, setPendingActions] = useState<Record<string, CandidatePendingAction>>({});
  const [removingReceipts, setRemovingReceipts] = useState<Record<string, number>>({});
  const [draftsById, setDraftsById] = useState<Record<string, DraftFields>>({});

  const fetchPage = useCallback(async (offset: number, signal: AbortSignal) => {
    const { data } = await api.GET('/admin/candidates', {
      params: { query: { status, limit: ARTICLE_PAGE_SIZE, offset } },
      signal,
    });
    if (!data) throw new Error('Could not load candidates');
    return { items: data.candidates, nextOffset: data.next_offset };
  }, [status]);
  const { reload, setItems, items, ...list } = useArticleList(fetchPage, lastSweepAt);
  const selected = items.find((candidate) => candidate.id === selectedId) ?? items[0];

  const pendingActionsRef = useRef<Record<string, CandidatePendingAction>>({});
  const removingReceiptsRef = useRef<Record<string, number>>({});
  const statusRef = useRef<Status>(status);
  const selectedIdRef = useRef<string | null>(selectedId);
  const itemsRef = useRef<IngestionCandidate[]>(items);
  const hasMoreRef = useRef<boolean>(list.hasMore);

  useEffect(() => {
    statusRef.current = status;
    selectedIdRef.current = selectedId;
    itemsRef.current = items;
    hasMoreRef.current = list.hasMore;
  });

  // Refresh advice independently of pagination, selection and unsaved article edits.
  useEffect(() => {
    const controller = new AbortController();
    let busy = false;
    async function refreshAdvice() {
      if (busy || document.hidden) return;
      busy = true;
      const pending = itemsRef.current.filter(item => item.triage_status === 'pending');
      try {
        for (let i = 0; i < pending.length; i += 100) {
          const batch = pending.slice(i, i + 100);
          const { data } = await api.GET('/admin/candidates/advice', {
            params: { query: { ids: batch.map(row => row.id).join(',') } },
            signal: controller.signal,
          });
          if (!data || controller.signal.aborted) return;
          const byId = new Map(data.map(row => [row.id, row]));
          setItems(current => current.map(item => {
            const latest = byId.get(item.id);
            if (!latest || !batch.includes(item) || item.editorial_run_id !== latest.editorial_run_id) return item;
            return { ...item, publish_advice: latest.publish_advice };
          }));
        }
      } catch {
        // Keep the previous assessment while offline and retry on the next tick.
      } finally {
        busy = false;
      }
    }
    const timer = window.setInterval(refreshAdvice, 60_000);
    document.addEventListener('visibilitychange', refreshAdvice);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refreshAdvice);
    };
  }, [setItems]);

  const startAction = useCallback((id: string, action: CandidatePendingAction) => {
    if (pendingActionsRef.current[id]) return false;
    pendingActionsRef.current = { ...pendingActionsRef.current, [id]: action };
    setPendingActions(pendingActionsRef.current);
    return true;
  }, []);

  const finishAction = useCallback((id: string) => {
    if (!pendingActionsRef.current[id]) return;
    const next = { ...pendingActionsRef.current };
    delete next[id];
    pendingActionsRef.current = next;
    setPendingActions(next);
  }, []);

  const clearDraft = useCallback((id: string) => {
    setDraftsById((current) => {
      if (!(id in current)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
  }, []);

  const applyReviewedStatus = useCallback((id: string, nextStatus: 'approved' | 'dismissed') => {
    const activeFilter = statusRef.current;
    if (activeFilter === 'pending') {
      if (selectedIdRef.current === id) {
        const currentItems = itemsRef.current;
        const index = currentItems.findIndex((item) => item.id === id);
        if (index !== -1) {
          const remaining = [...currentItems.slice(0, index), ...currentItems.slice(index + 1)];
          setSelectedId(remaining[Math.min(index, remaining.length - 1)]?.id ?? null);
        }
      }
      setItems((current) => current.filter((item) => item.id !== id));
      if (itemsRef.current.length <= 1 && hasMoreRef.current) {
        void reload();
      }
      return;
    }

    if (activeFilter === 'all') {
      const reviewedAt = new Date().toISOString();
      setItems((current) => current.map((item) => (
        item.id === id
          ? {
              ...item,
              triage_status: nextStatus,
              publish_advice: null,
              reviewed_at: reviewedAt,
              ...(nextStatus === 'dismissed' ? { dismiss_reason: 'not_newsworthy' } : {}),
            }
          : item
      )));
      return;
    }

    if (activeFilter === nextStatus) {
      void reload();
    }
  }, [reload, setItems]);

  const approve = useCallback(async (candidate: IngestionCandidate, draft: DraftFields, publishImmediately: boolean) => {
    const appendUpdate = draft.action === 'append_update';
    const action: CandidatePendingAction = appendUpdate ? 'appending' : publishImmediately ? 'publishing' : 'saving';
    if (!startAction(candidate.id, action)) return;

    const label = candidateLabel(candidate, draft);
    const continuity = candidate.continuity_proposal as ParsedContinuityProposal | null;
    const tldr = draft.tldrText.split('\n').map((line) => line.trim()).filter(Boolean);

    try {
      const { data, error, response } = await api.POST('/admin/candidates/{id}/approve', {
        params: { path: { id: candidate.id } },
        body: {
          publish_immediately: publishImmediately,
          action_override: draft.action,
          matched_event_id: appendUpdate ? draft.matchedEventId || null : null,
          story_arc_id: draft.createNewStoryArc ? null : draft.storyArcId || null,
          headline: draft.headline || undefined,
          category: draft.category,
          tldr_bullets: tldr,
          background_context: draft.backgroundContext.trim() || null,
          origin_summary: draft.originSummary || undefined,
          discourse_summary: draft.discourseSummary || undefined,
          update_summary: appendUpdate ? draft.updateSummary || undefined : undefined,
          related_event_ids: continuity?.related_event_ids,
          create_new_story_arc: draft.createNewStoryArc || undefined,
          new_story_arc_title: draft.createNewStoryArc ? draft.newStoryArcTitle || undefined : undefined,
          new_story_arc_summary: draft.createNewStoryArc ? draft.newStoryArcSummary || undefined : undefined,
          backlink_prior_event_ids: draft.createNewStoryArc ? continuity?.related_prior_event_ids : undefined,
          update_arc_summary: draft.updateArcSummary,
          poster_r2_key: appendUpdate ? undefined : draft.posterR2Key || null,
        },
      });
      if (!data) {
        if (response.status === 409) {
          const detail = error && typeof error === 'object' && 'error' in error && typeof error.error === 'string'
            ? error.error
            : `“${label}” was already reviewed.`;
          onNotify(detail, 'err');
          void reload();
          return;
        }
        throw new Error('Approval failed');
      }
      const message = data.action === 'append_update'
        ? `Update appended for “${label}”.`
        : publishImmediately
          ? `Published “${label}”.`
          : `Draft saved for “${label}”.`;
      clearDraft(candidate.id);
      applyReviewedStatus(candidate.id, 'approved');
      onNotify(message);
      announce(message);
      onDataChanged();
    } catch {
      onNotify(`Couldn’t approve “${label}”. Check the article fields and try again.`, 'err');
    } finally {
      finishAction(candidate.id);
    }
  }, [applyReviewedStatus, clearDraft, finishAction, onDataChanged, onNotify, reload, startAction]);

  const redraft = useCallback(async (candidate: IngestionCandidate, instruction: string) => {
    if (!startAction(candidate.id, 'redrafting')) return;
    const label = candidateLabel(candidate);
    try {
      const { data } = await api.POST('/admin/candidates/{id}/redraft', {
        params: { path: { id: candidate.id } },
        body: { steer_instruction: instruction, force_reinvestigate: true },
      });
      if (!data) throw new Error('Redraft failed');
      clearDraft(candidate.id);
      setItems((current) => current.map((item) => (item.id === candidate.id ? data.candidate : item)));
      onNotify(`Redrafted “${label}”. Editor score ${Math.round(data.editor_score)}/100.`);
    } catch {
      onNotify(`Couldn’t redraft “${label}”.`, 'err');
    } finally {
      finishAction(candidate.id);
    }
  }, [clearDraft, finishAction, onNotify, setItems, startAction]);

  const dismiss = useCallback(async (candidate: IngestionCandidate) => {
    if (!startAction(candidate.id, 'dismissing')) return;
    const label = candidateLabel(candidate);
    try {
      const { error } = await api.POST('/admin/candidates/{id}/dismiss', {
        params: { path: { id: candidate.id } },
        body: { reason: 'not_newsworthy' },
      });
      if (error) throw error;
      clearDraft(candidate.id);
      applyReviewedStatus(candidate.id, 'dismissed');
      onNotify(`Dismissed “${label}”.`);
      announce(`Dismissed ${label}`);
    } catch {
      onNotify(`Couldn’t dismiss “${label}”.`, 'err');
    } finally {
      finishAction(candidate.id);
    }
  }, [applyReviewedStatus, clearDraft, finishAction, onNotify, startAction]);

  const removeReceipt = useCallback(async (candidate: IngestionCandidate, index: number) => {
    if (pendingActionsRef.current[candidate.id] || candidate.id in removingReceiptsRef.current) return;
    removingReceiptsRef.current = { ...removingReceiptsRef.current, [candidate.id]: index };
    setRemovingReceipts(removingReceiptsRef.current);
    try {
      const { data, error } = await api.DELETE('/admin/candidates/{id}/receipts/{index}', {
        params: { path: { id: candidate.id, index } },
      });
      if (error || !data) throw new Error('Remove receipt failed');
      setItems((current) => current.map((item) => (
        item.id === candidate.id ? { ...item, hydrated_receipts: data.hydrated_receipts, publish_advice: data.publish_advice } : item
      )));
      onNotify('Attached post removed.');
    } catch {
      onNotify('Couldn’t remove the attached post.', 'err');
    } finally {
      const next = { ...removingReceiptsRef.current };
      delete next[candidate.id];
      removingReceiptsRef.current = next;
      setRemovingReceipts(next);
    }
  }, [onNotify, setItems]);

  useEffect(() => {
    const blocked = (e: KeyboardEvent) => document.querySelector('dialog[open]') ||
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
      if (blocked(e) || !selected || selected.triage_status !== 'pending' || pendingActionsRef.current[selected.id]) return;
      e.preventDefault();
      void dismiss(selected);
    });
    return () => { offJ(); offK(); offD(); };
  }, [items, selected, dismiss]);

  return (
    <ArticleWorkspace title="Generated articles" detailKey={selected?.id ?? null}
      controls={(
        <Select aria-label="Filter generated articles by status" value={status}
          onChange={(e) => { setStatus(e.target.value as Status); setSelectedId(null); }}
          className="h-8 w-auto px-2 py-1 text-xs"
        >
          {statuses.map((value) => <option key={value} value={value}>{value === 'all' ? 'All statuses' : value.replaceAll('_', ' ')}</option>)}
        </Select>
      )}
      list={(
        <>
          {items.map((candidate) => {
            const pendingAction = pendingActions[candidate.id];
            const editedHeadline = candidate.triage_status === 'pending' ? draftsById[candidate.id]?.headline : undefined;
            const headline = editedHeadline || (typeof candidate.llm_draft?.headline === 'string' ? candidate.llm_draft.headline : '');
            return (
              <ArticleListRow key={candidate.id} headline={headline || 'Untitled article'}
                meta={candidate.edition_date} selected={candidate.id === selected?.id}
                badge={pendingAction ? (
                  <Badge variant="accent">
                    <Loader2 aria-hidden="true" className="size-3 motion-safe:animate-spin" />
                    {CANDIDATE_ACTION_LABELS[pendingAction]}
                  </Badge>
                ) : candidate.triage_status === 'pending' && candidate.publish_advice ? (
                  <AdviceBadge advice={candidate.publish_advice} edited={Boolean(draftsById[candidate.id])} />
                ) : (
                  <Badge variant={candidate.triage_status === 'pending' ? 'warn' : 'default'} className="capitalize">
                    {candidate.triage_status.replaceAll('_', ' ')}
                  </Badge>
                )}
                onSelect={() => setSelectedId(candidate.id)} />
            );
          })}
          <ArticleListFooter {...list} empty={items.length === 0} onRetry={list.retry} onLoadMore={list.loadMore} />
        </>
      )}
    >
      {selected ? (
        <CandidateArticle key={selected.id} candidate={selected}
          draftOverride={draftsById[selected.id]}
          stories={stories} events={events}
          pendingAction={pendingActions[selected.id] ?? null}
          removingReceiptIndex={removingReceipts[selected.id] ?? null}
          onDraftChange={(next) => setDraftsById((current) => ({ ...current, [selected.id]: next }))}
          onApprove={(draft, publishImmediately) => void approve(selected, draft, publishImmediately)}
          onRedraft={(instruction) => void redraft(selected, instruction)}
          onDismiss={() => void dismiss(selected)}
          onRemoveReceipt={(index) => void removeReceipt(selected, index)}
          onNotify={onNotify} />
      ) : <p className="p-4 text-sm text-secondary">{list.loading ? 'Loading articles…' : 'Select a generated article to review.'}</p>}
    </ArticleWorkspace>
  );
}
