import { useEffect, useState, type FormEvent } from 'react';
import { ExternalLink, Rocket } from 'lucide-react';
import type { paths } from '@xhappening/api-types';
import { api, PUBLIC_SITE_URL, type EntitySummary, type EventDetail, type EventListItem, type StoryArcSummary } from '@/lib/api';
import { Badge, Button } from '@/components/ui/primitives';
import { ArticleEditDialog } from './ArticleEditDialog';
import { ArticlePreview, articleSectionTitles, type ArticleSectionId } from './ArticlePreview';
import { ArticleTextField, EventHeadlineFields, eventTextFields } from './EventFields';
import { EventReceiptsEditor } from './EventReceiptsEditor';
import { EventUpdatesEditor } from './EventUpdatesEditor';

type EventPatch = NonNullable<paths['/admin/events/{id}']['patch']['requestBody']>['content']['application/json'];
type EventCreate = NonNullable<paths['/admin/events']['post']['requestBody']>['content']['application/json'];

type FieldsProps = {
  stories: StoryArcSummary[];
  entities: EntitySummary[];
  onNotify: (message: string, tone?: 'ok' | 'err') => void;
};

function bullets(value: FormDataEntryValue | null) {
  return String(value ?? '').split('\n').map((line) => line.trim()).filter(Boolean);
}

function headlineFields(form: FormData) {
  return {
    headline: String(form.get('headline')).trim(),
    category: form.get('category') as EventCreate['category'],
    edition_date: String(form.get('edition_date')),
    story_arc_id: String(form.get('story_arc_id') ?? '') || null,
    pin_order: form.get('pin_order') ? Number(form.get('pin_order')) : null,
    entity_links: form.getAll('entity_id').map((id, index) => ({
      entity_id: String(id),
      role: (index === 0 ? 'primary' : 'mentioned') as 'primary' | 'mentioned',
    })),
  };
}

function sectionPatch(section: Exclude<ArticleSectionId, 'headline' | 'updates' | 'receipts'>, form: FormData): EventPatch {
  const name = eventTextFields[section].name;
  const value = form.get(name);
  if (name === 'tldr_bullets') return { tldr_bullets: bullets(value) };
  if (name === 'background_context' || name === 'correction_note') return { [name]: String(value).trim() || null };
  return { [name]: String(value) };
}

export function NewEventForm({ date, stories, entities, onNotify, onCreated }: FieldsProps & {
  date: string;
  onCreated: (article: EventListItem) => void;
}) {
  const [busy, setBusy] = useState(false);

  async function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setBusy(true);
    try {
      const { data } = await api.POST('/admin/events', {
        body: {
          ...headlineFields(form),
          tldr_bullets: bullets(form.get('tldr_bullets')),
          background_context: String(form.get('background_context')).trim() || null,
          origin_summary: String(form.get('origin_summary')),
          discourse_summary: String(form.get('discourse_summary')),
          editorial_state: 'draft',
        },
      });
      if (!data) throw new Error('Invalid event');
      onCreated(data);
      onNotify('Article draft created.');
    } catch {
      onNotify('Couldn’t create the draft. Check the article fields and use up to five summary bullets.', 'err');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={(e) => void create(e)} className="space-y-3 px-4 py-4 sm:px-6">
      <header className="flex items-center justify-between gap-2">
        <h2 className="text-lg font-bold">New article</h2>
        <Button type="submit" size="sm" disabled={busy}>{busy ? 'Saving…' : 'Create draft'}</Button>
      </header>
      <EventHeadlineFields date={date} stories={stories} entities={entities} />
      <div className="grid gap-3 sm:grid-cols-2">
        {(['summary', 'context', 'origin', 'responses'] as const).map((section) => <ArticleTextField key={section} section={section} />)}
      </div>
    </form>
  );
}

