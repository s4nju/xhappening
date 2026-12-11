import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { articleStyles } from '../../../../web/src/lib/article-styles';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/primitives';

export function ArticleWorkspace({
  title, controls, list, detailKey, children,
}: {
  title: string;
  controls: ReactNode;
  list: ReactNode;
  detailKey: string | null;
  children: ReactNode;
}) {
  const readingPane = useRef<HTMLElement>(null);
  const listId = useId();
  const [expanded, setExpanded] = useState(true);

  useEffect(() => {
    readingPane.current?.scrollTo({ top: 0 });
  }, [detailKey]);

  return (
    <div className="grid min-h-full min-w-0 content-start lg:h-full lg:min-h-0 lg:grid-cols-[19rem_minmax(0,1fr)] lg:content-stretch">
      <aside aria-label={title} className="flex min-h-0 flex-col border-b border-line bg-surface/35 lg:border-r lg:border-b-0">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-3 py-2.5">
          <h2 className="hidden text-sm font-bold lg:block">{title}</h2>
          <button type="button" aria-expanded={expanded} aria-controls={listId} onClick={() => setExpanded(!expanded)}
            className="flex cursor-pointer items-center gap-1.5 text-left font-display text-sm font-bold lg:hidden">
            {title}
            <ChevronDown aria-hidden="true" className={cn('size-4 text-secondary', !expanded && '-rotate-90')} />
          </button>
          {controls}
        </div>
        <div id={listId} className={cn(
          'max-h-[26dvh] min-h-0 overflow-y-auto overscroll-contain lg:block lg:max-h-none lg:flex-1',
          !expanded && 'hidden',
        )}>
          {list}
        </div>
      </aside>
      <section ref={readingPane} aria-label="Article workspace" className="min-w-0 lg:overflow-y-auto">
        <div className={cn('min-h-full w-full md:border-r md:border-line', articleStyles.columnMaxWidth)}>
          {children}
        </div>
      </section>
    </div>
  );
}

export function ArticleListRow({ headline, meta, badge, selected, onSelect }: {
  headline: string;
  meta: string;
  badge?: ReactNode;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      aria-current={selected || undefined}
      onClick={onSelect}
      className={cn(
        'block w-full cursor-pointer border-b border-line/65 border-l-2 px-3 py-2.5 text-left focus-visible:-outline-offset-2',
        selected ? 'border-l-accent bg-accent/10' : 'border-l-transparent hover:bg-surface',
      )}
    >
      <span className="block font-display text-sm leading-snug font-semibold [overflow-wrap:anywhere]">{headline}</span>
      <span className="mt-1 flex items-center justify-between gap-2 text-xs text-secondary">
        <span>{meta}</span>
        {badge}
      </span>
    </button>
  );
}

export function ArticleListFooter({ loading, error, empty, hasMore, onRetry, onLoadMore }: {
  loading: boolean;
  error: boolean;
  empty: boolean;
  hasMore: boolean;
  onRetry: () => void;
  onLoadMore: () => void;
}) {
  if (error) {
    return (
      <div className="flex items-center justify-between gap-2 p-3 text-xs text-danger" role="alert">
        Couldn’t load articles.
        <Button size="sm" variant="outline" onClick={onRetry}>Retry</Button>
      </div>
    );
  }
  if (loading || empty) {
    return <p role="status" className="p-3 text-xs text-secondary">{loading ? 'Loading articles…' : 'No articles found.'}</p>;
  }
  return hasMore ? (
    <Button size="sm" variant="ghost" className="m-2" onClick={onLoadMore}>Load older articles</Button>
  ) : null;
}
