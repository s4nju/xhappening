import type { EventDetail, Receipt } from '@/lib/api';
import { CATEGORY_MAP } from '../../../../web/src/lib/constants.ts';

export type PreviewReceipt = Partial<Receipt> & { content_snapshot: string };
export type PreviewArticle = Pick<EventDetail, 'headline' | 'edition_date' | 'category' | 'tldr_bullets' | 'origin_summary' | 'discourse_summary'>
  & Partial<Pick<EventDetail, 'background_context' | 'poster_url' | 'correction_note' | 'corrected_at' | 'published_at' | 'story_arc'
    | 'slug' | 'editorial_state' | 'announcement_tweet'>>
  & {
    verification_status?: string | null;
    entities?: (Partial<EventDetail['entities'][number]> & { name: string })[];
    receipts: PreviewReceipt[];
    updates?: Pick<EventDetail['updates'][number], 'summary' | 'occurred_at'>[];
    sources?: { title: string; url: string }[];
  };

function articleUrl(article: PreviewArticle, site: string) {
  return article.editorial_state === 'published' && article.slug ? `${site}/event/${article.slug}` : '';
}

// Leave room for " 👇", a newline and the shortened article link, even in drafts.
// Counting non-ASCII conservatively keeps wide characters within the limit.
function fitsTweet(text: string) {
  return text.replace(/\P{ASCII}/gu, 'xx').length <= 280 - 3 - 1 - 23;
}

const topicEmoji: Record<PreviewArticle['category'], string> = {
  news_politics: '📰',
  tech_ai: '💻',
  creators_drama: '🎤',
  pop_culture: '🎬',
  business_crypto: '📊',
  sports: '🏟️',
  memes_viral: '👀',
};

function teaser(article: PreviewArticle) {
  if (article.verification_status === 'debunked') return 'How the claim fell apart';
  if (article.verification_status === 'unverified_rumor') return 'What’s actually confirmed?';
  if (article.updates?.length) return 'How it unfolded, step by step';
  if (article.receipts.length > 1) return 'See the posts side by side';
  if (article.receipts.length === 1) return 'Read the original post';
  return 'Inside the story';
}

export function announcementTweet(article: PreviewArticle, site: string) {
  const url = articleUrl(article, site);
  const emoji = topicEmoji[article.category] ?? '🔎';
  const lead = (text: string) => /\p{Extended_Pictographic}/u.test(text) ? text : `${emoji} ${text}`;
  const closing = teaser(article);
  const generated = article.announcement_tweet?.trim().replace(/\s*👇\s*$/u, '').replace(/^On XHappening today — /, '');
  const choices: string[] = [];

  if (generated) {
    // Older announcements were a single paragraph. Separate the hook without
    // breaking abbreviations, decimal numbers or quoted sentences.
    let blocks = generated.split(/\s*\n+\s*/);
    if (blocks.length === 1) {
      const sentences = Array.from(new Intl.Segmenter('en', { granularity: 'sentence' }).segment(generated));
      blocks = [sentences[0].segment.trim(), generated.slice(sentences[0].segment.length).trim()].filter(Boolean);
    }
    const post = lead(blocks.join('\n\n'));
    if (blocks.length < 3 && !post.endsWith('?')) choices.push(`${post}\n\n${closing}`);
    choices.push(post);
  }

  // Edited and pre-feature articles still have an editorial hook and stakes.
  const headline = article.headline.trim();
  const hook = lead(headline);
  const bullets = article.tldr_bullets.map(b => b.trim()).filter(Boolean);
  const detail = [bullets[1], ...bullets].find(b => b && b.toLowerCase() !== headline.toLowerCase()
    && fitsTweet(`${hook}\n\n${b}`));
  if (detail) choices.push(`${hook}\n\n${detail}\n\n${closing}`, `${hook}\n\n${detail}`);
  choices.push(`${hook}\n\n${closing}`, hook);

  const body = choices.find(fitsTweet) ?? `${Array.from(hook).slice(0, 125).join('')}…`;
  return url ? `${body} 👇\n${url}` : body;
}

function byline(name?: string, handle?: string | null) {
  return [name, handle && `@${handle.replace(/^@/, '')}`].filter(Boolean).join(' ');
}

export function articleInfo(article: PreviewArticle, site: string) {
  const url = articleUrl(article, site);
  const bullets = article.tldr_bullets.map(b => b.trim()).filter(Boolean);
  const subjects = article.entities?.map(e => byline(e.name, e.x_handle)).join(', ');
  const updates = article.updates?.filter(u => u.summary.trim()).map(u => `${u.occurred_at} — ${u.summary.trim()}`);
  const posts = article.receipts.map(post => [
    [byline(post.author_name, post.author_handle), post.posted_at, post.is_deleted && 'Deleted'].filter(Boolean).join(' · '),
    post.content_snapshot.trim(),
    post.quoted_snapshot && `Quoted post ${post.quoted_handle ?? ''}\n${post.quoted_snapshot}`,
    post.source_url,
    post.archive_url,
    post.media_url,
  ].filter(Boolean).join('\n'));
  const sources = article.sources?.filter(source => !article.receipts.some(post => post.source_url === source.url));

  return [
    [
      `XHappening | ${CATEGORY_MAP[article.category]?.label ?? article.category}`,
      `Headline: ${article.headline.trim()}`,
      `Edition: ${article.edition_date}`,
      article.published_at && `Published: ${article.published_at}`,
      url,
      article.verification_status && `Verification: ${article.verification_status.replaceAll('_', ' ')}`,
      article.story_arc && `Story: ${article.story_arc.title}`,
      subjects && `Subjects: ${subjects}`,
    ].filter(Boolean).join('\n'),
    article.correction_note?.trim() && `Correction${article.corrected_at ? ' · ' + article.corrected_at : ''}\n${article.correction_note.trim()}`,
    bullets.length && `Quick summary\n${bullets.map(b => '- ' + b).join('\n')}`,
    article.background_context?.trim() && `Previously\n${article.background_context.trim()}`,
    article.origin_summary.trim() && `How it started\n${article.origin_summary.trim()}`,
    article.discourse_summary.trim() && `Responses\n${article.discourse_summary.trim()}`,
    updates?.length && `Later updates\n${updates.join('\n')}`,
    posts.length && `Key posts\n${posts.join('\n\n')}`,
    sources?.length && `Sources\n${sources.map(s => s.title + '\n' + s.url).join('\n\n')}`,
  ].filter(Boolean).join('\n\n');
}
