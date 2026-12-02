import { useCallback, useEffect, useState, type ChangeEvent, type FormEvent } from 'react';
import { ExternalLink, Plus, Rocket, Trash2, Upload } from 'lucide-react';
import {
  api,
  PUBLIC_SITE_URL,
  uploadReceiptImageFile,
  type Category,
  type DailyEditionPayload,
  type EntitySummary,
  type EventDetail,
  type EventListItem,
  type StoryArcSummary,
} from '@/lib/api';
import {
  CATEGORIES,
  cn,
  formatShortTime,
  todayET,
} from '@/lib/utils';
import { Badge, Button, Input, Label, Panel, Select, Textarea } from '@/components/ui/primitives';

export function EventsEditionTab({
  stories,
  entities,
  onNotify,
  onRefreshParent,
}: {
  stories: StoryArcSummary[];
  entities: EntitySummary[];
  onNotify: (msg: string, tone?: 'ok' | 'err') => void;
  onRefreshParent: () => void;
}) {
  const [editionDate, setEditionDate] = useState(todayET());
  const [edition, setEdition] = useState<DailyEditionPayload | null>(null);
  const [eventsList, setEventsList] = useState<EventListItem[]>([]);
  const [selectedEventId, setSelectedEventId] = useState<string | 'new'>('new');
  const [selectedDetail, setSelectedDetail] = useState<EventDetail | null>(null);
  const [busy, setBusy] = useState(false);

  // Daily Edition summary state
  const [editionSummary, setEditionSummary] = useState('');

  // Event editor form state
  const [headline, setHeadline] = useState('');
  const [category, setCategory] = useState<Category>('tech_ai');
  const [storyArcId, setStoryArcId] = useState('');
  const [pinOrder, setPinOrder] = useState('');
  const [tldrText, setTldrText] = useState('');
  const [originSummary, setOriginSummary] = useState('');
  const [discourseSummary, setDiscourseSummary] = useState('');
  const [correctionNote, setCorrectionNote] = useState('');
  const [attachedEntityIds, setAttachedEntityIds] = useState<string[]>([]);

  // Same-day update input
  const [newUpdateSummary, setNewUpdateSummary] = useState('');

  // Receipt creation inputs
  const [recHandle, setRecHandle] = useState('');
  const [recName, setRecName] = useState('');
  const [recContent, setRecContent] = useState('');
  const [recSourceUrl, setRecSourceUrl] = useState('');
  const [hydratingUrl, setHydratingUrl] = useState(false);
  const [recArchiveUrl, setRecArchiveUrl] = useState('');
  const [recQuotedHandle, setRecQuotedHandle] = useState('');
  const [recQuotedSnapshot, setRecQuotedSnapshot] = useState('');
  const [recIsDeleted, setRecIsDeleted] = useState(false);
  const [recMediaKey, setRecMediaKey] = useState('');
  const [recMediaPreviewUrl, setRecMediaPreviewUrl] = useState('');
  const [uploading, setUploading] = useState(false);

  const loadEditionAndEvents = useCallback(async () => {
    const [edRes, evRes] = await Promise.all([
      api.GET('/admin/editions/{date}', { params: { path: { date: editionDate } } }),
      api.GET('/admin/events', { params: { query: { edition_date: editionDate, limit: 50 } } }),
    ]);
    if (edRes.data) {
      setEdition(edRes.data);
      setEditionSummary(edRes.data.headline_summary ?? '');
    }
    const list = evRes.data?.events ?? [];
    setEventsList(list);
  }, [editionDate]);

  useEffect(() => {
    void loadEditionAndEvents();
  }, [loadEditionAndEvents]);

  const loadEventDetail = useCallback(async (id: string) => {
    const { data } = await api.GET('/admin/events/{id}', { params: { path: { id } } });
    if (!data) return;
    setSelectedDetail(data);
    setHeadline(data.headline);
    setCategory(data.category);
    setStoryArcId(data.story_arc_id ?? '');
    setPinOrder(data.pin_order ? String(data.pin_order) : '');
    setTldrText(data.tldr_bullets.join('\n'));
    setOriginSummary(data.origin_summary);
    setDiscourseSummary(data.discourse_summary);
    setCorrectionNote(data.correction_note ?? '');
    setAttachedEntityIds(data.entities.map((e) => e.id));
  }, []);

  function resetNewEventForm() {
    setSelectedEventId('new');
    setSelectedDetail(null);
    setHeadline('');
    setCategory('tech_ai');
    setStoryArcId('');
    setPinOrder('');
    setTldrText('');
    setOriginSummary('');
    setDiscourseSummary('');
    setCorrectionNote('');
    setAttachedEntityIds([]);
  }

  useEffect(() => {
    if (selectedEventId === 'new') {
      setSelectedDetail(null);
    } else {
      void loadEventDetail(selectedEventId);
    }
  }, [selectedEventId, loadEventDetail]);

  async function handleSaveEditionSummary(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const { error } = await api.PATCH('/admin/editions/{date}/main-character', {
        params: { path: { date: editionDate } },
        body: {
          headline_summary: editionSummary || null,
          main_character_entity_id: null,
          main_character_event_id: null,
          main_character_blurb: null,
        },
      });
      if (error) {
        onNotify('Failed to update daily edition summary.', 'err');
      } else {
        onNotify(`Daily edition summary updated for ${editionDate}. OG card regenerated & cache purged.`);
        await loadEditionAndEvents();
        onRefreshParent();
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveEvent(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const bullets = tldrText
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      const parsedPin = pinOrder.trim() ? Number.parseInt(pinOrder, 10) : null;
      const entityLinks = attachedEntityIds.map((eid, idx) => ({
        entity_id: eid,
        role: (idx === 0 ? 'primary' : 'mentioned') as 'primary' | 'mentioned',
      }));

      if (selectedEventId === 'new') {
        const { data, error } = await api.POST('/admin/events', {
          body: {
            edition_date: editionDate,
            story_arc_id: storyArcId || null,
            headline,
            category,
            pin_order: parsedPin,
            tldr_bullets: bullets,
            origin_summary: originSummary,
            discourse_summary: discourseSummary,
            editorial_state: 'draft',
            entity_links: entityLinks,
          },
        });
        if (error || !data) {
          onNotify('Failed to create event draft.', 'err');
        } else {
          onNotify(`Created draft: /event/${data.slug}`);
          await loadEditionAndEvents();
          setSelectedEventId(data.id);
          onRefreshParent();
        }
      } else {
        const { error } = await api.PATCH('/admin/events/{id}', {
          params: { path: { id: selectedEventId } },
          body: {
            edition_date: editionDate,
            story_arc_id: storyArcId || null,
            headline,
            category,
            pin_order: parsedPin,
            tldr_bullets: bullets,
            origin_summary: originSummary,
            discourse_summary: discourseSummary,
            correction_note: correctionNote.trim() || null,
            entity_links: entityLinks,
          },
        });
        if (error) {
          onNotify('Failed to save event changes.', 'err');
        } else {
          onNotify('Saved event changes.');
          await loadEditionAndEvents();
          await loadEventDetail(selectedEventId);
          onRefreshParent();
        }
      }
    } finally {
      setBusy(false);
    }
  }

  async function handlePublishEvent() {
    if (selectedEventId === 'new') return;
    setBusy(true);
    try {
      const { data, error } = await api.POST('/admin/events/{id}/publish', {
        params: { path: { id: selectedEventId } },
      });
      if (error || !data) {
        onNotify('Publish failed.', 'err');
      } else {
        onNotify(
          `Published! OG PNG ready & ${data.cache_purge.urls.length} Cloudflare URL(s) purged.`,
        );
        await loadEditionAndEvents();
        await loadEventDetail(selectedEventId);
        onRefreshParent();
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleAddUpdate(e: FormEvent) {
    e.preventDefault();
    if (selectedEventId === 'new' || !newUpdateSummary.trim()) return;
    setBusy(true);
    try {
      const { error } = await api.POST('/admin/events/{id}/updates', {
        params: { path: { id: selectedEventId } },
        body: { summary: newUpdateSummary.trim() },
      });
      if (error) onNotify('Failed to append update.', 'err');
      else {
        setNewUpdateSummary('');
        onNotify('Same-day update appended.');
        await loadEventDetail(selectedEventId);
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleUploadImage(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploading(true);
    try {
      const res = await uploadReceiptImageFile(file);
      setRecMediaKey(res.r2_key);
      setRecMediaPreviewUrl(res.url);
      onNotify(`Uploaded screenshot to R2 (${res.bytes} bytes).`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Upload failed', 'err');
    } finally {
      setUploading(false);
    }
  }

  async function handleAutoFillReceiptFromUrl() {
    if (!recSourceUrl.trim()) return;
    setHydratingUrl(true);
    try {
      const { data, error } = await api.POST('/admin/receipts/hydrate', {
        body: { url: recSourceUrl.trim(), allow_official_x: true, mirror_media: true },
      });
      if (error || !data?.receipt) {
        const errMsg =
          error && typeof error === 'object' && 'error' in error && typeof error.error === 'string'
            ? error.error
            : 'Unable to hydrate tweet from URL.';
        onNotify(errMsg, 'err');
        return;
      }
      const r = data.receipt as Record<string, unknown>;
      if (typeof r.author_handle === 'string') setRecHandle(r.author_handle);
      if (typeof r.author_name === 'string') setRecName(r.author_name);
      if (typeof r.content_snapshot === 'string') setRecContent(r.content_snapshot);
      if (typeof r.quoted_handle === 'string') setRecQuotedHandle(r.quoted_handle);
      if (typeof r.quoted_snapshot === 'string') setRecQuotedSnapshot(r.quoted_snapshot);
      if (typeof r.media_r2_key === 'string') setRecMediaKey(r.media_r2_key);
      onNotify(
        `Tweet hydrated${data.official_x_reads_used > 0 ? ' (via Official X API fallback)' : ''}.`,
      );
    } finally {
      setHydratingUrl(false);
    }
  }

  async function handleAddReceipt(e: FormEvent) {
    e.preventDefault();
    if (selectedEventId === 'new') return;
    setBusy(true);
    try {
      const { error } = await api.POST('/admin/events/{id}/receipts', {
        params: { path: { id: selectedEventId } },
        body: {
          platform: 'x',
          author_handle: recHandle,
          author_name: recName,
          content_snapshot: recContent,
          source_url: recSourceUrl,
          archive_url: recArchiveUrl.trim() || null,
          quoted_handle: recQuotedHandle.trim() || null,
          quoted_snapshot: recQuotedSnapshot.trim() || null,
          media_r2_key: recMediaKey.trim() || null,
          is_deleted: recIsDeleted,
        },
      });
      if (error) {
        onNotify('Failed to attach receipt. Check required fields & valid URLs.', 'err');
      } else {
        setRecHandle('');
        setRecName('');
        setRecContent('');
        setRecSourceUrl('');
        setRecArchiveUrl('');
        setRecQuotedHandle('');
        setRecQuotedSnapshot('');
        setRecIsDeleted(false);
        setRecMediaKey('');
        setRecMediaPreviewUrl('');
        onNotify('Custom receipt card attached.');
        await loadEventDetail(selectedEventId);
        await loadEditionAndEvents();
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleReceiptDeleted(receiptId: string, isDeleted: boolean) {
    if (selectedEventId === 'new') return;
    const { error } = await api.PATCH('/admin/events/{id}/receipts/{receiptId}', {
      params: { path: { id: selectedEventId, receiptId } },
      body: { is_deleted: !isDeleted },
    });
    if (!error) {
      onNotify(`Receipt marked as ${!isDeleted ? 'DELETED — ARCHIVED' : 'LIVE'}.`);
      await loadEventDetail(selectedEventId);
    }
  }

  async function handleDeleteReceipt(receiptId: string) {
    if (selectedEventId === 'new') return;
    await api.DELETE('/admin/events/{id}/receipts/{receiptId}', {
      params: { path: { id: selectedEventId, receiptId } },
    });
    await loadEventDetail(selectedEventId);
    await loadEditionAndEvents();
  }

  return (
    <div className="space-y-5">
      {/* Edition Date Bar & Neutral Summary Panel */}
      <Panel className="p-4 sm:p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-3">
          <h2 className="text-lg font-bold">Daily edition</h2>
          <div className="flex flex-wrap items-center gap-2">
            <Label htmlFor="edition-date" className="mb-0">Edition date (ET)</Label>
            <Input
              id="edition-date"
              type="date"
              value={editionDate}
              onChange={(e) => setEditionDate(e.target.value)}
              className="w-40 text-xs"
            />
            <a
              href={`${PUBLIC_SITE_URL}/day/${editionDate}`}
              target="_blank"
              rel="noopener noreferrer"
              className="text-xs text-accent hover:underline inline-flex items-center gap-1 ml-2"
            >
              <span>View edition</span>
              <ExternalLink className="h-3 w-3" />
            </a>
          </div>
        </div>

        <form onSubmit={handleSaveEditionSummary} className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
          <div className="md:col-span-10">
            <Label>Edition Top Summary (Optional)</Label>
            <Input
              value={editionSummary}
              onChange={(e) => setEditionSummary(e.target.value)}
              placeholder="1-sentence neutral overview of today's stories..."
            />
          </div>
          <div className="md:col-span-2">
            <Button type="submit" disabled={busy} variant="accent" className="w-full">
              Save summary
            </Button>
          </div>
        </form>
        {edition?.og_image_url && (
          <div className="text-xs text-secondary">
            Share image{' '}
            <a
              href={edition.og_image_url}
              target="_blank"
              rel="noopener noreferrer"
              className="text-accent hover:underline"
            >
              View PNG ↗
            </a>
          </div>
        )}
      </Panel>

      {/* Split-Pane Event List + Editor */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        <Panel className="lg:col-span-4 divide-y divide-line overflow-hidden">
          <div className="p-3 bg-bg flex items-center justify-between">
            <span className="text-xs text-secondary">
              Events ({eventsList.length})
            </span>
            <Button size="sm" variant="outline" onClick={resetNewEventForm}>
              <Plus className="h-3.5 w-3.5" />
              <span>New event</span>
            </Button>
          </div>
          <div className="divide-y divide-line max-h-[75vh] overflow-y-auto">
            {eventsList.map((ev) => (
              <button
                key={ev.id}
                type="button"
                onClick={() => setSelectedEventId(ev.id)}
                className={cn(
                  'w-full border-l-2 text-left p-3.5 block cursor-pointer transition-colors',
                  selectedEventId === ev.id
                    ? 'bg-accent/10 border-l-accent'
                    : 'border-l-transparent hover:bg-surface',
                )}
              >
                <div className="flex items-center justify-between gap-2 mb-1">
                  <div className="flex items-center gap-1.5">
                    <Badge variant={ev.editorial_state === 'published' ? 'success' : 'warn'}>
                      {ev.editorial_state}
                    </Badge>
                    {ev.pin_order && <Badge variant="accent">Pin #{ev.pin_order}</Badge>}
                  </div>
                  <span className="text-xs text-secondary">
                    {ev.receipt_count} receipts
                  </span>
                </div>
                <div className="font-display text-sm font-semibold text-ink line-clamp-2">
                  {ev.headline}
                </div>
              </button>
            ))}
          </div>
        </Panel>

        <Panel className="lg:col-span-8 p-4 sm:p-5 space-y-6">
          <form onSubmit={handleSaveEvent} className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-3">
              <div>
                <h2 className="font-display text-lg font-bold">
                  {selectedEventId === 'new' ? 'New event' : 'Edit event'}
                </h2>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {selectedDetail && selectedDetail.editorial_state === 'published' && (
                  <a
                    href={`${PUBLIC_SITE_URL}/event/${selectedDetail.slug}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-xs text-accent hover:underline mr-2"
                  >
                    View event ↗
                  </a>
                )}
                <Button type="submit" variant="outline" disabled={busy}>
                  Save changes
                </Button>
                {selectedEventId !== 'new' && (
                  <Button type="button" disabled={busy} onClick={() => void handlePublishEvent()}>
                    <Rocket className="h-3.5 w-3.5" />
                    <span>Publish</span>
                  </Button>
                )}
              </div>
            </div>

            <div>
              <Label>Headline</Label>
              <Input
                required
                value={headline}
                onChange={(e) => setHeadline(e.target.value)}
                placeholder="Sharp neutral headline under 90 chars..."
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <Label>Category</Label>
                <Select value={category} onChange={(e) => setCategory(e.target.value as Category)}>
                  {CATEGORIES.map((c) => (
                    <option key={c.value} value={c.value}>
                      {c.label}
                    </option>
                  ))}
                </Select>
              </div>
              <div>
                <Label>Pin Order (1..N)</Label>
                <Input
                  type="number"
                  min={1}
                  max={99}
                  value={pinOrder}
                  onChange={(e) => setPinOrder(e.target.value)}
                  placeholder="Auto"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <Label>Multi-Day Story Arc</Label>
                <Select value={storyArcId} onChange={(e) => setStoryArcId(e.target.value)}>
                  <option value="">None (Standalone)</option>
                  {stories.map((st) => (
                    <option key={st.id} value={st.id}>
                      {st.title}
                    </option>
                  ))}
                </Select>
              </div>
              <div>
                <Label>Inline Correction Note (Optional)</Label>
                <Input
                  value={correctionNote}
                  onChange={(e) => setCorrectionNote(e.target.value)}
                  placeholder="e.g. Updated 2:15 PM ET to clarify..."
                />
              </div>
            </div>

            <div>
              <Label>Attached Entities (click to toggle — first selected is primary)</Label>
              <div className="flex flex-wrap gap-1.5 border border-line bg-bg p-2 rounded-xl">
                {entities.map((ent) => {
                  const active = attachedEntityIds.includes(ent.id);
                  return (
                    <button
                      key={ent.id}
                      type="button"
                      onClick={() =>
                        setAttachedEntityIds((prev) =>
                          prev.includes(ent.id)
                            ? prev.filter((id) => id !== ent.id)
                            : [...prev, ent.id],
                        )
                      }
                      className={cn(
                        'text-xs px-2 py-1 rounded-xl border cursor-pointer transition-colors',
                        active
                          ? 'border-accent bg-accent/15 text-accent'
                          : 'border-line bg-surface text-secondary hover:text-ink',
                      )}
                    >
                      {ent.x_handle || ent.name}
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <Label>10-Second TL;DR Bullets (one per line)</Label>
              <Textarea
                rows={3}
                value={tldrText}
                onChange={(e) => setTldrText(e.target.value)}
                placeholder="Bullet 1&#10;Bullet 2&#10;Bullet 3"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <Label>How It Started</Label>
                <Textarea
                  required
                  rows={4}
                  value={originSummary}
                  onChange={(e) => setOriginSummary(e.target.value)}
                />
              </div>
              <div>
                <Label>Reactions &amp; Responses</Label>
                <Textarea
                  required
                  rows={4}
                  value={discourseSummary}
                  onChange={(e) => setDiscourseSummary(e.target.value)}
                />
              </div>
            </div>
          </form>

          {/* Same-Day Updates & Deletion-Proof Receipts (when editing an existing event) */}
          {selectedDetail && (
            <>
              <div className="border-t border-line pt-5 space-y-3">
                <div className="text-xs text-accent font-semibold">
                  Same-day updates ({selectedDetail.updates.length})
                </div>

                {selectedDetail.updates.map((upd) => (
                  <div
                    key={upd.id}
                    className="flex items-start justify-between gap-3 border border-line bg-bg p-3 rounded-xl"
                  >
                    <div>
                      <div className="text-xs text-accent">
                        {formatShortTime(upd.occurred_at)}
                      </div>
                      <p className="text-xs text-ink mt-0.5">{upd.summary}</p>
                    </div>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={async () => {
                        await api.DELETE('/admin/events/{id}/updates/{updateId}', {
                          params: { path: { id: selectedDetail.id, updateId: upd.id } },
                        });
                        await loadEventDetail(selectedDetail.id);
                      }}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                ))}

                <form onSubmit={handleAddUpdate} className="flex gap-2">
                  <Input
                    value={newUpdateSummary}
                    onChange={(e) => setNewUpdateSummary(e.target.value)}
                    placeholder="Append timestamped same-day update..."
                  />
                  <Button type="submit" size="md" variant="outline" disabled={busy}>
                    Add update
                  </Button>
                </form>
              </div>

              <div className="border-t border-line pt-5 space-y-4">
                <div className="text-xs text-accent font-semibold">
                  Receipts ({selectedDetail.receipts.length})
                </div>

                <div className="space-y-2.5">
                  {selectedDetail.receipts.map((rec) => (
                    <div
                      key={rec.id}
                      className={cn(
                        'border bg-bg p-3.5 rounded-xl space-y-2',
                        rec.is_deleted ? 'border-danger/60' : 'border-line',
                      )}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2 text-xs">
                          <span className="text-accent">{rec.author_handle}</span>
                          <span className="text-secondary">({rec.author_name})</span>
                          {rec.is_deleted ? (
                            <Badge variant="danger">Archived</Badge>
                          ) : (
                            <Badge variant="success">Live</Badge>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5">
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => void handleToggleReceiptDeleted(rec.id, rec.is_deleted)}
                          >
                            {rec.is_deleted ? 'Mark live' : 'Mark deleted'}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => void handleDeleteReceipt(rec.id)}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      </div>
                      <p className="text-xs text-ink whitespace-pre-line">
                        {rec.content_snapshot}
                      </p>
                      {rec.media_url && (
                        <img
                          src={rec.media_url}
                          alt="Receipt screenshot"
                          className="max-h-40 border border-line rounded-xl"
                        />
                      )}
                    </div>
                  ))}
                </div>

                {/* Add Receipt + R2 Screenshot Uploader */}
                <form
                  onSubmit={handleAddReceipt}
                  className="border border-line bg-bg p-4 rounded-xl space-y-3"
                >
                  <div className="text-xs text-secondary">
                    New receipt
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <Label>Author Handle</Label>
                      <Input
                        required
                        value={recHandle}
                        onChange={(e) => setRecHandle(e.target.value)}
                        placeholder="@handle"
                      />
                    </div>
                    <div>
                      <Label>Author Display Name</Label>
                      <Input
                        required
                        value={recName}
                        onChange={(e) => setRecName(e.target.value)}
                        placeholder="Display Name"
                      />
                    </div>
                  </div>

                  <div>
                    <Label>Persisted Tweet / Post Text Snapshot</Label>
                    <Textarea
                      required
                      rows={3}
                      value={recContent}
                      onChange={(e) => setRecContent(e.target.value)}
                      placeholder="Exact persisted text of the post..."
                    />
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <Label>Source URL</Label>
                      <div className="flex items-center gap-2">
                        <Input
                          required
                          type="url"
                          value={recSourceUrl}
                          onChange={(e) => setRecSourceUrl(e.target.value)}
                          placeholder="https://x.com/handle/status/..."
                        />
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={hydratingUrl || !recSourceUrl.trim()}
                          onClick={() => void handleAutoFillReceiptFromUrl()}
                        >
                          {hydratingUrl ? 'Fetching…' : 'Hydrate'}
                        </Button>
                      </div>
                    </div>
                    <div>
                      <Label>Wayback Machine Archive URL (Optional)</Label>
                      <Input
                        type="url"
                        value={recArchiveUrl}
                        onChange={(e) => setRecArchiveUrl(e.target.value)}
                        placeholder="https://web.archive.org/web/..."
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <Label>Quoted Handle (Optional)</Label>
                      <Input
                        value={recQuotedHandle}
                        onChange={(e) => setRecQuotedHandle(e.target.value)}
                        placeholder="@quoted_handle"
                      />
                    </div>
                    <div>
                      <Label>Quoted Post Text (Optional)</Label>
                      <Input
                        value={recQuotedSnapshot}
                        onChange={(e) => setRecQuotedSnapshot(e.target.value)}
                        placeholder="Quoted text context..."
                      />
                    </div>
                  </div>

                  {/* Receipt Image Upload -> R2 */}
                  <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-line">
                    <div className="flex items-center gap-3">
                      <label className="inline-flex items-center gap-1.5 text-xs uppercase px-2.5 py-1.5 border border-line bg-surface hover:border-accent cursor-pointer rounded-xl">
                        <Upload className="h-3.5 w-3.5 text-accent" />
                        <span>{uploading ? 'Uploading…' : 'Upload screenshot'}</span>
                        <input
                          type="file"
                          accept="image/png,image/jpeg,image/webp,image/gif"
                          className="hidden"
                          onChange={(e) => void handleUploadImage(e)}
                        />
                      </label>

                      <label className="inline-flex items-center gap-1.5 text-xs text-danger cursor-pointer">
                        <input
                          type="checkbox"
                          checked={recIsDeleted}
                          onChange={(e) => setRecIsDeleted(e.target.checked)}
                          className="accent-danger"
                        />
                        <span>Deleted post</span>
                      </label>
                    </div>

                    <Button type="submit" size="sm" variant="accent" disabled={busy || uploading}>
                      Attach receipt
                    </Button>
                  </div>

                  {recMediaPreviewUrl && (
                    <div className="pt-2 flex items-center gap-3">
                      <img
                        src={recMediaPreviewUrl}
                        alt="Uploaded receipt"
                        className="h-16 border border-line rounded-xl"
                      />
                      <span className="text-xs text-success">{recMediaKey}</span>
                    </div>
                  )}
                </form>
              </div>
            </>
          )}
        </Panel>
      </div>
    </div>
  );
}
