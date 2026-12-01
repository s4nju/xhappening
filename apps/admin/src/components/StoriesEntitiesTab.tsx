import { useState, type FormEvent } from 'react';
import { Trash2 } from 'lucide-react';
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
        <div className="border-b border-[#26262C] pb-3">
          <div className="wire-mono text-[10px] text-[#FF3B1D] uppercase">MULTI-DAY SAGAS</div>
          <h2 className="font-display text-lg font-bold">Story Arcs ({stories.length})</h2>
        </div>

        <form onSubmit={handleCreateStory} className="space-y-3 border border-[#26262C] bg-[#0A0A0B] p-4 rounded-[2px]">
          <div className="wire-mono text-[10px] text-[#9CA3AF] uppercase">+ NEW STORY ARC</div>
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
            CREATE STORY ARC
          </Button>
        </form>

        <div className="space-y-2.5">
          {stories.map((st) => (
            <div
              key={st.id}
              className="border border-[#26262C] bg-[#0A0A0B] p-3.5 rounded-[2px] space-y-2"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="font-display font-bold text-sm text-[#F4F4F5]">{st.title}</div>
                <div className="flex items-center gap-1.5">
                  <Badge variant="lime">DAY {st.day_count}</Badge>
                  <Select
                    className="w-28 py-0.5 text-xs wire-mono"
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
              <p className="text-xs text-[#A1A1AA]">{st.current_summary}</p>
            </div>
          ))}
        </div>
      </Panel>

      {/* Entities & Main Characters */}
      <Panel className="p-5 space-y-5">
        <div className="border-b border-[#26262C] pb-3">
          <div className="wire-mono text-[10px] text-[#D9FF00] uppercase">PEOPLE · BRANDS · GROUPS · MEMES</div>
          <h2 className="font-display text-lg font-bold">Entities ({entities.length})</h2>
        </div>

        <form onSubmit={handleCreateEntity} className="space-y-3 border border-[#26262C] bg-[#0A0A0B] p-4 rounded-[2px]">
          <div className="wire-mono text-[10px] text-[#9CA3AF] uppercase">+ NEW ENTITY</div>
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
          <Button type="submit" size="sm" variant="lime" disabled={busy}>
            CREATE ENTITY
          </Button>
        </form>

        <div className="space-y-2 max-h-[60vh] overflow-y-auto">
          {entities.map((ent) => (
            <div
              key={ent.id}
              className="border border-[#26262C] bg-[#0A0A0B] p-3 rounded-[2px] flex items-start justify-between gap-3"
            >
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-display font-bold text-sm text-[#F4F4F5]">{ent.name}</span>
                  {ent.x_handle && (
                    <span className="wire-mono text-xs text-[#D9FF00]">{ent.x_handle}</span>
                  )}
                  <Badge>{ent.entity_type}</Badge>
                  {ent.main_character_count > 0 && (
                    <Badge variant="primary">★ {ent.main_character_count}× MC</Badge>
                  )}
                </div>
                {ent.short_bio && <p className="text-xs text-[#9CA3AF] mt-1">{ent.short_bio}</p>}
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
