import { useCallback, useEffect, useState, type ChangeEvent, type FormEvent } from 'react';
import { Crown, ExternalLink, Plus, Rocket, Trash2, Upload } from 'lucide-react';
import {
  api,
  PUBLIC_SITE_URL,
  uploadReceiptImageFile,
  type Category,
  type DailyEditionPayload,
  type EntitySummary,
  type EventDetail,
  type EventListItem,
  type HeatTier,
  type StoryArcSummary,
  type VerificationStatus,
} from '@/lib/api';
import {
  CATEGORIES,
  HEAT_TIERS,
  VERIFICATION_STATUSES,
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

  // Main Character form state
  const [mcEntityId, setMcEntityId] = useState('');
  const [mcEventId, setMcEventId] = useState('');
  const [mcBlurb, setMcBlurb] = useState('');
  const [editionSummary, setEditionSummary] = useState('');

  // Event editor form state
  const [headline, setHeadline] = useState('');
  const [category, setCategory] = useState<Category>('tech_ai');
  const [heatTier, setHeatTier] = useState<HeatTier>('trending');
  const [verificationStatus, setVerificationStatus] = useState<VerificationStatus>('viral_discourse');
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
      setMcEntityId(edRes.data.main_character?.entity.id ?? '');
      setMcEventId(edRes.data.main_character?.event_id ?? '');
      setMcBlurb(edRes.data.main_character?.blurb ?? '');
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
    setHeatTier((data.heat_tier ?? 'trending') as HeatTier);
    setVerificationStatus((data.verification_status ?? 'viral_discourse') as VerificationStatus);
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
    setHeatTier('trending');
    setVerificationStatus('viral_discourse');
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

  async function handleCrownMainCharacter(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const { error } = await api.PATCH('/admin/editions/{date}/main-character', {
        params: { path: { date: editionDate } },
        body: {
          headline_summary: editionSummary || null,
          main_character_entity_id: mcEntityId || null,
          main_character_event_id: mcEventId || null,
          main_character_blurb: mcBlurb || null,
        },
      });
      if (error) {
        onNotify('Failed to update Main Character.', 'err');
      } else {
        onNotify(`Main Character updated for ${editionDate}. OG cards regenerated & cache purged.`);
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
            verification_status: verificationStatus,
            heat_tier: heatTier,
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
            verification_status: verificationStatus,
            heat_tier: heatTier,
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
      {/* Edition Date Bar + Main Character Crowning Panel */}
      <Panel className="p-4 sm:p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#26262C] pb-3">
          <div className="flex items-center gap-3">
            <Crown className="h-4 w-4 text-[#FF3B1D]" />
            <span className="wire-mono text-xs font-semibold uppercase tracking-wider text-[#F4F4F5]">
              DAILY EDITION &amp; MAIN CHARACTER DESK
            </span>
          </div>
          <div className="flex items-center gap-2">
            <Label className="mb-0">EDITION DATE (ET)</Label>
            <Input
              type="date"
              value={editionDate}
              onChange={(e) => setEditionDate(e.target.value)}
              className="w-40 wire-mono text-xs"
            />
            <a
              href={`${PUBLIC_SITE_URL}/day/${editionDate}`}
              target="_blank"
              rel="noopener noreferrer"
              className="wire-mono text-[11px] text-[#D9FF00] hover:underline inline-flex items-center gap-1 ml-2"
            >
              <span>VIEW LIVE</span>
              <ExternalLink className="h-3 w-3" />
            </a>
          </div>
        </div>

        <form onSubmit={handleCrownMainCharacter} className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
          <div className="md:col-span-3">
            <Label>Main Character Entity</Label>
            <Select value={mcEntityId} onChange={(e) => setMcEntityId(e.target.value)}>
              <option value="">-- Uncrowned --</option>
              {entities.map((ent) => (
                <option key={ent.id} value={ent.id}>
                  {ent.name} {ent.x_handle ? `(${ent.x_handle})` : ''}
                </option>
              ))}
            </Select>
          </div>
          <div className="md:col-span-3">
            <Label>Linked Primary Event</Label>
            <Select value={mcEventId} onChange={(e) => setMcEventId(e.target.value)}>
              <option value="">-- Auto top event --</option>
              {eventsList.map((ev) => (
                <option key={ev.id} value={ev.id}>
                  {ev.headline.slice(0, 60)}
                </option>
              ))}
            </Select>
          </div>
          <div className="md:col-span-4">
            <Label>1-Line Main Character Verdict</Label>
            <Input
              value={mcBlurb}
              onChange={(e) => setMcBlurb(e.target.value)}
              placeholder="Why did they own the timeline today?"
            />
          </div>
          <div className="md:col-span-2">
            <Button type="submit" disabled={busy} variant="lime" className="w-full">
              CROWN MC
            </Button>
          </div>
          <div className="md:col-span-12">
            <Label>Edition Top Summary (Optional)</Label>
            <Input
              value={editionSummary}
              onChange={(e) => setEditionSummary(e.target.value)}
              placeholder="1-sentence overview of today's Twitter discourse..."
            />
          </div>
        </form>
        {edition?.og_image_url && (
          <div className="wire-mono text-[10px] text-[#9CA3AF]">
            EDITION OG PNG:{' '}
            <a
              href={edition.og_image_url}
              target="_blank"
              rel="noopener noreferrer"
              className="text-[#D9FF00] hover:underline"
            >
              {edition.og_image_url}
            </a>
          </div>
        )}
      </Panel>

      {/* Split-Pane Event List + Editor */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        <Panel className="lg:col-span-4 divide-y divide-[#26262C] overflow-hidden">
          <div className="p-3 bg-[#0A0A0B] flex items-center justify-between">
            <span className="wire-mono text-[11px] text-[#9CA3AF]">
              EVENTS ({eventsList.length})
            </span>
            <Button size="sm" variant="outline" onClick={resetNewEventForm}>
              <Plus className="h-3.5 w-3.5" />
              <span>NEW EVENT</span>
            </Button>
          </div>
          <div className="divide-y divide-[#26262C] max-h-[75vh] overflow-y-auto">
            {eventsList.map((ev) => (
              <button
                key={ev.id}
                type="button"
                onClick={() => setSelectedEventId(ev.id)}
                className={cn(
                  'w-full text-left p-3.5 block cursor-pointer transition-colors',
                  selectedEventId === ev.id
                    ? 'bg-[#1A1A1F] border-l-2 border-l-[#FF3B1D]'
                    : 'bg-[#111114] hover:bg-[#16161B]',
                )}
              >
                <div className="flex items-center justify-between gap-2 mb-1">
                  <div className="flex items-center gap-1.5">
                    <Badge variant={ev.editorial_state === 'published' ? 'emerald' : 'warn'}>
                      {ev.editorial_state}
                    </Badge>
                    <Badge variant={ev.heat_tier === 'all_timer' ? 'lime' : 'default'}>
                      {(ev.heat_tier ?? 'trending').replace('_', ' ')}
                    </Badge>
                    {ev.pin_order && <Badge variant="primary">PIN #{ev.pin_order}</Badge>}
                  </div>
                  <span className="wire-mono text-[10px] text-[#9CA3AF]">
                    {ev.receipt_count} REC
                  </span>
                </div>
                <div className="font-display text-sm font-semibold text-[#F4F4F5] line-clamp-2">
                  {ev.headline}
                </div>
              </button>
            ))}
          </div>
        </Panel>

        <Panel className="lg:col-span-8 p-5 space-y-6">
          <form onSubmit={handleSaveEvent} className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#26262C] pb-3">
              <div>
                <div className="wire-mono text-[10px] text-[#FF3B1D] uppercase">
                  {selectedEventId === 'new' ? 'NEW WIRE ENTRY' : `EDITING /event/${selectedDetail?.slug ?? ''}`}
                </div>
                <h2 className="font-display text-lg font-bold">
                  {selectedEventId === 'new' ? 'Create Event Brief' : 'Event Brief Editor'}
                </h2>
              </div>

              <div className="flex items-center gap-2">
                {selectedDetail && selectedDetail.editorial_state === 'published' && (
                  <a
                    href={`${PUBLIC_SITE_URL}/event/${selectedDetail.slug}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="wire-mono text-[11px] text-[#D9FF00] hover:underline mr-2"
                  >
                    OPEN LIVE ↗
                  </a>
                )}
                <Button type="submit" variant="outline" disabled={busy}>
                  SAVE CHANGES
                </Button>
                {selectedEventId !== 'new' && (
                  <Button type="button" disabled={busy} onClick={() => void handlePublishEvent()}>
                    <Rocket className="h-3.5 w-3.5" />
                    <span>PUBLISH + OG + PURGE</span>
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

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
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
                <Label>Heat Tier</Label>
                <Select value={heatTier} onChange={(e) => setHeatTier(e.target.value as HeatTier)}>
                  {HEAT_TIERS.map((h) => (
                    <option key={h.value} value={h.value}>
                      {h.label}
                    </option>
                  ))}
                </Select>
              </div>
              <div>
                <Label>Verification</Label>
                <Select
                  value={verificationStatus}
                  onChange={(e) => setVerificationStatus(e.target.value as VerificationStatus)}
                >
                  {VERIFICATION_STATUSES.map((v) => (
                    <option key={v.value} value={v.value}>
                      {v.label}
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
              <div className="flex flex-wrap gap-1.5 border border-[#26262C] bg-[#0A0A0B] p-2 rounded-[2px]">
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
                        'wire-mono text-[11px] px-2 py-1 rounded-[2px] border cursor-pointer transition-colors',
                        active
                          ? 'border-[#D9FF00] bg-[#D9FF00]/15 text-[#D9FF00]'
                          : 'border-[#26262C] bg-[#111114] text-[#9CA3AF] hover:text-[#F4F4F5]',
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
                <Label>The Discourse Split</Label>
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
              <div className="border-t border-[#26262C] pt-5 space-y-3">
                <div className="wire-mono text-[11px] uppercase tracking-wider text-[#FF3B1D] font-semibold">
                  SAME-DAY UPDATES ({selectedDetail.updates.length})
                </div>

                {selectedDetail.updates.map((upd) => (
                  <div
                    key={upd.id}
                    className="flex items-start justify-between gap-3 border border-[#26262C] bg-[#0A0A0B] p-3 rounded-[2px]"
                  >
                    <div>
                      <div className="wire-mono text-[10px] text-[#D9FF00]">
                        {formatShortTime(upd.occurred_at)}
                      </div>
                      <p className="text-xs text-[#E4E4E7] mt-0.5">{upd.summary}</p>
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
                    placeholder="Append timestamped same-day escalation..."
                  />
                  <Button type="submit" size="md" variant="outline" disabled={busy}>
                    ADD UPDATE
                  </Button>
                </form>
              </div>

              <div className="border-t border-[#26262C] pt-5 space-y-4">
                <div className="wire-mono text-[11px] uppercase tracking-wider text-[#D9FF00] font-semibold">
                  CUSTOM DELETION-PROOF RECEIPTS ({selectedDetail.receipts.length})
                </div>

                <div className="space-y-2.5">
                  {selectedDetail.receipts.map((rec) => (
                    <div
                      key={rec.id}
                      className={cn(
                        'border bg-[#0A0A0B] p-3.5 rounded-[2px] space-y-2',
                        rec.is_deleted ? 'border-[#EF4444]/60' : 'border-[#26262C]',
                      )}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2 wire-mono text-xs">
                          <span className="text-[#D9FF00]">{rec.author_handle}</span>
                          <span className="text-[#9CA3AF]">({rec.author_name})</span>
                          {rec.is_deleted ? (
                            <Badge variant="danger">DELETED — ARCHIVED</Badge>
                          ) : (
                            <Badge variant="emerald">LIVE</Badge>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5">
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => void handleToggleReceiptDeleted(rec.id, rec.is_deleted)}
                          >
                            {rec.is_deleted ? 'MARK LIVE' : 'MARK DELETED'}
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
                      <p className="text-xs text-[#E4E4E7] whitespace-pre-line">
                        {rec.content_snapshot}
                      </p>
                      {rec.media_url && (
                        <img
                          src={rec.media_url}
                          alt="Receipt screenshot"
                          className="max-h-40 border border-[#26262C] rounded-[2px]"
                        />
                      )}
                    </div>
                  ))}
                </div>

                {/* Add Receipt + R2 Screenshot Uploader */}
                <form
                  onSubmit={handleAddReceipt}
                  className="border border-[#26262C] bg-[#0A0A0B] p-4 rounded-[2px] space-y-3"
                >
                  <div className="wire-mono text-[10px] uppercase tracking-wider text-[#9CA3AF]">
                    + ATTACH NEW RECEIPT CARD (NEVER USES X JS EMBEDS)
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
                      <Input
                        required
                        type="url"
                        value={recSourceUrl}
                        onChange={(e) => setRecSourceUrl(e.target.value)}
                        placeholder="https://x.com/handle/status/..."
                      />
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
                  <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[#26262C]">
                    <div className="flex items-center gap-3">
                      <label className="inline-flex items-center gap-1.5 wire-mono text-[11px] uppercase px-2.5 py-1.5 border border-[#26262C] bg-[#111114] hover:border-[#D9FF00] cursor-pointer rounded-[2px]">
                        <Upload className="h-3.5 w-3.5 text-[#D9FF00]" />
                        <span>{uploading ? 'UPLOADING...' : 'UPLOAD SCREENSHOT (R2)'}</span>
                        <input
                          type="file"
                          accept="image/png,image/jpeg,image/webp,image/gif"
                          className="hidden"
                          onChange={(e) => void handleUploadImage(e)}
                        />
                      </label>

                      <label className="inline-flex items-center gap-1.5 wire-mono text-[11px] text-[#EF4444] cursor-pointer">
                        <input
                          type="checkbox"
                          checked={recIsDeleted}
                          onChange={(e) => setRecIsDeleted(e.target.checked)}
                          className="accent-[#EF4444]"
                        />
                        <span>DELETED POST</span>
                      </label>
                    </div>

                    <Button type="submit" size="sm" variant="lime" disabled={busy || uploading}>
                      ATTACH RECEIPT
                    </Button>
                  </div>

                  {recMediaPreviewUrl && (
                    <div className="pt-2 flex items-center gap-3">
                      <img
                        src={recMediaPreviewUrl}
                        alt="Uploaded receipt"
                        className="h-16 border border-[#26262C] rounded-[2px]"
                      />
                      <span className="wire-mono text-[10px] text-[#10B981]">{recMediaKey}</span>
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
