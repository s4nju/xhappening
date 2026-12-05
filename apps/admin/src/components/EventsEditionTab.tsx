import { useCallback, useState } from 'react';
import { Plus } from 'lucide-react';
import { api, type EntitySummary, type EventListItem, type StoryArcSummary } from '@/lib/api';
import { todayET } from '@/lib/utils';
import { Badge, Button, Input } from '@/components/ui/primitives';
import { ArticleListFooter, ArticleListRow, ArticleWorkspace } from './articles/ArticleWorkspace';
import { DailyEditionEditor } from './articles/DailyEditionEditor';
import { EventArticleEditor, NewEventForm } from './articles/EventArticleEditor';
import { ARTICLE_PAGE_SIZE, useArticleList } from './articles/useArticleList';

export function EventsEditionTab({ stories, entities, onNotify, onRefreshParent }: {
  stories: StoryArcSummary[];
  entities: EntitySummary[];
  onNotify: (msg: string, tone?: 'ok' | 'err') => void;
  onRefreshParent: () => void;
}) {
  const [dateFilter, setDateFilter] = useState('');
  const [selection, setSelection] = useState<string | null>(null);
  const fetchPage = useCallback(async (offset: number, signal: AbortSignal) => {
    const { data } = await api.GET('/admin/events', {
      params: { query: { edition_date: dateFilter || undefined, limit: ARTICLE_PAGE_SIZE, offset } },
      signal,
    });
    if (!data) throw new Error('Could not load events');
    return { items: data.events, nextOffset: data.next_offset };
  }, [dateFilter]);
  const list = useArticleList(fetchPage);
  const eventId = selection ?? list.items[0]?.id ?? null;
  const today = todayET();
  const editionDate = dateFilter || today;
  const { setItems } = list;

  const onArticleChanged = useCallback((article: EventListItem) => {
    setItems((current) => {
      if (dateFilter && article.edition_date !== dateFilter) return current.filter((item) => item.id !== article.id);
      const articles = current.some((item) => item.id === article.id)
        ? current.map((item) => item.id === article.id ? article : item)
        : [article, ...current];
      return articles.sort((a, b) => b.edition_date.localeCompare(a.edition_date));
    });
    onRefreshParent();
  }, [dateFilter, setItems, onRefreshParent]);

  function changeDate(date: string) {
    setDateFilter(date);
    if (selection !== 'edition' && selection !== 'new') setSelection(null);
  }

  function onCreated(article: EventListItem) {
    onArticleChanged(article);
    if (dateFilter && dateFilter !== article.edition_date) setDateFilter('');
    setSelection((current) => current === 'new' ? article.id : current);
  }

  return (
    <ArticleWorkspace title="Articles" detailKey={eventId}
      controls={<Button size="sm" variant="accent" onClick={() => setSelection('new')}><Plus aria-hidden="true" className="size-3.5" /> New article</Button>}
      list={(
        <>
          <div className="sticky top-0 z-10 flex items-center gap-1.5 border-b border-line bg-surface px-2.5 py-2">
            <Input aria-label="Filter articles by edition date" type="date" value={dateFilter} onChange={(e) => changeDate(e.target.value)}
              className="h-8 w-full px-2 py-1 text-xs" />
            {dateFilter && <Button size="sm" variant="ghost" onClick={() => changeDate('')}>Clear</Button>}
            <Button size="sm" variant={eventId === 'edition' ? 'accent' : 'ghost'} onClick={() => setSelection('edition')}>Daily edition</Button>
          </div>
          {list.items.map((article) => (
            <ArticleListRow key={article.id} headline={article.headline}
              meta={article.edition_date} selected={eventId === article.id} onSelect={() => setSelection(article.id)}
              badge={<Badge variant={article.editorial_state === 'published' ? 'success' : 'default'} className="capitalize">{article.editorial_state}</Badge>} />
          ))}
          <ArticleListFooter {...list} empty={list.items.length === 0}
            onRetry={list.retry} onLoadMore={list.loadMore} />
        </>
      )}>
      {eventId === 'edition' ? <DailyEditionEditor key={editionDate} date={editionDate} onNotify={onNotify} />
        : eventId === 'new' ? <NewEventForm key={editionDate} date={editionDate} stories={stories} entities={entities} onNotify={onNotify} onCreated={onCreated} />
        : eventId ? <EventArticleEditor key={eventId} id={eventId} stories={stories} entities={entities} onNotify={onNotify} onChanged={onArticleChanged} />
        : <p className="p-4 text-sm text-secondary">{list.loading ? 'Loading articles…' : 'Select or create an article.'}</p>}
    </ArticleWorkspace>
  );
}
