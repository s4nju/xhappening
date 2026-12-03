import { useCallback, useEffect, useMemo, useState } from 'react';
import { announce } from '@ui-sdk/core';
import { registerShortcut } from '@ui-sdk/core/shortcuts';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ExternalLink,
  GitMerge,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
  Zap,
} from 'lucide-react';
import {
  api,
  type Category,
  type EventListItem,
  type IngestionCandidate,
  type StoryArcSummary,
} from '@/lib/api';
import { CATEGORIES, cn, formatShortTime } from '@/lib/utils';
import { Badge, Button, Input, Label, Panel, Select, Textarea } from '@/components/ui/primitives';

interface DraftFields {
  action: 'new_event' | 'append_update';
  matchedEventId: string;
  storyArcId: string;
  headline: string;
  category: Category;
  tldrText: string;
  backgroundContext: string;
  originSummary: string;
  discourseSummary: string;
  updateSummary: string;
  createNewStoryArc: boolean;
  newStoryArcTitle: string;
  newStoryArcSummary: string;
  updateArcSummary: boolean;
}

interface ParsedContinuityProposal {
  action?: string;
  continuity_rationale?: string;
  continuity_confidence?: number;
  proposed_arc_summary_update?: string | null;
  proposed_new_story_arc?: {
    title?: string;
    current_summary?: string;
  } | null;
  related_prior_event_ids?: string[];
  related_event_ids?: string[];
}

interface ParsedVerificationReport {
  passed?: boolean;
  critical_failures?: number;
  unsupported_claims?: number;
  contradicted_claims?: number;
  quote_mismatches?: number;
  defamation_backstop_triggered?: boolean;
  defamation_risk_level?: string;
  parody_or_satire_catalyst?: boolean;
  deterministic_warnings?: string[];
  editor_warnings?: string[];
  rubric_breakdown?: Record<string, number>;
  claims?: Array<{ claim: string; verdict: string; evidence_ids?: string[]; note?: string }>;
}

