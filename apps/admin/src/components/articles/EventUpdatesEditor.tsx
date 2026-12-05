import { useState, type FormEvent } from 'react';
import { Pencil, Trash2 } from 'lucide-react';
import { api, type EventDetail } from '@/lib/api';
import { formatShortTime } from '@/lib/utils';
import { Button, Label, Textarea } from '@/components/ui/primitives';
import { ArticleEditDialog } from './ArticleEditDialog';

export function EventUpdatesEditor({ event, onNotify, onRefresh, onClose }: {
  event: EventDetail;
  onNotify: (message: string, tone?: 'ok' | 'err') => void;
  onRefresh: () => Promise<void>;
  onClose: () => void;
}) {
  const [summary, setSummary] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!summary.trim()) return;
    setBusy(true);
    try {
      const body = { summary: summary.trim() };
      const { error } = editingId
        ? await api.PATCH('/admin/events/{id}/updates/{updateId}', {
          params: { path: { id: event.id, updateId: editingId } }, body,
        })
        : await api.POST('/admin/events/{id}/updates', { params: { path: { id: event.id } }, body });
      if (error) throw error;
      setEditingId(null);
      setSummary('');
      await onRefresh();
      onNotify(editingId ? 'Update saved.' : 'Update added.');
    } catch {
      onNotify('Couldn’t save the update.', 'err');
    } finally {
      setBusy(false);
    }
  }

  async function remove(updateId: string) {
    setBusy(true);
    try {
      const { error } = await api.DELETE('/admin/events/{id}/updates/{updateId}', {
        params: { path: { id: event.id, updateId } },
      });
      if (error) throw error;
      if (editingId === updateId) {
        setEditingId(null);
        setSummary('');
      }
      await onRefresh();
      onNotify('Update removed.');
    } catch {
      onNotify('Failed to remove update.', 'err');
    } finally {
      setBusy(false);
    }
  }

  return (
    <ArticleEditDialog title="Edit later updates" busy={busy} onClose={onClose}>
      <div className="space-y-3">
        {event.updates.map((update) => (
          <div key={update.id} className="flex justify-between gap-2 border-b border-line pb-2">
            <div>
              <p className="text-xs text-secondary">{formatShortTime(update.occurred_at)}</p>
              <p className="mt-1 text-sm">{update.summary}</p>
            </div>
            <div className="flex shrink-0 gap-1">
              <Button variant="ghost" size="sm" disabled={busy} aria-label={`Edit update from ${formatShortTime(update.occurred_at)}`}
                onClick={() => { setEditingId(update.id); setSummary(update.summary); }}>
                <Pencil aria-hidden="true" className="size-3.5" />
              </Button>
              <Button variant="ghost" size="sm" disabled={busy} aria-label={`Remove update from ${formatShortTime(update.occurred_at)}`}
                onClick={() => void remove(update.id)}>
                <Trash2 aria-hidden="true" className="size-3.5" />
              </Button>
            </div>
          </div>
        ))}
        <form className="space-y-2" onSubmit={(e) => void save(e)}>
          <Label htmlFor="new-update">{editingId ? 'Update text' : 'New update'}</Label>
          <Textarea id="new-update" rows={3} required minLength={5} maxLength={1500} value={summary} onChange={(e) => setSummary(e.target.value)} />
          <div className="flex gap-2">
            <Button type="submit" disabled={busy || summary.trim().length < 5}>{editingId ? 'Save update' : 'Add update'}</Button>
            {editingId && <Button type="button" variant="ghost" disabled={busy} onClick={() => { setEditingId(null); setSummary(''); }}>Cancel</Button>}
          </div>
        </form>
      </div>
    </ArticleEditDialog>
  );
}
