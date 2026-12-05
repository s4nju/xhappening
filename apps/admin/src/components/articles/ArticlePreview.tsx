import type { ReactNode } from 'react';
import { BarChart3, Heart, MessageCircle, Pencil, Repeat2 } from 'lucide-react';
import { articleReadTime, articleStyles } from '../../../../web/src/lib/article-styles';
import { CATEGORY_MAP, formatCompactNumber, formatDisplayDate, formatTimeET, tokenizeTweetText } from '../../../../web/src/lib/constants';
import { PUBLIC_SITE_URL, type EventDetail, type Receipt } from '@/lib/api';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/primitives';

export type ArticleSectionId = 'headline' | 'summary' | 'context' | 'origin' | 'responses' | 'correction' | 'updates' | 'receipts';

export const articleSectionTitles: Record<ArticleSectionId, string> = {
  headline: 'Headline and details',
  summary: 'Quick summary',
  context: 'Previously',
  origin: 'How it started',
  responses: 'Responses',
  correction: 'Correction',
  updates: 'Later updates',
  receipts: 'Key posts',
};

export type PreviewReceipt = Partial<Receipt> & { content_snapshot: string };
type PreviewArticle = Pick<EventDetail, 'headline' | 'edition_date' | 'category' | 'tldr_bullets' | 'origin_summary' | 'discourse_summary'>
  & Partial<Pick<EventDetail, 'background_context' | 'correction_note' | 'corrected_at' | 'published_at' | 'entities' | 'story_arc'>>
  & { receipts: PreviewReceipt[]; updates?: Pick<EventDetail['updates'][number], 'summary' | 'occurred_at'>[] };

const textSections = [
  ['origin', 'origin_summary'],
  ['responses', 'discourse_summary'],
] as const;

const metrics = [
  ['replies', MessageCircle],
  ['reposts', Repeat2],
  ['likes', Heart],
  ['views', BarChart3],
] as const;

function EditButton({ title, onEdit }: { title: string; onEdit?: () => void }) {
  if (!onEdit) return null;
  return (
    <Button type="button" size="sm" variant="ghost" aria-label={`Edit ${title.toLowerCase()}`} onClick={onEdit}>
      <Pencil aria-hidden="true" className="size-3.5" /> Edit
    </Button>
  );
}

export function ArticleSection({ section, title, children, onEdit, className, label = false }: {
  section: ArticleSectionId;
  title?: string;
  children?: ReactNode;
  onEdit?: (section: ArticleSectionId) => void;
  className?: string;
  label?: boolean;
}) {
  const heading = title ?? articleSectionTitles[section];
  return (
    <section className={cn('min-w-0 space-y-2', className)} aria-label={heading}>
      <div className="flex min-h-7 items-center justify-between gap-2">
        <h3 className={label ? articleStyles.sectionLabel : articleStyles.sectionTitle}>{heading}</h3>
        <EditButton title={heading} onEdit={onEdit && (() => onEdit(section))} />
      </div>
      {children}
    </section>
  );
}

function Avatar({ name, src }: { name: string; src?: string | null }) {
  return src ? (
    <img src={src} alt="" loading="lazy" className="size-10 shrink-0 rounded-full object-cover" />
  ) : (
    <span aria-hidden="true" className="grid size-10 shrink-0 place-items-center rounded-full bg-surface-subtle text-sm font-semibold text-secondary">
      {name.trim().slice(0, 1).toUpperCase() || '?'}
    </span>
  );
}