function extractDraft(cand: IngestionCandidate): DraftFields {
  const d = (cand.llm_draft ?? {}) as Record<string, unknown>;
  const bullets = Array.isArray(d.tldr_bullets) ? d.tldr_bullets.map(String) : [];
  const cp = (cand.continuity_proposal ?? null) as ParsedContinuityProposal | null;
  const proposeNewArc = cp?.action === 'promote_prior_events_to_new_arc' && Boolean(cp.proposed_new_story_arc?.title);

  return {
    action: cand.suggested_action === 'append_update' ? 'append_update' : 'new_event',
    matchedEventId: cand.matched_event_id ?? '',
    storyArcId: cand.matched_story_arc_id ?? '',
    headline: typeof d.headline === 'string' ? d.headline : '',
    category: (typeof d.category === 'string' ? d.category : 'memes_viral') as Category,
    tldrText: bullets.join('\n'),
    backgroundContext: typeof d.background_context === 'string' ? d.background_context : '',
    originSummary: typeof d.origin_summary === 'string' ? d.origin_summary : '',
    discourseSummary: typeof d.discourse_summary === 'string' ? d.discourse_summary : '',
    updateSummary: typeof d.update_summary === 'string' ? d.update_summary : '',
    createNewStoryArc: proposeNewArc,
    newStoryArcTitle: cp?.proposed_new_story_arc?.title ?? '',
    newStoryArcSummary: cp?.proposed_new_story_arc?.current_summary ?? '',
    updateArcSummary: Boolean(cp?.proposed_arc_summary_update),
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
  const [statusFilter, setStatusFilter] = useState<
    'pending' | 'approved' | 'auto_published' | 'dismissed' | 'all'
  >('pending');
  const [candidates, setCandidates] = useState<IngestionCandidate[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [redrafting, setRedrafting] = useState(false);
  const [steerInput, setSteerInput] = useState('');
  const [auditOpen, setAuditOpen] = useState(false);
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
      setSteerInput('');
      setAuditOpen(false);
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
          body: { reason: 'not_newsworthy' },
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
        announce(`Selected candidate ${idx + 2 > candidates.length ? 1 : idx + 2} of ${candidates.length}`);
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

  async function handleRedraft() {
    if (!selected || steerInput.trim().length < 3) return;
    setRedrafting(true);
    try {
      const { data, error } = await api.POST('/admin/candidates/{id}/redraft', {
        params: { path: { id: selected.id } },
        body: {
          steer_instruction: steerInput.trim(),
          force_reinvestigate: true,
        },
      });
      if (error || !data) {
        onNotify('Redraft failed — check OpenRouter keys or candidate status.', 'err');
      } else {
        onNotify(
          `Redrafted (Chief Editor score: ${Math.round(data.editor_score)}/100, est. $${data.estimated_cost_usd.toFixed(4)}).`,
        );
        setSteerInput('');
        await loadCandidates();
      }
    } finally {
      setRedrafting(false);
    }
  }

  async function handleApprove(publishImmediately: boolean) {
    if (!selected || !form) return;
    setBusy(true);
    try {
      const bullets = form.tldrText
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
      const cp = (selected.continuity_proposal ?? null) as ParsedContinuityProposal | null;

      const { data, error } = await api.POST('/admin/candidates/{id}/approve', {
        params: { path: { id: selected.id } },
        body: {
          publish_immediately: publishImmediately,
          action_override: form.action,
          matched_event_id: form.action === 'append_update' ? form.matchedEventId || null : null,
          story_arc_id: form.createNewStoryArc ? null : form.storyArcId || null,
          headline: form.headline || undefined,
          category: form.category,
          tldr_bullets: bullets,
          background_context: form.backgroundContext.trim() || null,
          origin_summary: form.originSummary || undefined,
          discourse_summary: form.discourseSummary || undefined,
          update_summary: form.updateSummary || undefined,
          related_event_ids: cp?.related_event_ids,
          create_new_story_arc: form.createNewStoryArc || undefined,
          new_story_arc_title: form.createNewStoryArc ? form.newStoryArcTitle || undefined : undefined,
          new_story_arc_summary: form.createNewStoryArc
            ? form.newStoryArcSummary || undefined
            : undefined,
          backlink_prior_event_ids: form.createNewStoryArc
            ? cp?.related_prior_event_ids
            : undefined,
          update_arc_summary: form.updateArcSummary,
        },
      });
      if (error || !data) {
        onNotify('Failed to approve candidate.', 'err');
      } else {
        const sagaNote = data.story_arc_created
          ? ` + created Story Arc (${data.prior_events_linked} prior linked)`
          : '';
        onNotify(
          data.action === 'append_update'
            ? `Appended same-day update to /event/${data.event_slug}`
            : `${publishImmediately ? 'Published' : 'Saved draft'} /event/${data.event_slug}${sagaNote}`,
        );
        announce('Candidate approved');
        await loadCandidates();
        onDataChanged();
      }
    } finally {
      setBusy(false);
    }
  }

  const selectedContinuity = (selected?.continuity_proposal ??
    null) as ParsedContinuityProposal | null;
  const selectedVerification = (selected?.verification_report ??
    null) as ParsedVerificationReport | null;

  return (
    <div className="space-y-4">
      {/* Queue Filter & Shortcut Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1">
          {(['pending', 'approved', 'auto_published', 'dismissed', 'all'] as const).map((st) => (
            <Button
              key={st}
              aria-pressed={statusFilter === st}
              className="capitalize"
              variant={statusFilter === st ? 'accent' : 'ghost'}
              size="sm"
              onClick={() => setStatusFilter(st)}
            >
              {st.replace('_', ' ')}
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
        <Panel
          className={cn(
            'divide-y divide-line overflow-hidden',
            selected ? 'lg:col-span-4' : 'lg:col-span-12',
          )}
        >
          <h2 className="px-4 py-3 text-base font-bold">
            Candidates{' '}
            <span className="ml-1 text-sm font-medium text-secondary">{candidates.length}</span>
          </h2>

          {loading ? (
            <div className="p-6 text-xs text-secondary">Loading candidates…</div>
          ) : candidates.length === 0 ? (
            <div className="p-12 text-center text-sm text-secondary">
              {statusFilter === 'all'
                ? 'No candidates yet.'
                : `No ${statusFilter.replace('_', ' ')} candidates.`}
            </div>
          ) : (
            <div
              role="listbox"
              aria-label="Ingestion candidates"
              className="max-h-[40vh] divide-y divide-line overflow-y-auto lg:max-h-[68vh]"
            >
              {candidates.map((cand) => {
                const draft = cand.llm_draft as { headline?: string; category?: string };
                const active = cand.id === selectedId;
                const scoreVal =
                  typeof cand.editor_score === 'number'
                    ? Math.round(cand.editor_score)
                    : Math.round(cand.confidence_score * 100);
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
                        {cand.quality_tier === 'needs_review' && (
                          <Badge variant="warn">Needs review</Badge>
                        )}
                        {cand.has_personal_allegation && <Badge variant="danger">Allegation</Badge>}
                      </div>
                      <Badge
                        variant={
                          scoreVal >= 92 ? 'success' : scoreVal >= 88 ? 'accent' : 'warn'
                        }
                        title="Chief Editor rubric score"
                      >
                        {scoreVal}/100
                      </Badge>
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
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-lg font-bold">Review candidate</h2>
                  {typeof selected.editor_score === 'number' && (
                    <Badge
                      variant={
                        selected.editor_score >= 92
                          ? 'success'
                          : selected.editor_score >= 88
                            ? 'accent'
                            : 'warn'
                      }
                    >
                      Editor {Math.round(selected.editor_score)}/100
                    </Badge>
                  )}
                  {selectedVerification && (
                    <Badge variant={selectedVerification.passed ? 'success' : 'warn'}>
                      <ShieldCheck className="h-3 w-3 mr-1 inline" />
                      {selectedVerification.critical_failures === 0
                        ? `${selectedVerification.claims?.length ?? 0} claims verified`
                        : `${selectedVerification.critical_failures} issue(s)`}
                    </Badge>
                  )}
                </div>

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
                      Autopilot is blocked for this candidate. Verify attribution &amp; defamation risk before publishing.
                    </span>
                  </div>
                )}
              </div>

              {selected.triage_status === 'pending' && (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="danger"
                    size="sm"
                    disabled={busy || redrafting}
                    onClick={() => void handleDismiss(selected.id)}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>Dismiss</span>
                  </Button>
                  {form.action === 'append_update' ? (
                    <Button
                      variant="accent"
                      size="sm"
                      disabled={busy || redrafting || !form.matchedEventId}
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
                        disabled={busy || redrafting}
                        onClick={() => void handleApprove(false)}
                      >
                        <Check className="h-3.5 w-3.5" />
                        <span>Save draft</span>
                      </Button>
                      <Button
                        variant="default"
                        size="sm"
                        disabled={busy || redrafting}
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

            {/* Continuity & Story Arc Proposal Card */}
            {selectedContinuity && selectedContinuity.action !== 'net_new_standalone' && (
              <div className="rounded-xl border border-accent/35 bg-accent/5 p-3.5 space-y-2.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 font-semibold text-ink">
                    <Sparkles className="h-3.5 w-3.5 text-accent" />
                    <span>
                      Story Continuity Detected: {selectedContinuity.action?.replace(/_/g, ' ')}
                    </span>
                  </div>
                  {typeof selectedContinuity.continuity_confidence === 'number' && (
                    <Badge variant="accent">
                      {Math.round(selectedContinuity.continuity_confidence * 100)}% confidence
                    </Badge>
                  )}
                </div>
                {selectedContinuity.continuity_rationale && (
                  <p className="text-secondary leading-relaxed">
                    {selectedContinuity.continuity_rationale}
                  </p>
                )}

                {selectedContinuity.action === 'promote_prior_events_to_new_arc' && (
                  <div className="space-y-2 pt-1 border-t border-line">
                    <label className="flex items-center gap-2 cursor-pointer text-ink font-medium">
                      <input
                        type="checkbox"
                        checked={form.createNewStoryArc}
                        onChange={(e) =>
                          setForm({ ...form, createNewStoryArc: e.target.checked })
                        }
                      />
                      <span>
                        Create new Story Arc &amp; back-link{' '}
                        {selectedContinuity.related_prior_event_ids?.length ?? 0} prior event(s) on
                        Approve
                      </span>
                    </label>
                    {form.createNewStoryArc && (
                      <div className="grid grid-cols-1 gap-2">
                        <Input
                          value={form.newStoryArcTitle}
                          placeholder="Proposed Story Arc title"
                          onChange={(e) => setForm({ ...form, newStoryArcTitle: e.target.value })}
                        />
                        <Textarea
                          rows={2}
                          value={form.newStoryArcSummary}
                          placeholder="Proposed 'The story so far' summary"
                          onChange={(e) =>
                            setForm({ ...form, newStoryArcSummary: e.target.value })
                          }
                        />
                      </div>
                    )}
                  </div>
                )}

                {selectedContinuity.action === 'continue_existing_arc' &&
                  selectedContinuity.proposed_arc_summary_update && (
                    <label className="flex items-start gap-2 cursor-pointer pt-1 border-t border-line text-ink">
                      <input
                        type="checkbox"
                        className="mt-0.5"
                        checked={form.updateArcSummary}
                        onChange={(e) => setForm({ ...form, updateArcSummary: e.target.checked })}
                      />
                      <span>
                        Refresh Story Arc summary: &ldquo;
                        {selectedContinuity.proposed_arc_summary_update}&rdquo;
                      </span>
                    </label>
                  )}
              </div>
            )}

            {/* Collapsible Editorial Audit & Claim Verification Drawer */}
            {selectedVerification && (
              <div className="rounded-xl border border-line bg-bg/50">
                <button
                  type="button"
                  onClick={() => setAuditOpen((o) => !o)}
                  className="flex w-full items-center justify-between px-3.5 py-2.5 text-xs font-semibold text-ink cursor-pointer"
                >
                  <span>Editorial Audit, Rubric &amp; Claim Verification</span>
                  <ChevronDown
                    className={cn('h-4 w-4 text-secondary transition-transform', auditOpen && 'rotate-180')}
                  />
                </button>
                {auditOpen && (
                  <div className="border-t border-line px-3.5 py-3 space-y-3 text-xs">
                    {selectedVerification.rubric_breakdown && (
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                        {Object.entries(selectedVerification.rubric_breakdown).map(([k, v]) => (
                          <div key={k} className="rounded-lg border border-line px-2 py-1.5">
                            <div className="text-[10px] text-secondary uppercase">
                              {k.replace(/_/g, ' ')}
                            </div>
                            <div className="font-mono font-bold text-ink">{v}</div>
                          </div>
                        ))}
                      </div>
                    )}

                    {[
                      ...(selectedVerification.deterministic_warnings ?? []),
                      ...(selectedVerification.editor_warnings ?? []),
                    ].length > 0 && (
                      <div className="space-y-1 text-warning">
                        <div className="font-semibold">Warnings</div>
                        <ul className="list-disc pl-4 space-y-0.5">
                          {[
                            ...(selectedVerification.deterministic_warnings ?? []),
                            ...(selectedVerification.editor_warnings ?? []),
                          ].map((w, idx) => (
                            <li key={idx}>{w}</li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {selectedVerification.claims && selectedVerification.claims.length > 0 && (
                      <div className="space-y-1.5">
                        <div className="font-semibold text-secondary">
                          Claim Verifications ({selectedVerification.claims.length})
                        </div>
                        <div className="max-h-44 overflow-y-auto space-y-1.5 pr-1">
                          {selectedVerification.claims.map((cl, idx) => (
                            <div
                              key={idx}
                              className="flex items-start justify-between gap-2 border-b border-line/60 pb-1.5 last:border-0"
                            >
                              <span className="text-ink/90">{cl.claim}</span>
                              <Badge
                                variant={
                                  cl.verdict === 'SUPPORTED'
                                    ? 'success'
                                    : cl.verdict === 'PARTIALLY_SUPPORTED'
                                      ? 'warn'
                                      : 'danger'
                                }
                                className="shrink-0 text-[10px]"
                              >
                                {cl.verdict}
                              </Badge>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Human-Steered Re-Draft Control */}
            {selected.triage_status === 'pending' && (
              <div className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-surface/40 p-2.5">
                <Input
                  className="flex-1 min-w-[200px] h-8 text-xs"
                  placeholder="Steer editorial desk (e.g., 'Find @handle response and verify exact date')…"
                  value={steerInput}
                  disabled={redrafting || busy}
                  onChange={(e) => setSteerInput(e.target.value)}
                />
                <Button
                  size="sm"
                  variant="outline"
                  disabled={redrafting || busy || steerInput.trim().length < 3}
                  onClick={() => void handleRedraft()}
                >
                  <RefreshCw className={cn('h-3.5 w-3.5', redrafting && 'animate-spin')} />
                  <span>{redrafting ? 'Redrafting…' : 'Re-run Editorial Desk'}</span>
                </Button>
              </div>
            )}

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
                    disabled={form.createNewStoryArc}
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

                <div>
                  <Label>Previously / Background Context (optional, for continuing stories)</Label>
                  <Textarea
                    rows={2}
                    value={form.backgroundContext}
                    placeholder="Concise 1–2 sentence recap if this continues an earlier story…"
                    onChange={(e) => setForm({ ...form, backgroundContext: e.target.value })}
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
                    <div key={idx} className="border-b border-line py-3 space-y-1 last:border-0">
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
                        <div className="text-xs text-accent uppercase">{src.provider}</div>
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
