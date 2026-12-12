import { useState } from 'react';
import type { Category, EventListItem, StoryArcSummary } from '@/lib/api';
import { CATEGORIES } from '@/lib/utils';
import { Button, Input, Label, Select, Textarea } from '@/components/ui/primitives';
import { ArticleEditDialog } from './ArticleEditDialog';
import { articleSectionTitles, type ArticleSectionId } from './ArticlePreview';
import type { DraftFields, ParsedContinuityProposal } from './candidateDraft';
import { PosterField } from './PosterField';

const draftFields = {
  summary: 'tldrText',
  context: 'backgroundContext',
  origin: 'originSummary',
  responses: 'discourseSummary',
  updates: 'updateSummary',
} as const;

export type CandidateSection = 'headline' | 'poster' | keyof typeof draftFields;

export function isCandidateSection(section: ArticleSectionId): section is CandidateSection {
  return section === 'headline' || section === 'poster' || section in draftFields;
}

export function CandidateSectionEditor({ section, draft, continuity, stories, events, onNotify, onSave, onClose }: {
  section: CandidateSection;
  draft: DraftFields;
  continuity: ParsedContinuityProposal | null;
  stories: StoryArcSummary[];
  events: EventListItem[];
  onNotify?: (message: string, tone?: 'ok' | 'err') => void;
  onSave: (draft: DraftFields) => void;
  onClose: () => void;
}) {
  const [form, setForm] = useState(draft);
  const [uploading, setUploading] = useState(false);
  const field = section === 'headline' || section === 'poster' ? null : draftFields[section];
  function setField<K extends keyof DraftFields>(key: K, value: DraftFields[K]) {
    setForm((current) => ({ ...current, [key]: value }));
  }

  return (
    <ArticleEditDialog title={`Edit ${articleSectionTitles[section].toLowerCase()}`} busy={uploading} onClose={onClose}>
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); onSave(form); }}>
        {section === 'poster' ? (
          <PosterField
            posterUrl={form.posterUrl}
            posterR2Key={form.posterR2Key}
            onChange={({ r2Key, url }) => {
              setForm((current) => ({ ...current, posterR2Key: r2Key, posterUrl: url }));
            }}
            onUploadingChange={setUploading}
            onNotify={onNotify}
          />
        ) : field ? (
          <div>
            <Label htmlFor="candidate-section">{section === 'summary' ? 'Quick summary (one bullet per line)' : articleSectionTitles[section]}</Label>
            <Textarea id="candidate-section" rows={4} value={form[field]} onChange={(e) => setField(field, e.target.value)}
              maxLength={section === 'context' ? 1000 : undefined} />
          </div>
        ) : (
          <>
            <div>
              <Label htmlFor="candidate-headline">Headline</Label>
              <Input id="candidate-headline" value={form.headline} maxLength={180} onChange={(e) => setField('headline', e.target.value)} />
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              <div>
                <Label htmlFor="candidate-category">Category</Label>
                <Select id="candidate-category" value={form.category} onChange={(e) => setField('category', e.target.value as Category)}>
                  {CATEGORIES.map((category) => <option key={category.value} value={category.value}>{category.label}</option>)}
                </Select>
              </div>
              <div>
                <Label htmlFor="candidate-action">Editorial action</Label>
                <Select id="candidate-action" value={form.action} onChange={(e) => setField('action', e.target.value === 'append_update' ? 'append_update' : 'new_event')}>
                  <option value="new_event">Create new article</option>
                  <option value="append_update">Append same-day update</option>
                </Select>
              </div>
            </div>
            {form.action === 'append_update' ? (
              <div>
                <Label htmlFor="candidate-target">Article to update</Label>
                <Select id="candidate-target" value={form.matchedEventId} onChange={(e) => setField('matchedEventId', e.target.value)}>
                  <option value="">Select an article</option>
                  {form.matchedEventId && !events.some((event) => event.id === form.matchedEventId) && (
                    <option value={form.matchedEventId}>Current linked article</option>
                  )}
                  {events.map((event) => <option key={event.id} value={event.id}>{event.edition_date} · {event.headline}</option>)}
                </Select>
              </div>
            ) : (
              <div>
                <Label htmlFor="candidate-arc">Story arc</Label>
                <Select id="candidate-arc" value={form.storyArcId} disabled={form.createNewStoryArc} onChange={(e) => setField('storyArcId', e.target.value)}>
                  <option value="">Standalone</option>
                  {stories.map((story) => <option key={story.id} value={story.id}>{story.title}</option>)}
                </Select>
              </div>
            )}
            {continuity?.action === 'promote_prior_events_to_new_arc' && (
              <fieldset className="space-y-2">
                <label className="flex cursor-pointer items-center gap-2 text-sm">
                  <input type="checkbox" checked={form.createNewStoryArc} onChange={(e) => setField('createNewStoryArc', e.target.checked)} />
                  Create a story arc and link {continuity.related_prior_event_ids?.length ?? 0} prior articles
                </label>
                {form.createNewStoryArc && (
                  <>
                    <Label htmlFor="new-arc-title">Story arc title</Label>
                    <Input id="new-arc-title" value={form.newStoryArcTitle} onChange={(e) => setField('newStoryArcTitle', e.target.value)} />
                    <Label htmlFor="new-arc-summary">Story arc summary</Label>
                    <Textarea id="new-arc-summary" rows={2} value={form.newStoryArcSummary} onChange={(e) => setField('newStoryArcSummary', e.target.value)} />
                  </>
                )}
              </fieldset>
            )}
            {continuity?.action === 'continue_existing_arc' && continuity.proposed_arc_summary_update && (
              <label className="flex cursor-pointer items-start gap-2 text-sm">
                <input type="checkbox" className="mt-1" checked={form.updateArcSummary} onChange={(e) => setField('updateArcSummary', e.target.checked)} />
                <span>Refresh the story arc summary<br /><span className="text-secondary">{continuity.proposed_arc_summary_update}</span></span>
              </label>
            )}
          </>
        )}
        <Button type="submit" disabled={uploading}>{uploading ? 'Uploading…' : 'Apply to preview'}</Button>
      </form>
    </ArticleEditDialog>
  );
}