function ReceiptPreview({ receipt }: { receipt: PreviewReceipt }) {
  const name = receipt.author_name || receipt.author_handle || 'Unknown author';
  const handle = receipt.author_handle ? `@${receipt.author_handle.replace(/^@/, '')}` : null;
  return (
    <div className="flex gap-3 border-b border-line py-3.5 last:border-b-0">
      <Avatar name={name} src={receipt.author_avatar_url} />
      <div className="min-w-0 flex-1">
        <div className="mb-1.5 flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-sm text-muted">
          <span className="font-semibold text-ink">{name}</span>
          {handle && <span>{handle}</span>}
          {receipt.posted_at && <time dateTime={receipt.posted_at}>· {formatTimeET(receipt.posted_at)}</time>}
          {receipt.source_url && (
            <a href={receipt.is_deleted && receipt.archive_url ? receipt.archive_url : receipt.source_url}
              target="_blank" rel="noreferrer" className="ml-auto text-xs text-accent hover:underline">
              {receipt.is_deleted ? 'Archived post' : 'Original post'}
            </a>
          )}
        </div>
        <p className={cn(articleStyles.receiptText, 'sm:text-[15.5px]')}>
          {tokenizeTweetText(receipt.content_snapshot).map((token, index) =>
            token.type === 'text' ? token.value : <span key={index} className="text-accent">{token.value}</span>,
          )}
        </p>
        {receipt.quoted_snapshot && (
          <blockquote className="mt-3 rounded-2xl border border-line p-3">
            <p className="mb-1 text-xs font-medium text-muted">{receipt.quoted_handle || '@account'}</p>
            <p className="text-[13.5px] leading-relaxed whitespace-pre-line text-ink/90">{receipt.quoted_snapshot}</p>
          </blockquote>
        )}
        {receipt.media_url && (
          <img src={receipt.media_url} alt={`Media from ${name}`} loading="lazy"
            className="mt-3 max-h-[420px] w-full rounded-xl border border-line bg-surface-subtle object-contain" />
        )}
        <div className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted">
          {metrics.map(([metric, Icon]) => {
            const count = receipt.engagement_snapshot?.[metric];
            return count === undefined ? null : (
              <span key={metric} className="inline-flex items-center gap-1.5" title={`${count} ${metric}`}>
                <Icon aria-hidden="true" className="size-4" /> {formatCompactNumber(count)}
              </span>
            );
          })}
        </div>
      </div>
    </div>
  );
}

