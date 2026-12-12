import assert from 'node:assert/strict';
import { test } from 'node:test';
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

test('only published events include the actual article link', () => {
  const published = { ...article, slug: 'train-vote-1234', editorial_state: 'published' };
  assert.equal(announcementTweet(article, site), article.announcement_tweet);
  assert.equal(announcementTweet({ ...published, editorial_state: 'draft' }, site), article.announcement_tweet);
  assert.equal(announcementTweet(published, site), article.announcement_tweet + ' 👇\n' + site + '/event/train-vote-1234');
});

test('old single-paragraph tweets get an emoji, a separate hook and a relevant teaser', () => {
  const older = {
    ...article, announcement_tweet: 'The city could add six trains. A vote is due Monday.',
    receipts: [{ content_snapshot: 'Transit proposal' }],
  };
  assert.equal(announcementTweet(older, site), '📰 The city could add six trains.\n\nA vote is due Monday.\n\nRead the original post');
});

test('edited articles use the stakes bullet and avoid repeating the headline', () => {
  const edited = { ...article, announcement_tweet: null, tldr_bullets: [article.headline, article.tldr_bullets[1]] };
  assert.equal(announcementTweet(edited, site), '📰 City considers more late-night trains\n\nThe vote is scheduled for Monday.\n\nInside the story');
  const debunked = { ...edited, verification_status: 'debunked' };
  assert.match(announcementTweet(debunked, site), /How the claim fell apart$/);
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

test('image information includes all editorial sections and attributed posts without private notes or prompts', () => {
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
  assert.ok(!info.includes(article.announcement_tweet));
  assert.doesNotMatch(info, /Internal note|prompt|generate an image|undefined|null/i);
});
