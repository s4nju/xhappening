import { useCallback, useEffect, useMemo, useState } from 'react';
import { announce } from '@ui-sdk/core';
import { registerShortcut } from '@ui-sdk/core/shortcuts';
import { AlertTriangle, Check, ExternalLink, GitMerge, Trash2, Zap } from 'lucide-react';
import {
  api,
  type Category,
  type EventListItem,
  type HeatTier,
  type IngestionCandidate,
  type StoryArcSummary,
  type VerificationStatus,
} from '@/lib/api';
import {
  CATEGORIES,
  HEAT_TIERS,
  VERIFICATION_STATUSES,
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
  heatTier: HeatTier;
  verificationStatus: VerificationStatus;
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
    category: (typeof d.category === 'string' ? d.category : 'viral_discourse') as Category,
    heatTier: (typeof d.heat_tier === 'string' ? d.heat_tier : 'trending') as HeatTier,
    verificationStatus: (typeof d.verification_status === 'string'
      ? d.verification_status
      : 'viral_discourse') as VerificationStatus,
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
          heat_tier: form.heatTier,
          verification_status: form.verificationStatus,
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
        <div className="flex items-center gap-1.5">
          {(['pending', 'approved', 'dismissed', 'all'] as const).map((st) => (
            <Button
              key={st}
              variant={statusFilter === st ? 'default' : 'outline'}
              size="sm"
              onClick={() => setStatusFilter(st)}
            >
              {st}
            </Button>
          ))}
        </div>

        <div className="wire-mono text-[11px] text-[#9CA3AF] flex items-center gap-3">
          <span>
            KEYS: <kbd className="border border-[#26262C] px-1 text-[#D9FF00]">J</kbd> /{' '}
            <kbd className="border border-[#26262C] px-1 text-[#D9FF00]">K</kbd> NAVIGATE ·{' '}
            <kbd className="border border-[#26262C] px-1 text-[#EF4444]">D</kbd> DISMISS
          </span>
        </div>
      </div>

      {/* Split-Pane Triage Inbox */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        {/* Left Listbox Pane */}
        <Panel className="lg:col-span-4 divide-y divide-[#26262C] overflow-hidden">
          <div className="px-3.5 py-2.5 bg-[#0A0A0B] flex items-center justify-between wire-mono text-[11px] text-[#9CA3AF]">
            <span>INBOX QUEUE ({candidates.length})</span>
            <span>CONFIDENCE</span>
          </div>

          {loading ? (
            <div className="p-6 wire-mono text-xs text-[#71717A]">LOADING CANDIDATES...</div>
          ) : candidates.length === 0 ? (
            <div className="p-8 text-center wire-mono text-xs text-[#71717A]">
              QUEUE CLEAR — NO {statusFilter.toUpperCase()} CANDIDATES.
            </div>
          ) : (
            <div role="listbox" aria-label="Ingestion candidates" className="divide-y divide-[#26262C] max-h-[72vh] overflow-y-auto">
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
                      'w-full text-left p-3.5 transition-colors cursor-pointer block',
                      active
                        ? 'bg-[#1A1A1F] border-l-2 border-l-[#FF3B1D]'
                        : 'bg-[#111114] hover:bg-[#16161B]',
                    )}
                  >
                    <div className="flex items-center justify-between gap-2 mb-1.5">
                      <div className="flex flex-wrap items-center gap-1">
                        {cand.suggested_action === 'append_update' ? (
                          <Badge variant="lime">UPDATE</Badge>
                        ) : (
                          <Badge variant="default">NEW EVENT</Badge>
                        )}
                        <Badge variant="default">{cand.source_count} SRC</Badge>
                        {cand.has_personal_allegation && (
                          <Badge variant="danger">ALLEGATION</Badge>
                        )}
                      </div>
                      <span className="wire-mono text-[11px] text-[#D9FF00]">
                        {Math.round(cand.confidence_score * 100)}%
                      </span>
                    </div>

                    <div className="font-display font-semibold text-sm text-[#F4F4F5] line-clamp-2 mb-1">
                      {draft.headline || cand.cluster_hash}
                    </div>

                    <div className="wire-mono text-[10px] text-[#71717A] flex items-center justify-between">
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
        <Panel className="lg:col-span-8 p-5 space-y-5">
          {!selected || !form ? (
            <div className="py-16 text-center wire-mono text-xs text-[#71717A]">
              SELECT A CANDIDATE FROM THE LEFT PANE TO TRIAGE.
            </div>
          ) : (
            <>
              {/* Header + Action Strip */}
              <div className="flex flex-wrap items-start justify-between gap-3 pb-4 border-b border-[#26262C]">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant={selected.triage_status === 'pending' ? 'warn' : 'emerald'}>
                      {selected.triage_status}
                    </Badge>
                    <span className="wire-mono text-[11px] text-[#9CA3AF]">
                      HASH: {selected.cluster_hash}
                    </span>
                  </div>
                  {selected.has_personal_allegation && (
                    <div className="flex items-center gap-1.5 wire-mono text-[11px] text-[#EF4444] pt-1">
                      <AlertTriangle className="h-3.5 w-3.5" />
                      <span>
                        PERSONAL ALLEGATION FLAG — AUTOPILOT BLOCKED. VERIFY ATTRIBUTION BEFORE PUBLISHING.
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
                      <span>DISMISS (D)</span>
                    </Button>
                    {form.action === 'append_update' ? (
                      <Button
                        variant="lime"
                        size="sm"
                        disabled={busy || !form.matchedEventId}
                        onClick={() => void handleApprove(true)}
                      >
                        <GitMerge className="h-3.5 w-3.5" />
                        <span>APPEND SAME-DAY UPDATE</span>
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
                          <span>SAVE DRAFT</span>
                        </Button>
                        <Button
                          variant="default"
                          size="sm"
                          disabled={busy}
                          onClick={() => void handleApprove(true)}
                        >
                          <Zap className="h-3.5 w-3.5" />
                          <span>APPROVE &amp; PUBLISH</span>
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
                  <Label>Same-Day Escalation Summary</Label>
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

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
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
                      <Label>Heat Tier</Label>
                      <Select
                        value={form.heatTier}
                        onChange={(e) => setForm({ ...form, heatTier: e.target.value as HeatTier })}
                      >
                        {HEAT_TIERS.map((h) => (
                          <option key={h.value} value={h.value}>
                            {h.label}
                          </option>
                        ))}
                      </Select>
                    </div>
                    <div>
                      <Label>Verification Stamp</Label>
                      <Select
                        value={form.verificationStatus}
                        onChange={(e) =>
                          setForm({
                            ...form,
                            verificationStatus: e.target.value as VerificationStatus,
                          })
                        }
                      >
                        {VERIFICATION_STATUSES.map((v) => (
                          <option key={v.value} value={v.value}>
                            {v.label}
                          </option>
                        ))}
                      </Select>
                    </div>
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
                      <Label>The Discourse Split</Label>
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
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-3 border-t border-[#26262C]">
                <div className="space-y-2">
                  <div className="wire-mono text-[10px] uppercase tracking-wider text-[#9CA3AF]">
                    HYDRATED RECEIPTS ({selected.hydrated_receipts.length})
                  </div>
                  {selected.hydrated_receipts.length === 0 ? (
                    <div className="border border-dashed border-[#26262C] p-3 wire-mono text-[11px] text-[#F59E0B]">
                      No hydrated receipts — attach manually after approving.
                    </div>
                  ) : (
                    selected.hydrated_receipts.map((rec, idx) => (
                      <div
                        key={idx}
                        className="border border-[#26262C] bg-[#0A0A0B] p-3 rounded-[2px] space-y-1"
                      >
                        <div className="wire-mono text-[11px] text-[#D9FF00]">
                          {String(rec.author_handle ?? '@unknown')}
                        </div>
                        <p className="text-xs text-[#E4E4E7] leading-relaxed">
                          {String(rec.content_snapshot ?? '')}
                        </p>
                      </div>
                    ))
                  )}
                </div>

                <div className="space-y-2">
                  <div className="wire-mono text-[10px] uppercase tracking-wider text-[#9CA3AF]">
                    DISCOVERY SIGNAL SOURCES ({selected.signal_sources.length})
                  </div>
                  <div className="space-y-1.5">
                    {selected.signal_sources.map((src, idx) => (
                      <a
                        key={idx}
                        href={src.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="flex items-start justify-between gap-2 border border-[#26262C] bg-[#0A0A0B] hover:border-[#D9FF00]/60 p-2.5 rounded-[2px] text-xs"
                      >
                        <div className="min-w-0">
                          <div className="wire-mono text-[10px] text-[#FF3B1D] uppercase">
                            {src.provider}
                          </div>
                          <div className="text-[#E4E4E7] line-clamp-2">{src.title}</div>
                        </div>
                        <ExternalLink className="h-3.5 w-3.5 text-[#71717A] shrink-0 mt-0.5" />
                      </a>
                    ))}
                  </div>
                </div>
              </div>
            </>
          )}
        </Panel>
      </div>
    </div>
  );
}
