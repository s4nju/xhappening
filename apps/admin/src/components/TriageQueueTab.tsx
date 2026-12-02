import { useCallback, useEffect, useMemo, useState } from 'react';
import { announce } from '@ui-sdk/core';
import { registerShortcut } from '@ui-sdk/core/shortcuts';
import { AlertTriangle, Check, ExternalLink, GitMerge, Trash2, Zap } from 'lucide-react';
import {
  api,
  type Category,
  type EventListItem,
  type IngestionCandidate,
  type StoryArcSummary,
} from '@/lib/api';
import {
  CATEGORIES,
  cn,
  formatShortTime,
} from '@/lib/utils';
import { Badge, Button, Input, Label, Panel, Select, Textarea } from '@/components/ui/primitives';

interface DraftFields {
  action: 'new_event' | 'append_update';
  matchedEventId: string;
  storyArcId: string;
  headline: string;
  category: Category;
  tldrText: string;
  originSummary: string;
  discourseSummary: string;
  updateSummary: string;
}

function extractDraft(cand: IngestionCandidate): DraftFields {
  const d = cand.llm_draft ?? {};
  const bullets = Array.isArray(d.tldr_bullets) ? d.tldr_bullets.map(String) : [];
  return {
    action: cand.suggested_action === 'append_update' ? 'append_update' : 'new_event',
    matchedEventId: cand.matched_event_id ?? '',
    storyArcId: cand.matched_story_arc_id ?? '',
    headline: typeof d.headline === 'string' ? d.headline : '',
    category: (typeof d.category === 'string' ? d.category : 'memes_viral') as Category,
    tldrText: bullets.join('\n'),
    originSummary: typeof d.origin_summary === 'string' ? d.origin_summary : '',
    discourseSummary: typeof d.discourse_summary === 'string' ? d.discourse_summary : '',
    updateSummary: typeof d.update_summary === 'string' ? d.update_summary : '',
  };
}