export function ArticlePreview({ article, onEdit, updateOnly = false }: {
  article: PreviewArticle;
  onEdit?: (section: ArticleSectionId) => void;
  updateOnly?: boolean;
}) {
  const entities = article.entities ?? [];
  const author = entities.find((entity) => entity.role === 'primary') ?? entities[0];
  const category = CATEGORY_MAP[article.category];
  const updates = article.updates ?? [];
  const canEdit = Boolean(onEdit);
  return (
    <article className="border-y border-line bg-bg">
      <header className="px-4 pt-4 sm:px-6">
        <div className="flex items-start justify-between gap-2">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
            {author && (
              <a href={`${PUBLIC_SITE_URL}/who/${author.slug}`} target="_blank" rel="noreferrer" className="flex items-center gap-2">
                <Avatar name={author.name} src={author.avatar_url} />
                <span><strong className="block text-[15px] text-ink">{author.name}</strong>{author.x_handle}</span>
              </a>
            )}
            <span>{formatDisplayDate(article.edition_date)} · {category?.label ?? article.category}</span>
            {article.published_at && <time dateTime={article.published_at}>{formatTimeET(article.published_at)}</time>}
          </div>
          <div className="flex flex-wrap justify-end gap-1">
            {canEdit && 'correction_note' in article && !article.correction_note && (
              <Button type="button" size="sm" variant="ghost" onClick={() => onEdit?.('correction')}>Add correction</Button>
            )}
            <EditButton title={articleSectionTitles.headline} onEdit={onEdit && (() => onEdit('headline'))} />
          </div>
        </div>
        <h2 className={cn(articleStyles.headline, 'mt-3 [overflow-wrap:anywhere]')}>{article.headline || 'Untitled article'}</h2>
        <div className="mt-4 flex flex-wrap gap-4 border-y border-line py-2 text-xs text-muted sm:text-[13px]">
          {metrics.map(([metric, Icon]) => {
            const total = article.receipts.reduce((sum, receipt) => sum + (receipt.engagement_snapshot?.[metric] ?? 0), 0);
            return total > 0 && (
              <span key={metric} className="inline-flex items-center gap-1.5" title={`${total} ${metric}`}>
                <Icon aria-hidden="true" className="size-4" /> {formatCompactNumber(total)}
              </span>
            );
          })}
          <span>{article.receipts.length} linked {article.receipts.length === 1 ? 'post' : 'posts'}</span>
          {updates.length > 0 && <span>{updates.length} {updates.length === 1 ? 'update' : 'updates'}</span>}
          <span className="ml-auto font-mono">{articleReadTime(article)}</span>
        </div>
        {article.correction_note && (
          <ArticleSection section="correction" label title="Updated" className="mt-2" onEdit={onEdit}>
            <p className="rounded-xl bg-warning/10 px-3 py-2 text-sm whitespace-pre-line">
              {article.corrected_at && <time dateTime={article.corrected_at} className="mr-2 text-xs">{formatTimeET(article.corrected_at)}</time>}
              {article.correction_note}
            </p>
          </ArticleSection>
        )}
        {article.story_arc && (
          <a href={`${PUBLIC_SITE_URL}/story/${article.story_arc.slug}`} target="_blank" rel="noreferrer"
            className="mt-3 flex items-center justify-between gap-2 rounded-xl border border-line px-4 py-2 text-sm font-semibold hover:bg-surface">
            {article.story_arc.title} <span className="shrink-0 text-xs text-accent">Timeline →</span>
          </a>
        )}
      </header>
      {!updateOnly && (
        <div className="space-y-4 px-4 py-4 sm:px-6">
          {(article.tldr_bullets.length > 0 || canEdit) && (
            <ArticleSection section="summary" label onEdit={onEdit}>
              {article.tldr_bullets.length > 0 && (
                <ol className={articleStyles.summary}>
                  {article.tldr_bullets.map((bullet, index) => (
                    <li key={index} className={articleStyles.bullet}>
                      <span aria-hidden="true" className={articleStyles.bulletNumber}>{index + 1}.</span>
                      <span>{bullet}</span>
                    </li>
                  ))}
                </ol>
              )}
            </ArticleSection>
          )}
          {(article.background_context || canEdit) && (
            <ArticleSection section="context" label onEdit={onEdit} className={article.background_context ? articleStyles.context : undefined}>
              {article.background_context && <p className={articleStyles.contextText}>{article.background_context}</p>}
            </ArticleSection>
          )}
          {textSections.map(([section, field]) => (article[field] || canEdit) && (
            <ArticleSection key={section} section={section} onEdit={onEdit}>
              {article[field] && <p className={articleStyles.prose}>{article[field]}</p>}
            </ArticleSection>
          ))}
        </div>
      )}
      {article.updates && (
        <ArticleSection section="updates" onEdit={onEdit} className="border-t border-line px-4 py-3 sm:px-6">
          {updates.length > 0 && (
            <ol className={articleStyles.updates}>
              {updates.map((update, index) => (
                <li key={index} className="relative pl-5">
                  <span className={articleStyles.updateDot} aria-hidden="true" />
                  <time dateTime={update.occurred_at} className="mb-1 block text-xs text-muted">{formatTimeET(update.occurred_at)}</time>
                  <p className={articleStyles.prose}>{update.summary}</p>
                </li>
              ))}
            </ol>
          )}
        </ArticleSection>
      )}
      <ArticleSection section="receipts" title={article.receipts.length === 1 ? 'The post' : `Key posts (${article.receipts.length})`}
        onEdit={!updateOnly && 'correction_note' in article ? onEdit : undefined}
        className="border-t border-line px-4 py-3 sm:px-6">
        {article.receipts.length === 0
          ? <p className="text-sm text-secondary">No posts linked to this story yet.</p>
          : article.receipts.map((receipt, index) => <ReceiptPreview key={receipt.id ?? index} receipt={receipt} />)}
      </ArticleSection>
    </article>
  );
}
