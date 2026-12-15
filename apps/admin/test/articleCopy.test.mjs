import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { announcementTweet, articleInfo } from '../src/components/articles/articleCopy.ts';

const site = 'https://xhappening.com';
const article = {
  headline: 'City considers more late-night trains',
  edition_date: '2026-12-12',
  category: 'news_politics',
  announcement_tweet: '🚆 Miss the last train? You could soon have six more chances to get home.\n\nThe city votes Monday.\n\nWhich routes could get later service?',
  tldr_bullets: ['The proposal adds six trains.', 'The vote is scheduled for Monday.'],
  origin_summary: 'The transit authority proposed the change on Friday.',
  discourse_summary: 'Riders asked about weekend schedules.',
  receipts: [],
};

test('production links ignore a Workers deployment URL baked into the Vite environment', async () => {
  const worker = 'https://xhappening-web.example.workers.dev';
  const entry = fileURLToPath(new URL('../src/lib/api.ts', import.meta.url));
  const [bundle] = await build({
    configFile: false,
    logLevel: 'silent',
    define: { 'import.meta.env.VITE_PUBLIC_SITE_URL': JSON.stringify(worker) },
    build: { write: false, lib: { entry, formats: ['es'] } },
  });
  const { code } = bundle.output[0];
  const { PUBLIC_SITE_URL } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
  assert.equal(PUBLIC_SITE_URL, site);
  const published = { ...article, editorial_state: 'published', slug: 'trains' };
  assert.equal(announcementTweet(published, PUBLIC_SITE_URL), article.announcement_tweet + ' 👇\n' + site + '/event/trains');
});

test('only published events include the actual article link', () => {
  const published = { ...article, slug: 'train-vote-1234', editorial_state: 'published' };
  assert.equal(announcementTweet(article, site), article.announcement_tweet);
  assert.equal(announcementTweet({ ...published, editorial_state: 'draft' }, site), article.announcement_tweet);
  assert.ok(articleInfo(published, site).includes(site + '/event/train-vote-1234'));
  assert.equal(announcementTweet(published, site), article.announcement_tweet + ' 👇\n' + site + '/event/train-vote-1234');
});

test('old single-paragraph tweets get a separate lead without a stock teaser', () => {
  const older = {
    ...article, announcement_tweet: 'The city could add six trains. A vote is due Monday.',
    receipts: [{ content_snapshot: 'Transit proposal' }],
  };
  assert.equal(announcementTweet(older, site), '📰 The city could add six trains.\n\nA vote is due Monday.');
});

test('edited articles keep a single current hook in both copies without giving away the summary', () => {
  const edited = { ...article, announcement_tweet: null };
  const hook = '📰 City considers more late-night trains';
  assert.equal(announcementTweet(edited, site), hook);
  const brief = articleInfo(edited, site).split('Article reference')[0];
  assert.ok(brief.includes(hook));
  assert.doesNotMatch(brief, /six trains|Monday|Which routes/);
});

test('uses the first complete summary sentence when the headline is too long', () => {
  const edited = { ...article, announcement_tweet: null, headline: '車'.repeat(180) };
  assert.equal(announcementTweet(edited, site), '📰 The proposal adds six trains.');
});

test('keeps sensitive status visible even without a generated tweet', () => {
  const edited = { ...article, announcement_tweet: null };
  assert.match(announcementTweet({ ...edited, verification_status: 'debunked' }, site), /^📰 Debunked — /);
  assert.match(announcementTweet({ ...edited, verification_status: 'unverified_rumor' }, site), /^📰 Unverified — /);
});

test('removes repeated paragraphs and filler from a saved announcement', () => {
  const saved = { ...article, announcement_tweet: '🚆 The proposal adds six trains.\n\nThe proposal adds six trains!\n\nThe city votes Monday.\n\nInside the story' };
  assert.equal(announcementTweet(saved, site), '🚆 The proposal adds six trains.\n\nThe city votes Monday.');
});

