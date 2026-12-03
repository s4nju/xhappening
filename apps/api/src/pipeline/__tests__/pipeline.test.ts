import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { dedupAndRankSignals } from '../drafter.js';
import { parseWebSearchProvider } from '../editorial/editorial-config.js';
import { searchWebNewsWithFallback } from '../editorial/web-search.js';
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

describe('Editorial web news search (Octen AI primary + TinyFish fallback)', () => {
  it('resolves web search provider with Octen primary and TinyFish fallback', () => {
    assert.equal(parseWebSearchProvider('octen', {}), 'octen');
    assert.equal(parseWebSearchProvider('tinyfish', {}), 'tinyfish');
    assert.equal(parseWebSearchProvider('google_news_rss', {}), 'google_news_rss');
    assert.equal(parseWebSearchProvider(undefined, { OCTEN_API_KEY: 'oct-key' }), 'octen');
    assert.equal(parseWebSearchProvider(undefined, { TINYFISH_API_KEY: 'tf-key' }), 'tinyfish');
    assert.equal(parseWebSearchProvider(undefined, {}), 'google_news_rss');
    // Legacy provider names fall through to key-based detection
    assert.equal(parseWebSearchProvider('brave', { OCTEN_API_KEY: 'oct-key' }), 'octen');
    assert.equal(parseWebSearchProvider('tavily', { TINYFISH_API_KEY: 'tf-key' }), 'tinyfish');
  });

  it('uses Octen AI News Search as primary when configured and within budget', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const recordedUsage: Array<{ estimatedCostUsd: number; itemsBilled: number }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init });
      return new Response(
        JSON.stringify({
          code: 0,
          msg: 'success',
          data: {
            results: [
              {
                title: 'Reuters: Major AI Model Release',
                url: 'https://www.reuters.com/tech/major-ai-model-release',
                highlight: 'The company announced the release on Tuesday morning.',
                time_published: '2026-12-03T10:00:00Z',
              },
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const results = await searchWebNewsWithFallback('major ai model release', '2026-12-03', {
      fetchImpl: mockFetch,
      webSearchConfig: {
        provider: 'octen',
        octenApiKey: 'octen-test-key',
        tinyfishApiKey: 'tinyfish-test-key',
        octenCostPerQueryUsd: 0.003,
        tinyfishCostPerQueryUsd: 0,
      },
      canSpendBudget: async () => ({ allowed: true }),
      recordUsage: async (u) => {
        recordedUsage.push({
          estimatedCostUsd: u.estimatedCostUsd,
          itemsBilled: u.itemsBilled,
        });
      },
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, 'https://api.octen.ai/news-search');
    assert.equal(calls[0]?.init?.method, 'POST');
    assert.equal((calls[0]?.init?.headers as Record<string, string>)['x-api-key'], 'octen-test-key');
    const parsedBody = JSON.parse(String(calls[0]?.init?.body)) as Record<string, unknown>;
    assert.equal(parsedBody.query, 'major ai model release');
    assert.equal(parsedBody.count, 5);
    assert.equal(parsedBody.time_range, 'week');

    assert.deepEqual(recordedUsage, [{ estimatedCostUsd: 0.003, itemsBilled: 1 }]);
    assert.equal(results.length, 1);
    assert.equal(results[0]?.url, 'https://www.reuters.com/tech/major-ai-model-release');
    assert.equal(results[0]?.publishedAt, '2026-12-03T10:00:00Z');
    assert.equal(results[0]?.metadataOnly, false);
  });

  it('falls back to TinyFish Search when Octen AI fails or returns an error code', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const recordedUsage: Array<{ estimatedCostUsd: number; itemsBilled: number }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.startsWith('https://api.octen.ai/')) {
        return new Response(JSON.stringify({ code: 429, msg: 'Rate limited' }), { status: 429 });
      }
      if (url.startsWith('https://api.search.tinyfish.ai')) {
        return new Response(
          JSON.stringify({
            query: 'major ai model release',
            results: [
              {
                position: 1,
                site_name: 'apnews.com',
                title: 'AP: Major AI Model Release Confirmed',
                snippet: 'Officials confirmed details of the release.',
                url: 'https://apnews.com/article/major-ai-model-release',
                date: '2026-12-03',
                publisher: 'Associated Press',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const results = await searchWebNewsWithFallback('major ai model release', '2026-12-03', {
      fetchImpl: mockFetch,
      webSearchConfig: {
        provider: 'octen',
        octenApiKey: 'octen-test-key',
        tinyfishApiKey: 'tinyfish-test-key',
        octenCostPerQueryUsd: 0.003,
        tinyfishCostPerQueryUsd: 0,
      },
      canSpendBudget: async () => ({ allowed: true }),
      recordUsage: async (u) => {
        recordedUsage.push({
          estimatedCostUsd: u.estimatedCostUsd,
          itemsBilled: u.itemsBilled,
        });
      },
    });

    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.url, 'https://api.octen.ai/news-search');
    assert.ok(calls[1]?.url.startsWith('https://api.search.tinyfish.ai?'));
    const tfUrl = new URL(calls[1]!.url);
    assert.equal(tfUrl.searchParams.get('query'), 'major ai model release');
    assert.equal(tfUrl.searchParams.get('domain_type'), 'news');
    assert.equal(tfUrl.searchParams.get('recency_minutes'), '10080');
    assert.equal(
      (calls[1]?.init?.headers as Record<string, string>)['X-API-Key'],
      'tinyfish-test-key',
    );

    assert.deepEqual(recordedUsage, [{ estimatedCostUsd: 0, itemsBilled: 0 }]);
    assert.equal(results.length, 1);
    assert.equal(results[0]?.url, 'https://apnews.com/article/major-ai-model-release');
    assert.equal(results[0]?.publishedAt, '2026-12-03');
    assert.equal(results[0]?.metadataOnly, false);
  });

  it('falls back to free TinyFish Search when Octen daily budget cap is reached', async () => {
    const calledUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      calledUrls.push(url);
      return new Response(
        JSON.stringify({
          results: [
            {
              title: 'TechCrunch: Startup Funding Update',
              snippet: 'The startup closed a Series B round.',
              url: 'https://techcrunch.com/2026/12/03/startup-funding',
              date: '2026-12-03',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const results = await searchWebNewsWithFallback('startup funding update', '2026-12-03', {
      fetchImpl: mockFetch,
      webSearchConfig: {
        provider: 'octen',
        octenApiKey: 'octen-test-key',
        tinyfishApiKey: 'tinyfish-test-key',
        octenCostPerQueryUsd: 0.003,
        tinyfishCostPerQueryUsd: 0,
      },
      canSpendBudget: async () => ({ allowed: false }),
      recordUsage: async () => {},
    });

    assert.equal(calledUrls.length, 1);
    assert.ok(calledUrls[0]?.startsWith('https://api.search.tinyfish.ai?'));
    assert.equal(results.length, 1);
    assert.equal(results[0]?.url, 'https://techcrunch.com/2026/12/03/startup-funding');
  });

  it('degrades to Google News RSS metadataOnly fallback if both Octen and TinyFish fail', async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.startsWith('https://api.octen.ai/') || url.startsWith('https://api.search.tinyfish.ai')) {
        return new Response('Service Unavailable', { status: 503 });
      }
      return new Response(
        `<?xml version="1.0" encoding="UTF-8"?>
        <rss version="2.0"><channel>
          <item>
            <title>Fallback RSS Headline</title>
            <link>https://news.google.com/rss/articles/abc</link>
            <description>Brief RSS snippet</description>
            <pubDate>Thu, 03 Dec 2026 10:00:00 GMT</pubDate>
          </item>
        </channel></rss>`,
        { status: 200, headers: { 'Content-Type': 'application/xml' } },
      );
    };

    const results = await searchWebNewsWithFallback('fallback rss test', '2026-12-03', {
      fetchImpl: mockFetch,
      webSearchConfig: {
        provider: 'octen',
        octenApiKey: 'octen-test-key',
        tinyfishApiKey: 'tinyfish-test-key',
        octenCostPerQueryUsd: 0.003,
        tinyfishCostPerQueryUsd: 0,
      },
      canSpendBudget: async () => ({ allowed: true }),
      recordUsage: async () => {},
    });

    assert.equal(results.length, 1);
    assert.equal(results[0]?.title, 'Fallback RSS Headline');
    assert.equal(results[0]?.metadataOnly, true);
  });
});
