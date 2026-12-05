import { useEffect, useState, type FormEvent } from 'react';
import { ExternalLink } from 'lucide-react';
import { api, PUBLIC_SITE_URL, type DailyEditionPayload } from '@/lib/api';
import { Button, Input, Label } from '@/components/ui/primitives';
import { ArticleEditDialog } from './ArticleEditDialog';
import { ArticleSection } from './ArticlePreview';

export function DailyEditionEditor({ date, onNotify }: {
  date: string;
  onNotify: (message: string, tone?: 'ok' | 'err') => void;
}) {
  const [edition, setEdition] = useState<DailyEditionPayload | null>(null);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    api.GET('/admin/editions/{date}', { params: { path: { date } }, signal: controller.signal })
      .then(({ data }) => {
        if (controller.signal.aborted) return;
        if (data) setEdition(data);
        else setFailed(true);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [date]);

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setBusy(true);
    try {
      const { data } = await api.PATCH('/admin/editions/{date}/main-character', {
        params: { path: { date } },
        body: {
          headline_summary: String(form.get('summary')).trim() || null,
          main_character_entity_id: null,
          main_character_event_id: null,
          main_character_blurb: null,
        },
      });
      if (!data) throw new Error('Edition update failed');
      setEdition(data);
      setEditing(false);
      onNotify('Daily edition summary saved.');
    } catch {
      onNotify('Couldn’t save the daily edition summary.', 'err');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4 px-4 py-3 sm:px-6">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-3">
        <h2 className="text-xl font-bold">Daily edition</h2>
        <div className="flex flex-wrap gap-3">
          {edition?.og_image_url && (
            <a href={edition.og_image_url} target="_blank" rel="noreferrer" className="text-xs font-semibold text-accent hover:underline">View share image</a>
          )}
          <a href={`${PUBLIC_SITE_URL}/day/${date}`} target="_blank" rel="noreferrer"
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-accent hover:underline">
            View on site <ExternalLink aria-hidden="true" className="size-3.5" />
          </a>
        </div>
      </header>
      <ArticleSection section="summary" title="Edition summary" onEdit={edition ? () => setEditing(true) : undefined}>
        <p className="text-sm text-secondary">
          {edition ? edition.headline_summary || 'No edition summary.' : failed ? 'Couldn’t load the edition.' : 'Loading edition…'}
        </p>
      </ArticleSection>
      {editing && (
        <ArticleEditDialog title="Edit edition summary" busy={busy} onClose={() => setEditing(false)}>
          <form className="space-y-3" onSubmit={(e) => void save(e)}>
            <Label htmlFor="edition-summary">Edition summary</Label>
            <Input id="edition-summary" name="summary" maxLength={400} defaultValue={edition?.headline_summary ?? ''} />
            <Button type="submit" disabled={busy}>Save summary</Button>
          </form>
        </ArticleEditDialog>
      )}
    </div>
  );
}
