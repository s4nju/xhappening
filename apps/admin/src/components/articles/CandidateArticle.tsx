import { PublishAdvice } from './PublishAdvice';
import { useState, type FormEvent } from 'react';
import { AlertTriangle, GitMerge, ImagePlus, Loader2, RefreshCw, Zap } from 'lucide-react';
import type { EventListItem, IngestionCandidate, StoryArcSummary } from '@/lib/api';
import { cn } from '@/lib/utils';
import { Badge, Button, Input } from '@/components/ui/primitives';
import { ArticleEditDialog } from './ArticleEditDialog';
import { ArticlePreview, type ArticleSectionId } from './ArticlePreview';
import type { PreviewReceipt } from './articleCopy';
import { CandidateEvidence } from './CandidateEvidence';
import { CandidateSectionEditor, isCandidateSection, type CandidateSection } from './CandidateSectionEditor';
import { extractDraft, type DraftFields, type ParsedContinuityProposal, type ParsedVerificationReport } from './candidateDraft';

export type CandidatePendingAction = 'publishing' | 'saving' | 'appending' | 'redrafting' | 'dismissing';

export const CANDIDATE_ACTION_LABELS: Record<CandidatePendingAction, string> = {
  publishing: 'Publishing…',
  saving: 'Saving draft…',
  appending: 'Appending…',
  redrafting: 'Redrafting…',
  dismissing: 'Dismissing…',
};

