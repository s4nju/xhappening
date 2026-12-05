import { useState, type FormEvent } from 'react';
import { announce } from '@ui-sdk/core';
import { AlertTriangle, GitMerge, RefreshCw, Zap } from 'lucide-react';
import { api, type EventListItem, type IngestionCandidate, type StoryArcSummary } from '@/lib/api';
import { Badge, Button, Input } from '@/components/ui/primitives';
import { ArticleEditDialog } from './ArticleEditDialog';
import { ArticlePreview, type ArticleSectionId, type PreviewReceipt } from './ArticlePreview';
import { CandidateEvidence } from './CandidateEvidence';
import { CandidateSectionEditor, isCandidateSection, type CandidateSection } from './CandidateSectionEditor';
import { extractDraft, type ParsedContinuityProposal, type ParsedVerificationReport } from './candidateDraft';

export function CandidateArticle({ candidate, stories, events, busy, onBusyChange, onDismiss, onNotify, onRefresh, onApproved }: {
  candidate: IngestionCandidate;
  stories: StoryArcSummary[];
  events: EventListItem[];
  busy: boolean;
  onBusyChange: (busy: boolean) => void;
  onDismiss: () => void;
  onNotify: (message: string, tone?: 'ok' | 'err') => void;
  onRefresh: () => Promise<void>;
  onApproved: () => void;
}) {
  const [form, setForm] = useState(() => extractDraft(candidate));
  const [editing, setEditing] = useState<CandidateSection | 'redraft' | null>(null);
  const pending = candidate.triage_status === 'pending';
  // Reviewed candidates are read-only snapshots, including changes from a reloaded list.
  const draft = pending ? form : extractDraft(candidate);
  const continuity = candidate.continuity_proposal as ParsedContinuityProposal | null;
  const verification = candidate.verification_report as ParsedVerificationReport | null;
  const tldr = draft.tldrText.split('\n').map((line) => line.trim()).filter(Boolean);
  const appendUpdate = draft.action === 'append_update';
  const linkedStory = stories.find((story) => story.id === draft.storyArcId);

  async function redraft(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const instruction = String(new FormData(e.currentTarget).get('instruction')).trim();
    if (instruction.length < 3) return;
    onBusyChange(true);
    try {
      const { data } = await api.POST('/admin/candidates/{id}/redraft', {
        params: { path: { id: candidate.id } },
        body: { steer_instruction: instruction, force_reinvestigate: true },
      });
      if (!data) throw new Error('Redraft failed');
      setForm(extractDraft(data.candidate));
      setEditing(null);
      onNotify(`Redrafted. Editor score ${Math.round(data.editor_score)}/100.`);
      await onRefresh();
    } catch {
      onNotify('Couldn’t redraft the candidate.', 'err');
    } finally {
      onBusyChange(false);
    }
  }

  async function approve(publishImmediately: boolean) {
    onBusyChange(true);
    try {
      const { data } = await api.POST('/admin/candidates/{id}/approve', {
        params: { path: { id: candidate.id } },
        body: {
          publish_immediately: publishImmediately,
          action_override: form.action,
          matched_event_id: appendUpdate ? form.matchedEventId || null : null,
          story_arc_id: form.createNewStoryArc ? null : form.storyArcId || null,
          headline: form.headline || undefined,
          category: form.category,
          tldr_bullets: tldr,
          background_context: form.backgroundContext.trim() || null,
          origin_summary: form.originSummary || undefined,
          discourse_summary: form.discourseSummary || undefined,
          update_summary: appendUpdate ? form.updateSummary || undefined : undefined,
          related_event_ids: continuity?.related_event_ids,
          create_new_story_arc: form.createNewStoryArc || undefined,
          new_story_arc_title: form.createNewStoryArc ? form.newStoryArcTitle || undefined : undefined,
          new_story_arc_summary: form.createNewStoryArc ? form.newStoryArcSummary || undefined : undefined,
          backlink_prior_event_ids: form.createNewStoryArc ? continuity?.related_prior_event_ids : undefined,
          update_arc_summary: form.updateArcSummary,
        },
      });
      if (!data) throw new Error('Approval failed');
      const message = data.action === 'append_update' ? 'Update appended.' : publishImmediately ? 'Article published.' : 'Article draft saved.';
      onNotify(message);
      announce(message);
      await onRefresh();
      onApproved();
    } catch {
      onNotify('Couldn’t approve the candidate. Check the article fields and try again.', 'err');
    } finally {
      onBusyChange(false);
    }
  }

  function openSection(section: ArticleSectionId) {
    if (!busy && isCandidateSection(section)) setEditing(section);
  }

  return (
    <>
      <div className="flex min-h-12 flex-wrap items-center justify-between gap-2 px-4 py-2 sm:px-6">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant={pending ? 'warn' : 'success'} className="capitalize">{candidate.triage_status.replaceAll('_', ' ')}</Badge>
          {typeof candidate.editor_score === 'number' && <Badge>Editor {Math.round(candidate.editor_score)}/100</Badge>}
          {verification && <Badge variant={verification.passed ? 'success' : 'warn'}>{verification.passed ? 'Verified' : `${verification.critical_failures ?? 0} verification issues`}</Badge>}
        </div>
        {pending && (
          <div className="flex flex-wrap items-center gap-1.5">
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => setEditing('redraft')}>
              <RefreshCw aria-hidden="true" className="size-3.5" /> Redraft
            </Button>
            <Button variant="danger" size="sm" disabled={busy} onClick={onDismiss}>Dismiss</Button>
            {appendUpdate ? (
              <Button size="sm" disabled={busy || !form.matchedEventId} onClick={() => void approve(true)}>
                <GitMerge aria-hidden="true" className="size-3.5" /> Append update
              </Button>
            ) : (
              <>
                <Button variant="outline" size="sm" disabled={busy} onClick={() => void approve(false)}>Save draft</Button>
                <Button size="sm" disabled={busy} onClick={() => void approve(true)}>
                  <Zap aria-hidden="true" className="size-3.5" /> Approve &amp; publish
                </Button>
              </>
            )}
          </div>
        )}
      </div>
      {candidate.has_personal_allegation && (
        <p className="flex items-center gap-1.5 border-t border-line px-4 py-2 text-xs text-danger sm:px-6">
          <AlertTriangle aria-hidden="true" className="size-4 shrink-0" /> Autopilot is blocked. Verify attribution and allegation risk before publishing.
        </p>
      )}
      <ArticlePreview updateOnly={appendUpdate} onEdit={pending ? openSection : undefined} article={{
        headline: draft.headline,
        edition_date: candidate.edition_date,
        category: draft.category,
        tldr_bullets: tldr,
        background_context: draft.backgroundContext,
        origin_summary: draft.originSummary,
        discourse_summary: draft.discourseSummary,
        story_arc: linkedStory,
        receipts: candidate.hydrated_receipts.map((receipt): PreviewReceipt => ({
          ...receipt, content_snapshot: String(receipt.content_snapshot ?? ''),
        })),
        updates: appendUpdate ? [{ summary: draft.updateSummary, occurred_at: candidate.created_at }] : undefined,
      }} />
      <CandidateEvidence key={candidate.id} candidate={candidate} continuity={continuity} verification={verification} />
      {editing === 'redraft' && (
        <ArticleEditDialog title="Redraft article" busy={busy} onClose={() => setEditing(null)}>
          <form className="space-y-3" onSubmit={(e) => void redraft(e)}>
            <label htmlFor="redraft-instruction" className="block text-sm font-medium text-secondary">Editorial instruction</label>
            <Input id="redraft-instruction" name="instruction" required minLength={3} placeholder="What should the editorial desk verify or change?" />
            <Button type="submit" disabled={busy}>{busy ? 'Redrafting…' : 'Redraft'}</Button>
          </form>
        </ArticleEditDialog>
      )}
      {editing && editing !== 'redraft' && (
        <CandidateSectionEditor section={editing} draft={draft} continuity={continuity} stories={stories} events={events}
          onSave={(changed) => { setForm(changed); setEditing(null); }} onClose={() => setEditing(null)} />
      )}
    </>
  );
}
