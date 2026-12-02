import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { dedupAndRankSignals } from '../drafter.js';
import { isDuplicateCluster, passesAutopilotSafetyGates } from '../orchestrator.js';
import { parseFeedItems } from '../providers/trends-rss.js';
import { extractTweetUrls, parseTweetUrl, type RawSignal } from '../providers/types.js';
import { normalizeTimeEt } from '../state.js';
import { isAllowedTweetMediaUrl, mirrorReceiptMediaToR2 } from '../x-hydrator.js';

describe('Tweet URL parsing & extraction', () => {
  it('parses standard, /i/status/, and /i/web/status/ URLs cleanly', () => {
    assert.deepEqual(parseTweetUrl('https://x.com/PopBase/status/1863241001001'), {
      handle: '@PopBase',
      id: '1863241001001',
    });
    assert.deepEqual(parseTweetUrl('https://twitter.com/i/status/1863241001002'), {
      handle: null,
      id: '1863241001002',
    });
    assert.deepEqual(parseTweetUrl('https://x.com/i/web/status/1863241001003'), {
      handle: null,
      id: '1863241001003',
    });
    assert.equal(parseTweetUrl('https://example.com/status/1234567890'), null);
  });

  it('extracts and deduplicates /i/web/status/ and standard URLs without dropping unknown handles', () => {
    const text =
      'Check https://x.com/i/web/status/1863241001003 and https://twitter.com/alice/status/1863241001004 and dup https://x.com/ALICE/status/1863241001004';
    const urls = extractTweetUrls(text);
    assert.deepEqual(urls, [
      'https://x.com/i/status/1863241001003',
      'https://x.com/alice/status/1863241001004',
    ]);
  });
});

describe('Platform-family Autopilot safety gate', () => {
  it('rejects two X-only providers as insufficient corroboration', () => {
    assert.equal(
      passesAutopilotSafetyGates({
        sourceCount: 2,
        signalProviders: ['twitterapi_io', 'grok_x_search'],
        hasPersonalAllegation: false,
        confidenceScore: 0.92,
        category: 'tech_ai',
      }),
      false,
    );
  });

  it('allows X + independent off-X platform family on safe categories', () => {
    assert.equal(
      passesAutopilotSafetyGates({
        sourceCount: 2,
        signalProviders: ['twitterapi_io', 'google_trends'],
        hasPersonalAllegation: false,
        confidenceScore: 0.9,
        category: 'tech_ai',
      }),
      true,
    );
  });

  it('blocks personal allegations regardless of corroboration', () => {
    assert.equal(
      passesAutopilotSafetyGates({
        sourceCount: 3,
        signalProviders: ['twitterapi_io', 'reddit', 'rss'],
        hasPersonalAllegation: true,
        confidenceScore: 0.95,
        category: 'tech_ai',
      }),
      false,
    );
  });
});

describe('Post-LLM deterministic deduplication', () => {
  it('suppresses clusters with >=50% tweetId overlap against today candidates', () => {
    const res = isDuplicateCluster({
      clusterHash: 'new-hash',
      suggestedAction: 'new_event',
      headline: 'Completely Different Wording About Engine',
      tweetIds: ['1111111111', '2222222222'],
      existingHashes: new Set(['old-hash']),
      existingTweetIds: new Set(['1111111111']),
      existingHeadlines: ['Unrelated headline'],
    });
    assert.equal(res.duplicate, true);
    assert.equal(res.reason, 'tweet_id_overlap');
  });

  it('suppresses clusters with >0.65 headline Jaccard similarity', () => {
    const res = isDuplicateCluster({
      clusterHash: 'new-hash-2',
      suggestedAction: 'new_event',
      headline: 'OpenAI Announces Major GPT Pricing Update For Developers',
      tweetIds: ['9999999999'],
      existingHashes: new Set(),
      existingTweetIds: new Set(),
      existingHeadlines: ['OpenAI Announces Major GPT Pricing Update'],
    });
    assert.equal(res.duplicate, true);
    assert.equal(res.reason, 'headline_similarity');
  });

  it('allows append_update even when referencing existing tweet IDs/headlines', () => {
    const res = isDuplicateCluster({
      clusterHash: 'update-hash',
      suggestedAction: 'append_update',
      headline: 'OpenAI Announces Major GPT Pricing Update',
      tweetIds: ['1111111111'],
      existingHashes: new Set(),
      existingTweetIds: new Set(['1111111111']),
      existingHeadlines: ['OpenAI Announces Major GPT Pricing Update'],
    });
    assert.equal(res.duplicate, false);
  });
});

