import { useState, type ChangeEvent, type FormEvent } from 'react';
import { Pencil, Trash2, Upload } from 'lucide-react';
import { api, uploadReceiptImageFile, type EventDetail } from '@/lib/api';
import { Badge, Button, Input, Label, Textarea } from '@/components/ui/primitives';
import { ArticleEditDialog } from './ArticleEditDialog';

export function EventReceiptsEditor({ event, onNotify, onRefresh, onClose }: {
  event: EventDetail;
  onNotify: (message: string, tone?: 'ok' | 'err') => void;
  onRefresh: () => Promise<void>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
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

  async function handleUploadImage(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = '';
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
    } catch {
      onNotify('Unable to hydrate post from URL.', 'err');
    } finally {
      setHydratingUrl(false);
    }
  }

  async function handleAddReceipt(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const { error } = await api.POST('/admin/events/{id}/receipts', {
        params: { path: { id: event.id } },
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
        await onRefresh();
      }
    } catch {
      onNotify('Failed to attach receipt.', 'err');
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleReceiptDeleted(receiptId: string, isDeleted: boolean) {
    setBusy(true);
    try {
      const { error } = await api.PATCH('/admin/events/{id}/receipts/{receiptId}', {
        params: { path: { id: event.id, receiptId } },
        body: { is_deleted: !isDeleted },
      });
      if (error) throw error;
      await onRefresh();
      onNotify(isDeleted ? 'Receipt marked live.' : 'Receipt marked deleted.');
    } catch {
      onNotify('Failed to update receipt.', 'err');
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteReceipt(receiptId: string) {
    setBusy(true);
    try {
      const { error } = await api.DELETE('/admin/events/{id}/receipts/{receiptId}', {
        params: { path: { id: event.id, receiptId } },
      });
      if (error) throw error;
      await onRefresh();
      onNotify('Receipt removed.');
    } catch {
      onNotify('Failed to remove receipt.', 'err');
    } finally {
      setBusy(false);
    }
  }

  async function handleEditReceipt(e: FormEvent<HTMLFormElement>, receiptId: string) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setBusy(true);
    try {
      const { error } = await api.PATCH('/admin/events/{id}/receipts/{receiptId}', {
        params: { path: { id: event.id, receiptId } },
        body: {
          content_snapshot: String(form.get('content_snapshot')).trim(),
          quoted_handle: String(form.get('quoted_handle')).trim() || null,
          quoted_snapshot: String(form.get('quoted_snapshot')).trim() || null,
          archive_url: String(form.get('archive_url')).trim() || null,
        },
      });
      if (error) throw error;
      setEditingId(null);
      await onRefresh();
      onNotify('Post saved.');
    } catch {
      onNotify('Couldn’t save the post.', 'err');
    } finally {
      setBusy(false);
    }
  }

  return (
    <ArticleEditDialog title="Edit key posts" busy={busy || uploading || hydratingUrl} onClose={onClose}>
      <div className="space-y-3">
        {event.receipts.map((receipt) => (
          <div key={receipt.id} className="space-y-1 border-b border-line pb-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold">
                {receipt.author_handle}
                <Badge variant={receipt.is_deleted ? 'warn' : 'success'}>{receipt.is_deleted ? 'Archived' : 'Live'}</Badge>
              </div>
              <div className="flex items-center gap-1">
                <Button type="button" size="sm" variant="ghost" disabled={busy} aria-label={`Edit post by ${receipt.author_handle}`}
                  onClick={() => setEditingId(receipt.id)}>
                  <Pencil aria-hidden="true" className="size-3.5" />
                </Button>
                <Button type="button" size="sm" variant="outline" disabled={busy}
                  onClick={() => void handleToggleReceiptDeleted(receipt.id, receipt.is_deleted)}>
                  {receipt.is_deleted ? 'Mark live' : 'Mark deleted'}
                </Button>
                <Button type="button" size="sm" variant="ghost" disabled={busy} aria-label={`Remove post by ${receipt.author_handle}`}
                  onClick={() => void handleDeleteReceipt(receipt.id)}>
                  <Trash2 aria-hidden="true" className="size-3.5" />
                </Button>
              </div>
            </div>
            {editingId === receipt.id ? (
              <form className="space-y-2" onSubmit={(e) => void handleEditReceipt(e, receipt.id)}>
                <Label htmlFor="edit-post-text">Post text</Label>
                <Textarea id="edit-post-text" name="content_snapshot" rows={3} required maxLength={5000} defaultValue={receipt.content_snapshot} />
                <Label htmlFor="edit-quoted-handle">Quoted handle</Label>
                <Input id="edit-quoted-handle" name="quoted_handle" maxLength={120} defaultValue={receipt.quoted_handle ?? ''} />
                <Label htmlFor="edit-quoted-text">Quoted post text</Label>
                <Textarea id="edit-quoted-text" name="quoted_snapshot" rows={2} maxLength={3000} defaultValue={receipt.quoted_snapshot ?? ''} />
                <Label htmlFor="edit-post-archive">Archive URL</Label>
                <Input id="edit-post-archive" name="archive_url" type="url" defaultValue={receipt.archive_url ?? ''} />
                <div className="flex gap-2">
                  <Button type="submit" size="sm" disabled={busy}>Save post</Button>
                  <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setEditingId(null)}>Cancel</Button>
                </div>
              </form>
            ) : <p className="text-sm whitespace-pre-line text-secondary">{receipt.content_snapshot}</p>}
          </div>
        ))}
        <form
          onSubmit={handleAddReceipt}
          className="border border-line bg-bg p-4 rounded-xl space-y-3"
        >
          <div className="text-xs text-secondary">
            New receipt
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <Label htmlFor="recHandle">Author Handle</Label>
              <Input
                required
                id="recHandle"
                value={recHandle}
                onChange={(e) => setRecHandle(e.target.value)}
                placeholder="@handle"
              />
            </div>
            <div>
              <Label htmlFor="recName">Author Display Name</Label>
              <Input
                required
                id="recName"
                value={recName}
                onChange={(e) => setRecName(e.target.value)}
                placeholder="Display Name"
              />
            </div>
          </div>

          <div>
            <Label htmlFor="recContent">Persisted Tweet / Post Text Snapshot</Label>
            <Textarea
              required
              rows={3}
              id="recContent"
              value={recContent}
              onChange={(e) => setRecContent(e.target.value)}
              placeholder="Exact persisted text of the post..."
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <Label htmlFor="recSourceUrl">Source URL</Label>
              <div className="flex items-center gap-2">
                <Input
                  required
                  type="url"
                  id="recSourceUrl"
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
              <Label htmlFor="recArchiveUrl">Wayback Machine Archive URL (Optional)</Label>
              <Input
                type="url"
                id="recArchiveUrl"
                value={recArchiveUrl}
                onChange={(e) => setRecArchiveUrl(e.target.value)}
                placeholder="https://web.archive.org/web/..."
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <Label htmlFor="recQuotedHandle">Quoted Handle (Optional)</Label>
              <Input
                id="recQuotedHandle"
                value={recQuotedHandle}
                onChange={(e) => setRecQuotedHandle(e.target.value)}
                placeholder="@quoted_handle"
              />
            </div>
            <div>
              <Label htmlFor="recQuotedSnapshot">Quoted Post Text (Optional)</Label>
              <Input
                id="recQuotedSnapshot"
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

            <Button type="submit" size="sm" variant="accent" disabled={busy || uploading || hydratingUrl}>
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
    </ArticleEditDialog>
  );
}