export function CandidateArticle({
  candidate,
  draftOverride,
  stories,
  events,
  pendingAction,
  removingReceiptIndex,
  onDraftChange,
  onApprove,
  onRedraft,
  onDismiss,
  onRemoveReceipt,
  onNotify,
}: {
  candidate: IngestionCandidate;
  draftOverride?: DraftFields;
  stories: StoryArcSummary[];
  events: EventListItem[];
  pendingAction: CandidatePendingAction | null;
  removingReceiptIndex: number | null;
  onDraftChange: (draft: DraftFields) => void;
  onApprove: (draft: DraftFields, publishImmediately: boolean) => void;
  onRedraft: (instruction: string) => void;
  onDismiss: () => void;
  onRemoveReceipt: (index: number) => void;
  onNotify: (msg: string, tone?: 'ok' | 'err') => void;
}) {
  const [editing, setEditing] = useState<CandidateSection | 'redraft' | null>(null);
  const pending = candidate.triage_status === 'pending';
  const busy = pendingAction !== null;
  // Reviewed candidates are read-only snapshots, including changes from a reloaded list.
  const original = extractDraft(candidate);
  const draft = pending && draftOverride ? draftOverride : original;
  const edited = draft.headline !== original.headline || draft.tldrText !== original.tldrText
    || draft.originSummary !== original.originSummary || draft.discourseSummary !== original.discourseSummary
    || draft.backgroundContext !== original.backgroundContext;
  const generated = candidate.llm_draft ?? {};
  const continuity = candidate.continuity_proposal as ParsedContinuityProposal | null;
  const verification = candidate.verification_report as ParsedVerificationReport | null;
  const sources = verification?.reviewed_evidence?.sources ?? [];
  const partial = verification?.claims?.filter(c => c.verdict === 'PARTIALLY_SUPPORTED').length ?? 0;
  const issues = (verification?.critical_failures ?? 0) + partial;
  const tldr = draft.tldrText.split('\n').map((line) => line.trim()).filter(Boolean);
  const appendUpdate = draft.action === 'append_update';
  const linkedStory = stories.find((story) => story.id === draft.storyArcId);

  function submitRedraft(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const instruction = String(new FormData(e.currentTarget).get('instruction')).trim();
    if (instruction.length < 3 || busy) return;
    setEditing(null);
    onRedraft(instruction);
  }

  function openSection(section: ArticleSectionId) {
    if (!busy && isCandidateSection(section)) setEditing(section);
  }

  return (
    <>
      <div className="flex min-h-12 flex-wrap items-center justify-between gap-2 px-4 py-2 sm:px-6">
        <div className="flex flex-wrap items-center gap-1.5">
          {pendingAction ? (
            <Badge variant="accent">
              <Loader2 aria-hidden="true" className="size-3 motion-safe:animate-spin" />
              {CANDIDATE_ACTION_LABELS[pendingAction]}
            </Badge>
          ) : (
            <Badge variant={pending ? 'warn' : 'success'} className="capitalize">{candidate.triage_status.replaceAll('_', ' ')}</Badge>
          )}
          {typeof candidate.editor_score === 'number' && <Badge>Editor {Math.round(candidate.editor_score)}/100</Badge>}
          {verification && (
            <Badge variant={verification.passed && !issues ? 'success' : 'warn'}>
              {issues ? `${issues} verification issue${issues === 1 ? '' : 's'}` : verification.passed ? 'Verified' : 'Review needed'}
            </Badge>
          )}
        </div>
        {pending && (
          <div className="flex flex-wrap items-center gap-1.5">
            {!appendUpdate && (
              <Button variant="outline" size="sm" disabled={busy} onClick={() => setEditing('poster')}>
                <ImagePlus aria-hidden="true" className="size-3.5" />
                {draft.posterUrl ? 'Edit poster' : 'Attach poster'}
              </Button>
            )}
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => setEditing('redraft')}>
              <RefreshCw aria-hidden="true" className={cn('size-3.5', pendingAction === 'redrafting' && 'motion-safe:animate-spin')} />
              {pendingAction === 'redrafting' ? 'Redrafting…' : 'Redraft'}
            </Button>
            <Button variant="danger" size="sm" disabled={busy} onClick={onDismiss}>
              {pendingAction === 'dismissing' ? 'Dismissing…' : 'Dismiss'}
            </Button>
            {appendUpdate ? (
              <Button size="sm" disabled={busy || !draft.matchedEventId} onClick={() => onApprove(draft, true)}>
                {pendingAction === 'appending'
                  ? <Loader2 aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />
                  : <GitMerge aria-hidden="true" className="size-3.5" />}
                {pendingAction === 'appending' ? 'Appending…' : 'Append update'}
              </Button>
            ) : (
              <>
                <Button variant="outline" size="sm" disabled={busy} onClick={() => onApprove(draft, false)}>
                  {pendingAction === 'saving' ? 'Saving…' : 'Save draft'}
                </Button>
                <Button size="sm" disabled={busy} onClick={() => onApprove(draft, true)}>
                  {pendingAction === 'publishing'
                    ? <Loader2 aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />
                    : <Zap aria-hidden="true" className="size-3.5" />}
                  {pendingAction === 'publishing' ? 'Publishing…' : 'Approve & publish'}
                </Button>
              </>
            )}
          </div>
        )}
      </div>
      {pending && candidate.publish_advice && (
        <PublishAdvice advice={candidate.publish_advice} edited={Boolean(draftOverride)} />
      )}
      {candidate.has_personal_allegation && (
        <p className="flex items-center gap-1.5 border-t border-line px-4 py-2 text-xs text-danger sm:px-6">
          <AlertTriangle aria-hidden="true" className="size-4 shrink-0" /> Autopilot is blocked. Verify attribution and allegation risk before publishing.
        </p>
      )}
      <ArticlePreview
        updateOnly={appendUpdate}
        onEdit={pending && !busy ? openSection : undefined}
        onRemoveReceipt={pending && !busy ? (_receipt, index) => onRemoveReceipt(index) : undefined}
        removingReceiptIndex={removingReceiptIndex}
        article={{
          headline: draft.headline,
          announcement_tweet: !edited && typeof generated.announcement_tweet === 'string' ? generated.announcement_tweet : null,
          verification_status: typeof generated.verification_status === 'string' ? generated.verification_status : null,
          entities: Array.isArray(generated.entities) ? generated.entities : [],
          sources: [...sources, ...candidate.signal_sources.filter(s => !sources.some(source => source.url === s.url))],
          edition_date: candidate.edition_date,
          category: draft.category,
          tldr_bullets: tldr,
          poster_url: draft.posterUrl,
          background_context: draft.backgroundContext,
          origin_summary: draft.originSummary,
          discourse_summary: draft.discourseSummary,
          story_arc: linkedStory,
          receipts: candidate.hydrated_receipts.map((receipt): PreviewReceipt => ({
            ...receipt, content_snapshot: String(receipt.content_snapshot ?? ''),
          })),
          updates: appendUpdate ? [{ summary: draft.updateSummary, occurred_at: candidate.created_at }] : undefined,
        }}
      />
      <CandidateEvidence key={candidate.id} candidate={candidate} continuity={continuity} verification={verification} />
      {editing === 'redraft' && (
        <ArticleEditDialog title="Redraft article" busy={busy} onClose={() => setEditing(null)}>
          <form className="space-y-3" onSubmit={submitRedraft}>
            <label htmlFor="redraft-instruction" className="block text-sm font-medium text-secondary">Editorial instruction</label>
            <Input id="redraft-instruction" name="instruction" required minLength={3} placeholder="What should the editorial desk verify or change?" />
            <Button type="submit" disabled={busy}>Redraft</Button>
          </form>
        </ArticleEditDialog>
      )}
      {editing && editing !== 'redraft' && (
        <CandidateSectionEditor section={editing} draft={draft} continuity={continuity} stories={stories} events={events} onNotify={onNotify}
          onSave={(changed) => { onDraftChange(changed); setEditing(null); }} onClose={() => setEditing(null)} />
      )}
    </>
  );
}