export function TriageQueueTab({
  stories,
  events,
  onNotify,
  onDataChanged,
}: {
  stories: StoryArcSummary[];
  events: EventListItem[];
  onNotify: (msg: string, tone?: 'ok' | 'err') => void;
  onDataChanged: () => void;
}) {
  const [statusFilter, setStatusFilter] = useState<'pending' | 'approved' | 'dismissed' | 'all'>('pending');
  const [candidates, setCandidates] = useState<IngestionCandidate[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState<DraftFields | null>(null);

  const loadCandidates = useCallback(async () => {
    setLoading(true);
    try {
      const { data } = await api.GET('/admin/candidates', {
        params: { query: { status: statusFilter } },
      });
      const list = data?.candidates ?? [];
      setCandidates(list);
      setSelectedId((prev) => (list.some((c) => c.id === prev) ? prev : (list[0]?.id ?? null)));
    } finally {
      setLoading(false);
    }
  }, [statusFilter]);

  useEffect(() => {
    void loadCandidates();
  }, [loadCandidates]);

  const selected = useMemo(
    () => candidates.find((c) => c.id === selectedId) ?? null,
    [candidates, selectedId],
  );

  useEffect(() => {
    if (selected) {
      setForm(extractDraft(selected));
    } else {
      setForm(null);
    }
  }, [selected]);

  const handleDismiss = useCallback(
    async (candidateId: string) => {
      setBusy(true);
      try {
        const { error } = await api.POST('/admin/candidates/{id}/dismiss', {
          params: { path: { id: candidateId } },
        });
        if (error) {
          onNotify('Failed to dismiss candidate.', 'err');
        } else {
          onNotify('Candidate dismissed and cluster hash suppressed.');
          announce('Candidate dismissed');
          await loadCandidates();
        }
      } finally {
        setBusy(false);
      }
    },
    [loadCandidates, onNotify],
  );

  // Keyboard-driven triage shortcuts powered by @ui-sdk/core (J / K / D)
  useEffect(() => {
    const isTyping = (target: EventTarget | null) =>
      target instanceof HTMLElement &&
      ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);

    const offJ = registerShortcut('j', (e) => {
      if (isTyping(e.target) || candidates.length === 0) return;
      e.preventDefault();
      const idx = candidates.findIndex((c) => c.id === selectedId);
      const next = candidates[(idx + 1) % candidates.length];
      if (next) {
        setSelectedId(next.id);
        announce(`Selected candidate ${(idx + 2) > candidates.length ? 1 : idx + 2} of ${candidates.length}`);
      }
    });

    const offK = registerShortcut('k', (e) => {
      if (isTyping(e.target) || candidates.length === 0) return;
      e.preventDefault();
      const idx = candidates.findIndex((c) => c.id === selectedId);
      const prev = candidates[(idx - 1 + candidates.length) % candidates.length];
      if (prev) setSelectedId(prev.id);
    });

    const offD = registerShortcut('d', (e) => {
      if (isTyping(e.target) || !selected || selected.triage_status !== 'pending' || busy) return;
      e.preventDefault();
      void handleDismiss(selected.id);
    });

    return () => {
      offJ();
      offK();
      offD();
    };
  }, [candidates, selectedId, selected, busy, handleDismiss]);

  async function handleApprove(publishImmediately: boolean) {
    if (!selected || !form) return;
    setBusy(true);
    try {
      const bullets = form.tldrText
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);

      const { data, error } = await api.POST('/admin/candidates/{id}/approve', {
        params: { path: { id: selected.id } },
        body: {
          publish_immediately: publishImmediately,
          action_override: form.action,
          matched_event_id: form.action === 'append_update' ? form.matchedEventId || null : null,
          story_arc_id: form.storyArcId || null,
          headline: form.headline || undefined,
          category: form.category,
          tldr_bullets: bullets,
          origin_summary: form.originSummary || undefined,
          discourse_summary: form.discourseSummary || undefined,
          update_summary: form.updateSummary || undefined,
        },
      });
      if (error || !data) {
        onNotify('Failed to approve candidate.', 'err');
      } else {
        onNotify(
          data.action === 'append_update'
            ? `Appended same-day update to /event/${data.event_slug}`
            : `${publishImmediately ? 'Published' : 'Saved draft'} /event/${data.event_slug}`,
        );
        announce('Candidate approved');
        await loadCandidates();
        onDataChanged();
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      {/* Queue Filter & Shortcut Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1">
          {(['pending', 'approved', 'dismissed', 'all'] as const).map((st) => (
            <Button
              key={st}
              aria-pressed={statusFilter === st}
              className="capitalize"
              variant={statusFilter === st ? 'accent' : 'ghost'}
              size="sm"
              onClick={() => setStatusFilter(st)}
            >
              {st}
            </Button>
          ))}
        </div>

        {candidates.length > 0 && (
          <p className="hidden text-xs text-secondary lg:block">
            <kbd>J</kbd> / <kbd>K</kbd> to move · <kbd>D</kbd> to dismiss
          </p>
        )}
      </div>

      {/* Split-Pane Triage Inbox */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        {/* Left Listbox Pane */}
        <Panel className={cn('divide-y divide-line overflow-hidden', selected ? 'lg:col-span-4' : 'lg:col-span-12')}>
          <h2 className="px-4 py-3 text-base font-bold">
            Candidates <span className="ml-1 text-sm font-medium text-secondary">{candidates.length}</span>
          </h2>

          {loading ? (
            <div className="p-6 text-xs text-secondary">Loading candidates…</div>
          ) : candidates.length === 0 ? (
            <div className="p-12 text-center text-sm text-secondary">
              {statusFilter === 'all' ? 'No candidates yet.' : `No ${statusFilter} candidates.`}
            </div>
          ) : (
            <div role="listbox" aria-label="Ingestion candidates" className="max-h-[40vh] divide-y divide-line overflow-y-auto lg:max-h-[68vh]">
              {candidates.map((cand) => {
                const draft = cand.llm_draft as { headline?: string; category?: string };
                const active = cand.id === selectedId;
                return (
                  <button
                    key={cand.id}
                    type="button"
                    role="option"
                    aria-selected={active}
                    onClick={() => setSelectedId(cand.id)}
                    className={cn(
                      'w-full border-l-2 text-left p-3.5 transition-colors cursor-pointer block',
                      active
                        ? 'bg-accent/10 border-l-accent'
                        : 'border-l-transparent hover:bg-surface',
                    )}
                  >
                    <div className="flex items-start justify-between gap-2 mb-1.5">
                      <div className="flex flex-wrap items-center gap-1">
                        {cand.suggested_action === 'append_update' ? (
                          <Badge variant="accent">Update</Badge>
                        ) : (
                          <Badge variant="default">New event</Badge>
                        )}
                        <Badge variant="default">{cand.source_count} sources</Badge>
                        {cand.has_personal_allegation && (
                          <Badge variant="danger">Allegation</Badge>
                        )}
                      </div>
                      <span className="text-xs tabular-nums text-secondary" title="Confidence score">
                        {Math.round(cand.confidence_score * 100)}%
                      </span>
                    </div>

                    <div className="font-display font-semibold text-base text-ink line-clamp-2 mb-1">
                      {draft.headline || cand.cluster_hash}
                    </div>

                    <div className="text-xs text-secondary flex items-center justify-between">
                      <span>{cand.edition_date}</span>
                      <span>{formatShortTime(cand.created_at)}</span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </Panel>

        {/* Right Review & One-Click Action Pane */}
        {selected && form && (
          <Panel className="space-y-5 p-4 sm:p-5 lg:col-span-8">
            {/* Header + Action Strip */}
            <div className="flex flex-wrap items-start justify-between gap-3 pb-4 border-b border-line">
              <div className="min-w-0 space-y-2">
                <h2 className="text-lg font-bold">Review candidate</h2>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={selected.triage_status === 'pending' ? 'warn' : 'success'}>
                    {selected.triage_status}
                  </Badge>
                  <span className="max-w-full font-mono text-xs break-all text-secondary">
                    {selected.cluster_hash}
                  </span>
                </div>
                {selected.has_personal_allegation && (
                  <div className="flex items-center gap-1.5 text-xs text-danger pt-1">
                    <AlertTriangle className="h-3.5 w-3.5" />
                    <span>
                      Autopilot is blocked for this candidate. Verify the attribution before publishing.
                    </span>
                  </div>
                )}
              </div>

              {selected.triage_status === 'pending' && (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="danger"
                    size="sm"
                    disabled={busy}
                    onClick={() => void handleDismiss(selected.id)}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>Dismiss</span>
                  </Button>
                  {form.action === 'append_update' ? (
                    <Button
                      variant="accent"
                      size="sm"
                      disabled={busy || !form.matchedEventId}
                      onClick={() => void handleApprove(true)}
                    >
                      <GitMerge className="h-3.5 w-3.5" />
                      <span>Append update</span>
                    </Button>
                  ) : (
                    <>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        onClick={() => void handleApprove(false)}
                      >
                        <Check className="h-3.5 w-3.5" />
                        <span>Save draft</span>
                      </Button>
                      <Button
                        variant="default"
                        size="sm"
                        disabled={busy}
                        onClick={() => void handleApprove(true)}
                      >
                        <Zap className="h-3.5 w-3.5" />
                        <span>Approve &amp; publish</span>
                      </Button>
                    </>
                  )}
                </div>
              )}
            </div>

            {/* Action Mode & Story Arc Linking */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <Label>Editorial Action</Label>
                <Select
                  value={form.action}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      action: e.target.value === 'append_update' ? 'append_update' : 'new_event',
                    })
                  }
                >
                  <option value="new_event">Create New Event</option>
                  <option value="append_update">Append Same-Day Update</option>
                </Select>
              </div>

              {form.action === 'append_update' ? (
                <div className="sm:col-span-2">
                  <Label>Target Existing Event</Label>
                  <Select
                    value={form.matchedEventId}
                    onChange={(e) => setForm({ ...form, matchedEventId: e.target.value })}
                  >
                    <option value="">-- Select Event to Update --</option>
                    {events.map((ev) => (
                      <option key={ev.id} value={ev.id}>
                        [{ev.edition_date}] {ev.headline}
                      </option>
                    ))}
                  </Select>
                </div>
              ) : (
                <div className="sm:col-span-2">
                  <Label>Merge into Multi-Day Story Arc (Optional)</Label>
                  <Select
                    value={form.storyArcId}
                    onChange={(e) => setForm({ ...form, storyArcId: e.target.value })}
                  >
                    <option value="">None (Standalone Event)</option>
                    {stories.map((st) => (
                      <option key={st.id} value={st.id}>
                        {st.title} (Day {st.day_count} · {st.status})
                      </option>
                    ))}
                  </Select>
                </div>
              )}
            </div>

            {form.action === 'append_update' ? (
              <div>
                <Label>Same-Day Update Summary</Label>
                <Textarea
                  rows={4}
                  value={form.updateSummary || form.originSummary}
                  onChange={(e) => setForm({ ...form, updateSummary: e.target.value })}
                />
              </div>
            ) : (
              <div className="space-y-3">
                <div>
                  <Label>Neutral Wire Headline</Label>
                  <Input
                    value={form.headline}
                    onChange={(e) => setForm({ ...form, headline: e.target.value })}
                  />
                </div>

                <div>
                  <Label>Beat Category</Label>
                  <Select
                    value={form.category}
                    onChange={(e) => setForm({ ...form, category: e.target.value as Category })}
                  >
                    {CATEGORIES.map((c) => (
                      <option key={c.value} value={c.value}>
                        {c.label}
                      </option>
                    ))}
                  </Select>
                </div>

                <div>
                  <Label>10-Second TL;DR Bullets (one per line)</Label>
                  <Textarea
                    rows={3}
                    value={form.tldrText}
                    onChange={(e) => setForm({ ...form, tldrText: e.target.value })}
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <Label>How It Started</Label>
                    <Textarea
                      rows={4}
                      value={form.originSummary}
                      onChange={(e) => setForm({ ...form, originSummary: e.target.value })}
                    />
                  </div>
                  <div>
                    <Label>Reactions &amp; Responses</Label>
                    <Textarea
                      rows={4}
                      value={form.discourseSummary}
                      onChange={(e) => setForm({ ...form, discourseSummary: e.target.value })}
                    />
                  </div>
                </div>
              </div>
            )}

            {/* Hydrated Receipts & Raw Signal Sources */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-3 border-t border-line">
              <div className="space-y-2">
                <div className="text-xs text-secondary">
                  Receipts ({selected.hydrated_receipts.length})
                </div>
                {selected.hydrated_receipts.length === 0 ? (
                  <div className="border border-dashed border-line p-3 text-xs text-warning">
                    No hydrated receipts — attach manually after approving.
                  </div>
                ) : (
                  selected.hydrated_receipts.map((rec, idx) => (
                    <div
                      key={idx}
                      className="border-b border-line py-3 space-y-1 last:border-0"
                    >
                      <div className="text-xs text-accent">
                        {String(rec.author_handle ?? '@unknown')}
                      </div>
                      <p className="text-xs text-ink leading-relaxed">
                        {String(rec.content_snapshot ?? '')}
                      </p>
                    </div>
                  ))
                )}
              </div>

              <div className="space-y-2">
                <div className="text-xs text-secondary">
                  Sources ({selected.signal_sources.length})
                </div>
                <div className="space-y-1.5">
                  {selected.signal_sources.map((src, idx) => (
                    <a
                      key={idx}
                      href={src.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flex items-start justify-between gap-2 border-b border-line px-1 py-2.5 text-sm hover:bg-surface last:border-0"
                    >
                      <div className="min-w-0">
                        <div className="text-xs text-accent uppercase">
                          {src.provider}
                        </div>
                        <div className="text-ink line-clamp-2">{src.title}</div>
                      </div>
                      <ExternalLink className="h-3.5 w-3.5 text-secondary shrink-0 mt-0.5" />
                    </a>
                  ))}
                </div>
              </div>
            </div>
          </Panel>
        )}
      </div>
    </div>
  );
}
