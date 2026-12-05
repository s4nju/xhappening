import { useState } from 'react';
import type { EntitySummary, EventDetail, StoryArcSummary } from '@/lib/api';
import { CATEGORIES, cn } from '@/lib/utils';
import { Input, Label, Select, Textarea } from '@/components/ui/primitives';

export const eventTextFields = {
  summary: { name: 'tldr_bullets', label: 'Quick summary (one bullet per line)' },
  context: { name: 'background_context', label: 'Previously' },
  origin: { name: 'origin_summary', label: 'How it started' },
  responses: { name: 'discourse_summary', label: 'Responses' },
  correction: { name: 'correction_note', label: 'Correction' },
} as const;

export function ArticleTextField({ section, event }: { section: keyof typeof eventTextFields; event?: EventDetail }) {
  const { name, label } = eventTextFields[section];
  const existing = event?.[name];
  const required = section === 'origin' || section === 'responses';
  return (
    <div>
      <Label htmlFor={name}>{label}</Label>
      <Textarea id={name} name={name} defaultValue={Array.isArray(existing) ? existing.join('\n') : existing ?? ''}
        rows={section === 'summary' ? 3 : 4} required={required} minLength={required ? (event ? 5 : 10) : undefined}
        maxLength={section === 'context' || section === 'correction' ? 1000 : undefined} />
    </div>
  );
}

export function EventHeadlineFields({ event, date, stories, entities }: {
  event?: EventDetail;
  date: string;
  stories: StoryArcSummary[];
  entities: EntitySummary[];
}) {
  const [selected, setSelected] = useState(() => event ? [
    ...event.entities.filter((entity) => entity.role === 'primary'),
    ...event.entities.filter((entity) => entity.role !== 'primary'),
  ].map((entity) => entity.id) : []);
  const availableEntities = [...entities, ...(event?.entities.filter((entity) => !entities.some((item) => item.id === entity.id)) ?? [])];
  return (
    <>
      <div>
        <Label htmlFor="event-headline">Headline</Label>
        <Input id="event-headline" name="headline" required minLength={5} maxLength={200} defaultValue={event?.headline} />
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <Label htmlFor="event-category">Category</Label>
          <Select id="event-category" name="category" defaultValue={event?.category ?? 'tech_ai'}>
            {CATEGORIES.map((category) => <option key={category.value} value={category.value}>{category.label}</option>)}
          </Select>
        </div>
        <div>
          <Label htmlFor="event-date">Edition date (ET)</Label>
          <Input id="event-date" name="edition_date" type="date" required defaultValue={event?.edition_date ?? date} />
        </div>
        <div>
          <Label htmlFor="event-story-arc">Story arc</Label>
          <Select id="event-story-arc" name="story_arc_id" defaultValue={event?.story_arc_id ?? ''}>
            <option value="">Standalone</option>
            {event?.story_arc_id && !stories.some((story) => story.id === event.story_arc_id) && (
              <option value={event.story_arc_id}>{event.story_arc?.title ?? 'Current story arc'}</option>
            )}
            {stories.map((story) => <option key={story.id} value={story.id}>{story.title}</option>)}
          </Select>
        </div>
        <div>
          <Label htmlFor="event-pin">Pin order</Label>
          <Input id="event-pin" name="pin_order" type="number" min={1} max={99} defaultValue={event?.pin_order ?? ''} placeholder="Auto" />
        </div>
      </div>
      {availableEntities.length > 0 && (
        <fieldset className="min-w-0">
          <legend className="mb-1.5 text-sm font-medium text-secondary">Entities</legend>
          <div className="flex max-h-32 flex-wrap gap-1.5 overflow-y-auto rounded-lg border border-line p-2">
            {availableEntities.map((entity) => {
              const active = selected.includes(entity.id);
              return (
                <button key={entity.id} type="button" aria-pressed={active}
                  className={cn('cursor-pointer rounded-full border px-2 py-1 text-xs', active ? 'border-accent text-accent' : 'border-line text-secondary')}
                  onClick={() => setSelected((current) => active ? current.filter((id) => id !== entity.id) : [...current, entity.id])}>
                  {entity.x_handle || entity.name}
                </button>
              );
            })}
          </div>
          {selected.map((id) => <input key={id} type="hidden" name="entity_id" value={id} />)}
          {selected.length > 0 && <p className="mt-1 text-xs text-secondary">Primary entity {availableEntities.find((entity) => entity.id === selected[0])?.name}</p>}
        </fieldset>
      )}
    </>
  );
}