test('rebuilds saved tweets containing an old deployment link', () => {
  const saved = { ...article, announcement_tweet: 'Old copy 👇\nhttps://xhappening-web.example.workers.dev/event/old' };
  assert.doesNotMatch(announcementTweet(saved, site), /https|workers\.dev/);
  const published = { ...saved, editorial_state: 'published', slug: 'trains' };
  assert.equal(announcementTweet(published, site), '📰 City considers more late-night trains 👇\n' + site + '/event/trains');
});

test('keeps the emoji and article link within budget even with wide characters', () => {
  const long = {
    ...article, headline: '車'.repeat(180), announcement_tweet: '車'.repeat(150), tldr_bullets: ['車'.repeat(150)],
    editorial_state: 'published', slug: 'night-trains',
  };
  const post = announcementTweet(long, site);
  assert.ok(post.startsWith('📰 '));
  assert.ok(post.endsWith('… 👇\n' + site + '/event/night-trains'));
  assert.ok(post.replace(site + '/event/night-trains', 'a'.repeat(23)).replace(/\P{ASCII}/gu, 'xx').length <= 280);
});

test('does not duplicate emojis, link cues or a specific closing question', () => {
  const post = announcementTweet({ ...article, announcement_tweet: article.announcement_tweet + ' 👇', editorial_state: 'published', slug: 'trains' }, site);
  assert.equal(post, article.announcement_tweet + ' 👇\n' + site + '/event/trains');
});

test('image information includes all editorial sections and attributed posts without private notes', () => {
  const info = articleInfo({
    ...article,
    background_context: 'Service ended at midnight last year.',
    correction_note: 'The vote moved to Tuesday.',
    updates: [{ occurred_at: '2026-12-12', summary: 'The council revised the agenda.' }],
    entities: [{ name: 'Transit Authority', x_handle: 'Transit' }],
    receipts: [{
      author_handle: '@Council', content_snapshot: 'Agenda attached.', quoted_handle: '@Transit',
      quoted_snapshot: 'Please send feedback.', source_url: 'https://x.com/Council/status/123',
    }],
    sources: [{ title: 'Agenda', url: 'https://example.org/agenda' }],
    verification_report: { editor_warnings: ['Internal note'] },
  }, site);
  for (const part of [
    article.headline, 'News & Politics', article.edition_date, ...article.tldr_bullets,
    article.origin_summary, article.discourse_summary, 'Service ended at midnight', 'vote moved to Tuesday',
    'revised the agenda', 'Transit Authority @Transit', '@Council', 'Agenda attached.', 'Please send feedback.',
    'https://x.com/Council/status/123', 'https://example.org/agenda',
  ]) assert.ok(info.includes(part), part);
  assert.ok(info.indexOf(article.announcement_tweet) >= 0);
  assert.doesNotMatch(info, /Internal note|prompt|generate an image|undefined|null/i);
});

test('poster direction follows the formatted tweet before the article and excludes link cues', () => {
  const published = {
    ...article, editorial_state: 'published', slug: 'trains', verification_status: 'unverified_rumor',
    announcement_tweet: 'The Green Line could run later. How late? 👇',
  };
  const info = articleInfo(published, site);
  const [brief, reference] = info.split('Article reference');
  const [body] = announcementTweet(published, site).split(' 👇');
  assert.ok(brief.includes(body));
  assert.match(brief, /Unverified —/);
  assert.match(brief, /tweet’s mood/);
  assert.match(brief, /leave the same question open/);
  assert.doesNotMatch(brief, /👇|https:/);
  assert.ok(reference.includes(article.headline));
});

test('keeps the hook and reaction emojis in the brief and adds one link cue on X', () => {
  const body = '🚆 Missed the last train by 5 minutes? 👀\n\n🌙 How late could the Green Line run?';
  const published = { ...article, editorial_state: 'published', slug: 'trains', announcement_tweet: body };
  assert.equal(announcementTweet(published, site), body + ' 👇\n' + site + '/event/trains');
  assert.ok(articleInfo(published, site).includes(body));
});