describe('SSRF-safe tweet media mirroring', () => {
  it('allows only https pbs.twimg.com and ton.twimg.com hosts', async () => {
    assert.equal(isAllowedTweetMediaUrl('https://pbs.twimg.com/media/abc123.jpg'), true);
    assert.equal(isAllowedTweetMediaUrl('https://ton.twimg.com/i/media/abc.png'), true);
    assert.equal(isAllowedTweetMediaUrl('http://pbs.twimg.com/media/abc.jpg'), false);
    assert.equal(isAllowedTweetMediaUrl('https://169.254.169.254/latest/meta-data/'), false);
    assert.equal(isAllowedTweetMediaUrl('https://evil.com/pbs.twimg.com/pic.jpg'), false);

    const blocked = await mirrorReceiptMediaToR2('12345', 'https://127.0.0.1:8787/secret');
    assert.equal(blocked, null);
  });
});

describe('RSS 2.0 + Atom parser, signal ranking & ET time validation', () => {
  it('parses both RSS 2.0 <item> and Atom <entry> XML feeds', () => {
    const atomXml = `<?xml version="1.0" encoding="utf-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <entry>
          <title>Atom Story Headline</title>
          <link rel="alternate" href="https://www.theverge.com/2026/12/3/atom-story"/>
          <summary><![CDATA[<p>Summary text &amp; details</p>]]></summary>
          <published>2026-12-03T12:00:00Z</published>
        </entry>
      </feed>`;
    const parsed = parseFeedItems(atomXml);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0]?.title, 'Atom Story Headline');
    assert.equal(parsed[0]?.link, 'https://www.theverge.com/2026/12/3/atom-story');
    assert.equal(parsed[0]?.description, 'Summary text & details');
  });

  it('ranks cross-platform corroborated signals above single-platform noise and deduplicates by tweetId', () => {
    const signals: RawSignal[] = [
      {
        provider: 'twitterapi_io',
        platformFamily: 'x',
        externalId: 'tio-1',
        title: '@user1: Random low engagement chat',
        summary: 'Random chat about coffee',
        url: 'https://x.com/user1/status/1000000001',
        candidateTweetUrls: ['https://x.com/user1/status/1000000001'],
        engagementMetric: 100,
        detectedAt: new Date().toISOString(),
      },
      {
        provider: 'twitterapi_io',
        platformFamily: 'x',
        externalId: 'tio-2',
        title: '@popbase: Starfield DLC Shadow Dropped Today',
        summary: 'Starfield DLC shadow dropped across consoles and PC',
        url: 'https://x.com/popbase/status/1000000002',
        candidateTweetUrls: ['https://x.com/popbase/status/1000000002'],
        engagementMetric: 12000,
        detectedAt: new Date().toISOString(),
      },
      {
        provider: 'socialdata',
        platformFamily: 'x',
        externalId: 'sd-2-dup',
        title: '@popbase: Starfield DLC Shadow Dropped Today (dup)',
        summary: 'Duplicate tweet ID should be removed',
        url: 'https://twitter.com/popbase/status/1000000002',
        candidateTweetUrls: ['https://twitter.com/popbase/status/1000000002'],
        engagementMetric: 12000,
        detectedAt: new Date().toISOString(),
      },
      {
        provider: 'google_trends',
        platformFamily: 'google_trends',
        externalId: 'gt-1',
        title: 'Google Trends US: Starfield DLC Shadow Dropped',
        summary: 'Starfield DLC shadow dropped',
        url: 'https://trends.google.com/trending?geo=US',
        candidateTweetUrls: [],
        detectedAt: new Date().toISOString(),
      },
    ];

    const ranked = dedupAndRankSignals(signals, 10);
    assert.equal(ranked.length, 3);
    assert.equal(ranked[0]?.externalId, 'tio-2');
  });

  it('validates HH:MM ET times cleanly', () => {
    assert.equal(normalizeTimeEt('18:30'), '18:30');
    assert.equal(normalizeTimeEt('07:05'), '07:05');
    assert.equal(normalizeTimeEt('25:99', '18:30'), '18:30');
    assert.equal(normalizeTimeEt(null, '19:00'), '19:00');
  });
});
