import { useCallback, useEffect, useRef, useState } from 'react';

export const ARTICLE_PAGE_SIZE = 30;

type Page<T> = { items: T[]; nextOffset: number | null };
type FetchPage<T> = (offset: number, signal: AbortSignal) => Promise<Page<T>>;

export function useArticleList<T extends { id: string }>(fetchPage: FetchPage<T>, refreshKey?: string | null) {
  const [items, setItems] = useState<T[]>([]);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [failedOffset, setFailedOffset] = useState<number | null>(null);
  const request = useRef<AbortController | null>(null);

  const load = useCallback(async (offset = 0) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setFailedOffset(null);
    try {
      const page = await fetchPage(offset, controller.signal);
      if (controller.signal.aborted) return;
      setItems((previous) => {
        if (!offset) return page.items;
        const seen = new Set(previous.map((item) => item.id));
        return [...previous, ...page.items.filter((item) => !seen.has(item.id))];
      });
      setNextOffset(page.nextOffset ?? null);
    } catch {
      if (!controller.signal.aborted) setFailedOffset(offset);
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [fetchPage]);

  useEffect(() => {
    setItems([]);
    setNextOffset(null);
    void load();
    return () => request.current?.abort();
  }, [load, refreshKey]);

  return {
    items,
    loading,
    error: failedOffset !== null,
    hasMore: nextOffset !== null,
    loadMore: () => nextOffset !== null && void load(nextOffset),
    retry: () => failedOffset !== null && void load(failedOffset),
    reload: load,
    setItems,
  };
}
