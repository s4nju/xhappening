import { useId, useRef, useState, type ChangeEvent, type ClipboardEvent, type DragEvent } from 'react';
import { ImagePlus, Loader2, Trash2, Upload } from 'lucide-react';
import { articleStyles } from '../../../../web/src/lib/article-styles';
import { uploadPosterImageFile } from '@/lib/api';
import { cn } from '@/lib/utils';
import { Button, Label } from '@/components/ui/primitives';

const ACCEPTED_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;

export function PosterField({
  label = 'Article poster',
  posterUrl,
  posterR2Key,
  disabled = false,
  onChange,
  onUploadingChange,
  onNotify,
}: {
  label?: string;
  posterUrl: string | null;
  posterR2Key: string | null;
  disabled?: boolean;
  onChange: (next: { r2Key: string | null; url: string | null }) => void;
  onUploadingChange?: (uploading: boolean) => void;
  onNotify?: (message: string, tone?: 'ok' | 'err') => void;
}) {
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  async function processFile(file: File) {
    if (!ACCEPTED_MIME_TYPES.has(file.type)) {
      const msg = 'Use a PNG, JPG, WebP, or GIF image.';
      setErrorMsg(msg);
      onNotify?.(msg, 'err');
      return;
    }
    if (file.size === 0 || file.size > MAX_UPLOAD_BYTES) {
      const msg = 'Poster image must be 8 MB or smaller.';
      setErrorMsg(msg);
      onNotify?.(msg, 'err');
      return;
    }

    setErrorMsg(null);
    setUploading(true);
    onUploadingChange?.(true);
    try {
      const res = await uploadPosterImageFile(file);
      onChange({ r2Key: res.r2_key, url: res.url });
      onNotify?.('Poster uploaded.');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Poster upload failed.';
      setErrorMsg(msg);
      onNotify?.(msg, 'err');
    } finally {
      setUploading(false);
      onUploadingChange?.(false);
    }
  }

  function handleInputChange(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) void processFile(file);
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragging(false);
    if (disabled || uploading) return;
    const file = e.dataTransfer.files?.[0];
    if (file) void processFile(file);
  }

  function handlePaste(e: ClipboardEvent<HTMLDivElement>) {
    if (disabled || uploading) return;
    const items = Array.from(e.clipboardData?.items ?? []);
    const imageItem = items.find((item) => item.kind === 'file' && item.type.startsWith('image/'));
    const file = imageItem?.getAsFile();
    if (file) {
      e.preventDefault();
      void processFile(file);
    }
  }

  const isBusy = disabled || uploading;

  return (
    <div
      className="space-y-2"
      onPaste={handlePaste}
      onDragOver={(e) => {
        e.preventDefault();
        if (!isBusy) setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={handleDrop}
    >
      <div className="flex items-center justify-between gap-2">
        <Label htmlFor={inputId} className="mb-0">{label}</Label>
        <span className="text-xs text-muted">Shown above attached tweet (PNG, JPG, WebP, GIF · max 8 MB)</span>
      </div>

      <input
        ref={inputRef}
        id={inputId}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        disabled={isBusy}
        onChange={handleInputChange}
        className="sr-only"
      />

      {posterUrl ? (
        <div
          className={cn(
            'space-y-2.5 rounded-2xl border p-3 transition-colors',
            dragging ? 'border-accent bg-accent/5' : 'border-line bg-bg',
          )}
        >
          <div className={articleStyles.posterFrame}>
            <img
              src={posterUrl}
              alt="Article poster preview"
              className={cn(articleStyles.posterImage, 'max-h-[360px]')}
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="truncate text-xs text-secondary">{posterR2Key ?? 'Attached poster'}</span>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={isBusy}
                onClick={() => inputRef.current?.click()}
              >
                {uploading ? (
                  <Loader2 aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />
                ) : (
                  <Upload aria-hidden="true" className="size-3.5" />
                )}
                {uploading ? 'Uploading…' : 'Replace'}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={isBusy}
                onClick={() => onChange({ r2Key: null, url: null })}
                className="text-danger hover:text-danger"
              >
                <Trash2 aria-hidden="true" className="size-3.5" />
                Remove
              </Button>
            </div>
          </div>
        </div>
      ) : (
        <button
          type="button"
          disabled={isBusy}
          onClick={() => inputRef.current?.click()}
          className={cn(
            'flex w-full cursor-pointer flex-col items-center justify-center gap-2 rounded-2xl border border-dashed px-4 py-6 text-center transition-colors disabled:cursor-not-allowed disabled:opacity-50',
            dragging
              ? 'border-accent bg-accent/10 text-accent'
              : 'border-line bg-bg text-secondary hover:border-accent hover:text-ink',
          )}
        >
          {uploading ? (
            <Loader2 aria-hidden="true" className="size-6 text-accent motion-safe:animate-spin" />
          ) : (
            <ImagePlus aria-hidden="true" className="size-6 text-accent" />
          )}
          <div className="space-y-0.5">
            <p className="text-sm font-medium text-ink">
              {uploading ? 'Uploading poster…' : 'Click to upload or drop a poster image'}
            </p>
            <p className="text-xs text-muted">You can also paste an image from your clipboard</p>
          </div>
        </button>
      )}

      {errorMsg && (
        <p role="alert" className="text-xs text-danger">{errorMsg}</p>
      )}
    </div>
  );
}
