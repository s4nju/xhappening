import { useState, type FormEvent } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import {
  api,
  type EntitySummary,
  type EntityType,
  type StoryArcStatus,
  type StoryArcSummary,
} from '@/lib/api';
import { ENTITY_TYPES } from '@/lib/utils';
import { Badge, Button, Input, Label, Panel, Select, Textarea } from '@/components/ui/primitives';

export function StoriesEntitiesTab({
  stories,
  entities,
  onNotify,
  onRefresh,
}: {
  stories: StoryArcSummary[];
  entities: EntitySummary[];
  onNotify: (msg: string, tone?: 'ok' | 'err') => void;
  onRefresh: () => void;
}) {
  // Story Arc creation state
  const [storyTitle, setStoryTitle] = useState('');
  const [storySummary, setStorySummary] = useState('');
  const [storyStatus, setStoryStatus] = useState<StoryArcStatus>('ongoing');

  // Entity creation state
  const [entName, setEntName] = useState('');
  const [entHandle, setEntHandle] = useState('');
  const [entType, setEntType] = useState<EntityType>('person');
  const [entBio, setEntBio] = useState('');
  const [busy, setBusy] = useState(false);

  async function handleCreateStory(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const { error } = await api.POST('/admin/stories', {
        body: {
          title: storyTitle,
          current_summary: storySummary,
          status: storyStatus,
        },
      });
      if (error) onNotify('Failed to create story arc.', 'err');
      else {
        setStoryTitle('');
        setStorySummary('');
        onNotify('Multi-day story arc created.');
        onRefresh();
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleStoryStatusChange(id: string, status: StoryArcStatus) {
    await api.PATCH('/admin/stories/{id}', {
      params: { path: { id } },
      body: { status },
    });
    onNotify(`Story arc status updated -> ${status}.`);
    onRefresh();
  }

  async function handleDeleteStory(id: string) {
    await api.DELETE('/admin/stories/{id}', { params: { path: { id } } });
    onNotify('Story arc deleted.');
    onRefresh();
  }

  async function handleCreateEntity(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const { error } = await api.POST('/admin/entities', {
        body: {
          name: entName,
          x_handle: entHandle.trim() || null,
          entity_type: entType,
          short_bio: entBio.trim() || null,
        },
      });
      if (error) onNotify('Failed to create entity.', 'err');
      else {
        setEntName('');
        setEntHandle('');
        setEntBio('');
        onNotify('Entity created.');
        onRefresh();
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteEntity(id: string) {
    await api.DELETE('/admin/entities/{id}', { params: { path: { id } } });
    onNotify('Entity deleted.');
    onRefresh();
  }

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 items-start">
      {/* Multi-Day Story Arcs */}
      <Panel className="p-5 space-y-5">
        <div className="border-b border-line pb-3">
          <h2 className="font-display text-lg font-bold">Story Arcs ({stories.length})</h2>
        </div>

        <details className="rounded-xl border border-line bg-surface/50">
          <summary className="flex cursor-pointer list-none items-center gap-2 rounded-xl px-4 py-3 text-sm font-semibold text-accent hover:bg-surface [&::-webkit-details-marker]:hidden">
            <Plus aria-hidden="true" className="size-4" />
            New story arc
          </summary>
          <form onSubmit={handleCreateStory} className="space-y-3 border-t border-line p-4">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <div className="sm:col-span-2">
                <Label>Saga Title</Label>
                <Input
                  required
                  value={storyTitle}
                  onChange={(e) => setStoryTitle(e.target.value)}
                  placeholder="e.g. The OpenWeights License Revolt"
                />
              </div>
              <div>
                <Label>Status</Label>
                <Select
                  value={storyStatus}
                  onChange={(e) => setStoryStatus(e.target.value as StoryArcStatus)}
                >
                  <option value="developing">Developing</option>
                  <option value="ongoing">Ongoing</option>
                  <option value="resolved">Resolved</option>
                </Select>
              </div>
            </div>
            <div>
              <Label>Where Things Stand Now (Summary)</Label>
              <Textarea
                required
                rows={2}
                value={storySummary}
                onChange={(e) => setStorySummary(e.target.value)}
                placeholder="Current neutral status of this multi-day saga..."
              />
            </div>
            <Button type="submit" size="sm" disabled={busy}>
              Create story arc
            </Button>
          </form>
        </details>

        <div className="divide-y divide-line">
          {stories.length === 0 && <p className="py-3 text-sm text-secondary">No story arcs yet.</p>}
          {stories.map((st) => (
            <div
              key={st.id}
              className="space-y-2 py-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="font-display font-bold text-sm text-ink">{st.title}</div>
                <div className="flex items-center gap-1.5">
                  <Badge variant="accent">Day {st.day_count}</Badge>
                  <Select
                    className="w-28 py-0.5 text-xs font-mono"
                    value={st.status}
                    onChange={(e) =>
                      void handleStoryStatusChange(st.id, e.target.value as StoryArcStatus)
                    }
                  >
                    <option value="developing">developing</option>
                    <option value="ongoing">ongoing</option>
                    <option value="resolved">resolved</option>
                  </Select>
                  <Button size="sm" variant="ghost" onClick={() => void handleDeleteStory(st.id)}>
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
              <p className="text-xs text-secondary">{st.current_summary}</p>
            </div>
          ))}
        </div>
      </Panel>

      {/* Entities & Main Characters */}
      <Panel className="p-5 space-y-5">
        <div className="border-b border-line pb-3">
          <h2 className="font-display text-lg font-bold">Entities ({entities.length})</h2>
        </div>

        <details className="rounded-xl border border-line bg-surface/50">
          <summary className="flex cursor-pointer list-none items-center gap-2 rounded-xl px-4 py-3 text-sm font-semibold text-accent hover:bg-surface [&::-webkit-details-marker]:hidden">
            <Plus aria-hidden="true" className="size-4" />
            New entity
          </summary>
          <form onSubmit={handleCreateEntity} className="space-y-3 border-t border-line p-4">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <div>
                <Label>Name</Label>
                <Input
                  required
                  value={entName}
                  onChange={(e) => setEntName(e.target.value)}
                  placeholder="Name"
                />
              </div>
              <div>
                <Label>X Handle</Label>
                <Input
                  value={entHandle}
                  onChange={(e) => setEntHandle(e.target.value)}
                  placeholder="@handle"
                />
              </div>
              <div>
                <Label>Type</Label>
                <Select
                  value={entType}
                  onChange={(e) => setEntType(e.target.value as EntityType)}
                >
                  {ENTITY_TYPES.map((t) => (
                    <option key={t.value} value={t.value}>
                      {t.label}
                    </option>
                  ))}
                </Select>
              </div>
            </div>
            <div>
              <Label>Short Bio (1 line)</Label>
              <Input
                value={entBio}
                onChange={(e) => setEntBio(e.target.value)}
                placeholder="Neutral 1-line identifier..."
              />
            </div>
            <Button type="submit" size="sm" variant="accent" disabled={busy}>
              Create entity
            </Button>
          </form>
        </details>

        <div className="divide-y divide-line">
          {entities.length === 0 && <p className="py-3 text-sm text-secondary">No entities yet.</p>}
          {entities.map((ent) => (
            <div
              key={ent.id}
              className="flex items-start justify-between gap-3 py-3"
            >
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-display font-bold text-sm text-ink">{ent.name}</span>
                  {ent.x_handle && (
                    <span className="text-xs text-accent">{ent.x_handle}</span>
                  )}
                  <Badge>{ent.entity_type}</Badge>
                </div>
                {ent.short_bio && <p className="text-xs text-secondary mt-1">{ent.short_bio}</p>}
              </div>
              <Button size="sm" variant="ghost" onClick={() => void handleDeleteEntity(ent.id)}>
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            </div>
          ))}
        </div>
      </Panel>
    </div>
  );
}