export function EventArticleEditor({ id, stories, entities, onNotify, onChanged }: FieldsProps & {
  id: string;
  onChanged: (article: EventListItem) => void;
}) {
  const [event, setEvent] = useState<EventDetail | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [editing, setEditing] = useState<ArticleSectionId | null>(null);
  const [busy, setBusy] = useState(false);
  const [removingReceiptIndex, setRemovingReceiptIndex] = useState<number | null>(null);

  async function load(signal?: AbortSignal) {
    const { data } = await api.GET('/admin/events/{id}', { params: { path: { id } }, signal });
    if (!data) throw new Error('Could not load article');
    return data;
  }

  useEffect(() => {
    const controller = new AbortController();
    api.GET('/admin/events/{id}', { params: { path: { id } }, signal: controller.signal })
      .then(({ data }) => {
        if (controller.signal.aborted) return;
        if (data) setEvent(data);
        else setLoadFailed(true);
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoadFailed(true);
      });
    return () => controller.abort();
  }, [id]);

  async function refresh() {
    try {
      const latest = await load();
      setEvent(latest);
      onChanged(latest);
    } catch {
      onNotify('Couldn’t refresh the article preview.', 'err');
    }
  }

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!event || !editing || editing === 'updates' || editing === 'receipts') return;
    const form = new FormData(e.currentTarget);
    const patch: EventPatch = editing === 'headline' ? headlineFields(form) : sectionPatch(editing, form);
    if ('entity_links' in patch) {
      const initialIds = [
        ...event.entities.filter((entity) => entity.role === 'primary'),
        ...event.entities.filter((entity) => entity.role !== 'primary'),
      ].map((entity) => entity.id);
      if (patch.entity_links?.map((link) => link.entity_id).join() === initialIds.join()) delete patch.entity_links;
    }
    if (patch.tldr_bullets && patch.tldr_bullets.length > 5) {
      onNotify('Use up to five summary bullets.', 'err');
      return;
    }

    setBusy(true);
    try {
      const { data } = await api.PATCH('/admin/events/{id}', { params: { path: { id } }, body: patch });
      if (!data) throw new Error('Article update failed');
      setEvent({ ...event, ...data });
      setEditing(null);
      onNotify('Section saved.');
      await refresh();
    } catch {
      onNotify('Couldn’t save the section.', 'err');
    } finally {
      setBusy(false);
    }
  }

  async function removeReceipt(receiptId: string, index: number) {
    if (busy || removingReceiptIndex !== null) return;
    setRemovingReceiptIndex(index);
    try {
      const { error } = await api.DELETE('/admin/events/{id}/receipts/{receiptId}', {
        params: { path: { id, receiptId } },
      });
      if (error) throw error;
      onNotify('Attached post removed.');
      await refresh();
    } catch {
      onNotify('Couldn’t remove the attached post.', 'err');
    } finally {
      setRemovingReceiptIndex(null);
    }
  }

  async function publish() {
    setBusy(true);
    try {
      const { data } = await api.POST('/admin/events/{id}/publish', { params: { path: { id } } });
      if (!data) throw new Error('Publish failed');
      onNotify('Article published.');
      await refresh();
    } catch {
      onNotify('Couldn’t publish the article.', 'err');
    } finally {
      setBusy(false);
    }
  }

  if (!event) {
    return (
      <div className="flex items-center gap-2 p-4 text-sm text-secondary" role="status">
        {loadFailed ? 'Couldn’t load the article.' : 'Loading article…'}
        {loadFailed && <Button size="sm" variant="outline" onClick={() => void refresh()}>Retry</Button>}
      </div>
    );
  }

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 sm:px-6">
        <Badge variant={event.editorial_state === 'published' ? 'success' : 'warn'} className="capitalize">{event.editorial_state}</Badge>
        <div className="flex items-center gap-2">
          {event.editorial_state === 'published' && (
            <a href={`${PUBLIC_SITE_URL}/event/${event.slug}`} target="_blank" rel="noreferrer"
              className="inline-flex items-center gap-1.5 text-xs font-semibold text-accent hover:underline">
              View on site <ExternalLink aria-hidden="true" className="size-3.5" />
            </a>
          )}
          <Button size="sm" disabled={busy} onClick={() => void publish()}>
            <Rocket aria-hidden="true" className="size-3.5" /> {event.editorial_state === 'published' ? 'Republish' : 'Publish'}
          </Button>
        </div>
      </div>
      <ArticlePreview
        article={event}
        onEdit={setEditing}
        removingReceiptIndex={removingReceiptIndex}
        onRemoveReceipt={(receipt, index) => {
          if (receipt.id) void removeReceipt(receipt.id, index);
        }}
      />
      {editing === 'updates' && <EventUpdatesEditor event={event} onNotify={onNotify} onRefresh={refresh} onClose={() => setEditing(null)} />}
      {editing === 'receipts' && <EventReceiptsEditor event={event} onNotify={onNotify} onRefresh={refresh} onClose={() => setEditing(null)} />}
      {editing && editing !== 'updates' && editing !== 'receipts' && (
        <ArticleEditDialog title={`Edit ${articleSectionTitles[editing].toLowerCase()}`} busy={busy} onClose={() => setEditing(null)}>
          <form onSubmit={(e) => void save(e)} className="space-y-3">
            {editing === 'headline'
              ? <EventHeadlineFields event={event} date={event.edition_date} stories={stories} entities={entities} />
              : <ArticleTextField section={editing} event={event} />}
            <Button type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save changes'}</Button>
          </form>
        </ArticleEditDialog>
      )}
    </>
  );
}
