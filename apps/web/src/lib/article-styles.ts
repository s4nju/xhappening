export const articleStyles = {
  posterFrame: 'w-fit max-w-full overflow-hidden rounded-2xl border border-line bg-bg',
  posterImage: 'block h-auto w-auto min-h-24 max-w-full object-cover',
  // Matches the desktop lg:col-span-8 column inside BaseLayout's max-w-5xl (64rem)
  // minus sm:px-6 (3rem) with lg:gap-8 (2rem): (2 * 61rem - 2rem) / 3 = 40rem (640px).
  columnMaxWidth: 'max-w-[40rem]',
  headline: 'font-display text-[26px] font-bold leading-[1.18] tracking-[-0.025em] text-ink sm:text-[32px]',
  sectionTitle: 'font-display text-lg font-bold leading-snug text-ink sm:text-[21px]',
  sectionLabel: 'font-mono text-xs font-semibold uppercase tracking-wider text-muted',
  prose: 'text-[15px] leading-[1.65] whitespace-pre-line text-ink/90 sm:text-[16px]',
  context: 'rounded-xl border border-line bg-surface-subtle/40 px-4 py-3.5',
  contextText: 'text-[14px] leading-[1.6] whitespace-pre-line text-ink/90 sm:text-[15px]',
  summary: 'space-y-3 border-l-2 border-accent/80 pl-4',
  bullet: 'flex items-start gap-2.5 text-[15px] leading-[1.6] text-ink sm:text-[16px]',
  bulletNumber: 'mt-0.5 shrink-0 font-mono text-sm text-muted select-none',
  updates: 'relative ml-1.5 space-y-5 border-l-2 border-line',
  updateDot: 'absolute top-1.5 -left-[6px] h-2.5 w-2.5 rounded-full border-2 border-bg bg-accent',
  receiptText: 'text-[15px] leading-[1.5] whitespace-pre-line break-words text-ink',
} as const;

export function articleReadTime(article: {
  headline: string;
  tldr_bullets: string[];
  origin_summary: string;
  discourse_summary: string;
  receipts: { content_snapshot: string }[];
}) {
  const words = [
    article.headline,
    ...article.tldr_bullets,
    article.origin_summary,
    article.discourse_summary,
    ...article.receipts.map((receipt) => receipt.content_snapshot),
  ].join(' ').trim().split(/\s+/).length;
  const seconds = Math.max(25, Math.round(words / 3.8));
  return seconds < 60 ? `${seconds}s read` : `${Math.max(1, Math.round(seconds / 60))} min read`;
}
