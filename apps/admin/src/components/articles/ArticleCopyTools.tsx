import { useEffect, useId, useRef, useState } from 'react';
import { Check, ChevronDown, Copy } from 'lucide-react';
import { PUBLIC_SITE_URL } from '@/lib/api';
import { Button } from '@/components/ui/primitives';
import { announcementTweet, articleInfo, type PreviewArticle } from './articleCopy';

function CopySection({ title, label, text, rows, note }: {
  title: string;
  label: string;
  text: string;
  rows: number;
  note?: string;
}) {
  const id = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [status, setStatus] = useState<'idle' | 'copied' | 'manual'>('idle');

  useEffect(() => {
    if (status === 'manual') field.current?.select();
    if (status !== 'copied') return;
    const timeout = window.setTimeout(() => setStatus('idle'), 2000);
    return () => window.clearTimeout(timeout);
  }, [status]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setStatus('copied');
    } catch {
      if (expanded) field.current?.select();
      setExpanded(true);
      setStatus('manual');
    }
  }

  return (
    <section aria-label={title} className="border-b border-line py-1.5">
      <div className="flex items-center justify-between gap-2">
        <button type="button" className="group flex flex-1 cursor-pointer items-center gap-2 py-1.5 text-left text-sm font-semibold"
          aria-expanded={expanded} aria-controls={id} onClick={() => { setStatus('idle'); setExpanded(!expanded); }}>
          <ChevronDown aria-hidden="true" className="size-4 shrink-0 -rotate-90 text-secondary group-aria-expanded:rotate-0" />
          {title}
        </button>
        <Button type="button" variant="outline" size="sm" onClick={() => void copy()}>
          {status === 'copied' ? <Check aria-hidden="true" className="size-3.5 text-success" /> : <Copy aria-hidden="true" className="size-3.5" />}
          <span aria-live="polite">{status === 'copied' ? 'Copied' : label}</span>
        </Button>
      </div>
      <div id={id} hidden={!expanded} className="space-y-1.5 py-2">
        <textarea ref={field} aria-label={title} readOnly value={text} rows={rows}
          className="block w-full rounded-lg border border-line bg-surface/50 px-3 py-2 text-sm leading-relaxed" />
        {note && <p className="text-xs text-secondary">{note}</p>}
        {status === 'manual' && <p role="alert" className="text-xs text-warning">Clipboard unavailable. Copy the selected text manually.</p>}
      </div>
    </section>
  );
}

export function ArticleCopyTools({ article }: { article: PreviewArticle }) {
  return (
    <>
      <CopySection title="Announcement tweet" label="Copy tweet" rows={8} text={announcementTweet(article, PUBLIC_SITE_URL)}
        note={article.editorial_state === 'published' ? undefined : 'After publishing, copy the tweet from Events & editions to include the article link.'} />
      <CopySection title="Article info for image" label="Copy info" rows={8} text={articleInfo(article, PUBLIC_SITE_URL)} />
    </>
  );
}
